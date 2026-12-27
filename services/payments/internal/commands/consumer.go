// Package commands consumes payments.commands.v1: refunds, captures and voids asked for by orders and
// exceptions (ADR-003). A command is written down as a request and answered later by an event on
// payments.v1. Handling one twice is harmless, because the business decision it names is acted on once
// (INV-PAY-2); a refused one is answered once and never looked at again.
package commands

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/payments"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

// Topic, consumer group and command types.
const (
	Topic = "payments.commands.v1"
	Group = "payments.commands"

	TypeRefund  = "commerceos.payments.command.request_refund.v1"
	TypeCapture = "commerceos.payments.command.capture.v1"
	TypeVoid    = "commerceos.payments.command.void.v1"
)

// Which services may send which command. The broker's ACLs decide who can write to the topic at all
// [OPEN: one producer identity per service].
var senders = map[string][]string{
	TypeRefund:  {"orders", "exceptions"},
	TypeCapture: {"orders"},
	TypeVoid:    {"orders"},
}

const maxCommand = 16 << 10 // a command is a few hundred bytes

// ErrMalformed marks a command that can never be carried out or answered.
var ErrMalformed = errors.New("malformed payment command")

// Command is one decoded command.
type Command struct {
	ID, TenantID, CorrelationID, Type string
	Ask                               payments.Ask
}

// Decode reads a record.
func Decode(value []byte) (Command, error) {
	if len(value) > maxCommand {
		return Command{}, fmt.Errorf("%w: %d bytes", ErrMalformed, len(value))
	}
	var env eventsv1.Envelope
	if err := proto.Unmarshal(value, &env); err != nil {
		return Command{}, fmt.Errorf("%w: envelope", ErrMalformed)
	}
	bad := func(why string) (Command, error) {
		return Command{}, fmt.Errorf("%w: %s (%q, id %q)", ErrMalformed, why, env.GetType(), env.GetId())
	}
	from, known := senders[env.GetType()]
	if !known {
		return bad("unknown type")
	}
	if !slices.Contains(from, env.GetSource()) {
		return bad("not from a service that may send it")
	}
	c := Command{Type: env.GetType(), CorrelationID: env.GetCorrelationId()}
	c.Ask.Requester = env.GetSource()
	for _, id := range []struct {
		from string
		to   *string
	}{{env.GetId(), &c.ID}, {env.GetTenantId(), &c.TenantID}, {env.GetMerchantId(), &c.Ask.MerchantID}} {
		u, err := uuid.Parse(id.from)
		if err != nil {
			return bad("ids are not UUIDs")
		}
		*id.to = u.String()
	}
	if _, err := uuid.Parse(c.CorrelationID); err != nil {
		c.CorrelationID = c.ID
	}
	var err error
	switch c.Type {
	case TypeRefund:
		var m paymentsv1.RequestRefund
		err = proto.Unmarshal(env.GetData(), &m)
		c.Ask.IntentID, c.Ask.SourceID, c.Ask.Attempt, c.Ask.Amount = m.GetPaymentIntentId(), m.GetSourceId(), int(m.GetAttempt()), m.GetAmountMinor()
		c.Ask.Currency, c.Ask.Reason, c.Ask.OrderID = m.GetCurrency(), m.GetReasonCode(), m.GetOrderId()
	case TypeCapture:
		var m paymentsv1.Capture
		err = proto.Unmarshal(env.GetData(), &m)
		c.Ask.IntentID, c.Ask.SourceID, c.Ask.Attempt, c.Ask.Amount = m.GetPaymentIntentId(), m.GetSourceId(), int(m.GetAttempt()), m.GetAmountMinor()
		c.Ask.Currency, c.Ask.Final, c.Ask.OrderID = m.GetCurrency(), m.GetFinal(), m.GetOrderId()
	case TypeVoid:
		var m paymentsv1.VoidPayment
		err = proto.Unmarshal(env.GetData(), &m)
		c.Ask.IntentID, c.Ask.Reason, c.Ask.OrderID = m.GetPaymentIntentId(), m.GetReasonCode(), m.GetOrderId()
	}
	if err != nil {
		return bad("payload")
	}
	return c, nil
}

