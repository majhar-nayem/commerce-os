package events

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/webhooks"
)

// Group is the consumer group, and the consumer's name in the inbox.
const Group = "dispatcher.events"

// Client is the part of the Kafka client the consumer uses.
type Client interface {
	PollFetches(ctx context.Context) kgo.Fetches
	CommitRecords(ctx context.Context, rs ...*kgo.Record) error
}

// Consumer drives the loop.
type Consumer struct {
	Client   Client
	Store    *store.Store
	Messages *messages.Service
	MaxAge   time.Duration
	Wake     func() // tells the workers there is something to send
	Log      *slog.Logger
}

// Run consumes until ctx ends. A record is committed once what it calls for is written down.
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

// refusals is how often the database may refuse an event's data before the event is skipped. More than
// once, because a template retired at the same moment looks the same.
const refusals = 5

func (c *Consumer) handle(ctx context.Context, r *kgo.Record) {
	e, err := Decode(r.Topic, r.Value)
	if err != nil {
		c.Log.Error("skipping an event", "topic", r.Topic, "partition", r.Partition, "offset", r.Offset, "error", err)
		return
	}
	if e == nil {
		return
	}
	backoff := 200 * time.Millisecond
	for refused := 0; ; backoff = min(backoff*2, 30*time.Second) {
		err := c.Apply(ctx, *e)
		if err == nil || ctx.Err() != nil {
			return
		}
		if errors.Is(err, ErrMalformed) {
			c.Log.Error("skipping an event", "event_id", e.ID, "type", e.Type, "error", err)
			return
		}
		if state := store.SQLState(err); strings.HasPrefix(state, "22") || state == "23514" {
			if refused++; refused >= refusals {
				c.Log.Error("skipping an event the database refuses", "event_id", e.ID, "type", e.Type, "error", store.LogError(err))
				return
			}
		}
		c.Log.Error("an event could not be handled; retrying", "event_id", e.ID, "type", e.Type, "error", store.LogError(err), "backoff", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}

// Apply writes down everything one event calls for, once: the inbox entry, the webhook deliveries and
// the customer's message commit together or not at all.
func (c *Consumer) Apply(ctx context.Context, e Event) error {
	if tooOld(e.OccurredAt, time.Now(), c.MaxAge) {
		c.Log.Warn("an event is too old or too far ahead to announce", "event_id", e.ID, "type", e.Type, "occurred_at", e.OccurredAt)
		return nil
	}
	// What cannot be written as JSON now never can: a timestamp out of range, for one, is valid protobuf.
	data, err := publicJSON(e.Data)
	if err != nil {
		return fmt.Errorf("%w: payload", ErrMalformed)
	}
	body, err := webhooks.Payload(e.ID, e.Type, e.MerchantID, e.OccurredAt, data)
	if err != nil {
		return fmt.Errorf("%w: payload", ErrMalformed)
	}
	msg, err := plan(e)
	if err != nil {
		c.Log.Error("no message for an event", "event_id", e.ID, "type", e.Type, "error", err)
	}
	var n int64
	err = c.Store.InTenant(ctx, e.TenantID, func(tx store.Tx) error {
		n = 0
		first, err := tx.FirstDelivery(ctx, Group, e.ID)
		if err != nil || !first {
			return err
		}
		if !e.Private {
			deliveries, err := webhooks.Queue(ctx, tx, webhooks.Event{ID: e.ID, Type: e.Type, MerchantID: e.MerchantID, OccurredAt: e.OccurredAt, Payload: body})
			if err != nil {
				return err
			}
			n = deliveries
		}
		if msg == nil {
			return nil
		}
		queued, err := c.Messages.Queue(ctx, tx, *msg)
		if err == nil && queued == 0 && msg.LinkID != "" {
			// Somebody is waiting for this one, and was told that it is on its way.
			c.Log.Error("an account link was asked for and there is no active template to send it with: install the defaults",
				"tenant_id", e.TenantID, "merchant_id", e.MerchantID, "key", msg.Key)
		}
		n += queued
		return err
	})
	if err == nil && n > 0 && c.Wake != nil {
		c.Wake()
	}
	return err
}