// Handle carries out one command. nil means it is done with: written down, or refused and answered.
func Handle(ctx context.Context, s *payments.Service, c Command) error {
	// A refusal is final even when a redelivery would find a payment that could now honour it: the
	// requester has been told no and may have asked again.
	if answered, err := s.WasRefused(ctx, c.TenantID, c.ID); err != nil || answered {
		return err
	}
	c.Ask.CorrelationID = c.CorrelationID
	var err error
	switch c.Type {
	case TypeRefund:
		_, err = s.RequestRefund(ctx, c.TenantID, c.Ask)
	case TypeCapture:
		_, err = s.RequestCapture(ctx, c.TenantID, c.Ask)
	case TypeVoid:
		_, err = s.RequestVoid(ctx, c.TenantID, c.Ask)
	}
	// Data the database can never accept (class 22, or a broken check) will not pass on a retry either,
	// and one such command must not hold up everybody's refunds.
	if state := store.SQLState(err); strings.HasPrefix(state, "22") || state == "23514" {
		s.Log.Error("the database refused a payment command", "command_id", c.ID, "sqlstate", state, "constraint", store.Constraint(err))
		err = &payments.Error{Status: 422, Code: "invalid_request"}
	}
	var refused *payments.Error
	if !errors.As(err, &refused) || refused.Status >= 500 {
		return err
	}
	s.Log.Error("payment command refused", "command_id", c.ID, "type", c.Type, "requester", c.Ask.Requester, "code", refused.Code)
	return s.Refuse(ctx, c.TenantID, c.ID, c.CorrelationID, c.Type == TypeRefund, c.Type == TypeCapture, c.Ask, refused.Code)
}

// Client is the part of the Kafka client the consumer uses.
type Client interface {
	PollFetches(ctx context.Context) kgo.Fetches
	CommitRecords(ctx context.Context, rs ...*kgo.Record) error
}

// Consumer drives the loop.
type Consumer struct {
	Client  Client
	Service *payments.Service
	Log     *slog.Logger
}

// Run consumes until ctx ends. A record is committed once its command is done with.
func (c *Consumer) Run(ctx context.Context) {
	for ctx.Err() == nil {
		fetches := c.Client.PollFetches(ctx)
		if ctx.Err() != nil {
			return
		}
		fetches.EachError(func(topic string, p int32, err error) {
			c.Log.Warn("fetch error", "topic", topic, "partition", p, "error", err)
		})
		fetches.EachRecord(func(r *kgo.Record) {
			if ctx.Err() != nil {
				return
			}
			c.handle(ctx, r)
			if ctx.Err() != nil {
				return // not done with: not committed, redelivered after restart
			}
			if err := c.Client.CommitRecords(ctx, r); err != nil {
				c.Log.Warn("offset commit failed; the record may be redelivered", "error", err)
			}
		})
	}
}

// handle retries until the command is done with. It never skips one it could not decide on: a lost
// refund is a shopper out of pocket, so holding the consumer and alerting is the better failure
// [OPEN: dead-letter topic, retries per partition].
func (c *Consumer) handle(ctx context.Context, r *kgo.Record) {
	cmd, err := Decode(r.Value)
	if err != nil {
		c.Log.Error("skipping a payment command", "partition", r.Partition, "offset", r.Offset, "error", err)
		return
	}
	for backoff := 200 * time.Millisecond; ; backoff = min(backoff*2, 30*time.Second) {
		if err = Handle(ctx, c.Service, cmd); err == nil || ctx.Err() != nil {
			return
		}
		c.Log.Error("a payment command could not be handled; retrying", "command_id", cmd.ID, "type", cmd.Type,
			"error", err, "sqlstate", store.SQLState(err), "backoff", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}
