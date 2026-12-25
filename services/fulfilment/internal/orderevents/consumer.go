// Package orderevents consumes orders.v1. Every event carries the whole order at one version, so taking one
// is "keep the highest": replays, late and reordered events change nothing, and no inbox is needed. What
// follows from an order is the worker's (internal/fulfilment/orders.go), so a slow neighbour never holds
// the topic.
package orderevents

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
	ordersv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/orders/v1"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/fulfilment"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// Topic and consumer group.
const (
	Topic = "orders.v1"
	Group = "fulfilment.orders"
)

// Every one of these carries `Order order = 1`, so one message type decodes them all. A pending
// cancellation arrives as updated.
var types = []string{
	"commerceos.orders.order.placed.v1",
	"commerceos.orders.order.updated.v1",
	"commerceos.orders.order.cancelled.v1",
	"commerceos.orders.order.completed.v1",
}

var statuses = []string{"placed", "cancellation_pending", "cancelled", "completed"}

// What the shopper chose. Empty: the order does not say.
var methods = []string{"", "ship", "pickup"}

// ErrMalformed marks an event that can never apply.
var ErrMalformed = errors.New("malformed order event")

// Decode reads a record; ok is false for an event type fulfilment does not need. Errors name IDs only.
func Decode(value []byte) (tenantID string, o fulfilment.Seen, ok bool, err error) {
	var env eventsv1.Envelope
	if proto.Unmarshal(value, &env) != nil {
		return "", o, false, fmt.Errorf("%w: envelope", ErrMalformed)
	}
	if !slices.Contains(types, env.GetType()) {
		return "", o, false, nil
	}
	bad := func(why string) (string, fulfilment.Seen, bool, error) {
		return "", fulfilment.Seen{}, false, fmt.Errorf("%w: %s (event %q)", ErrMalformed, why, env.GetId())
	}
	if env.GetSource() != "orders" {
		return bad("not from orders")
	}
	var ev ordersv1.OrderPlaced
	if (proto.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(env.GetData(), &ev) != nil || ev.GetOrder() == nil {
		return bad("payload")
	}
	m := ev.GetOrder()
	for _, id := range []struct {
		from string
		to   *string
	}{{env.GetTenantId(), &tenantID}, {m.GetOrderId(), &o.OrderID}, {m.GetMerchantId(), &o.MerchantID}, {m.GetReservationId(), &o.ReservationID}} {
		u, err := uuid.Parse(id.from)
		if err != nil {
			return bad("ids are not UUIDs")
		}
		*id.to = u.String()
	}
	o.Number, o.Status, o.Version, o.Asked = m.GetOrderNumber(), m.GetOrderStatus(), m.GetVersion(), m.GetFulfilmentMethod()
	switch {
	case !strings.EqualFold(env.GetMerchantId(), o.MerchantID):
		return bad("the order's merchant is not the envelope's")
	case o.Number == "" || len(o.Number) > 100:
		return bad("order number")
	case !slices.Contains(statuses, o.Status):
		return bad("unknown order status")
	case !slices.Contains(methods, o.Asked):
		return bad("unknown fulfilment method")
	case o.Version < 1:
		return bad("version below 1")
	}
	seen := map[int32]bool{}
	o.Lines = []fulfilment.SeenLine{}
	for _, l := range m.GetLines() {
		variant, err := uuid.Parse(l.GetVariantId())
		left := l.GetQuantity() - l.GetCancelledQuantity()
		if err != nil || l.GetLineNo() < 1 || seen[l.GetLineNo()] || l.GetQuantity() < 1 || l.GetCancelledQuantity() < 0 || left < 0 {
			return bad("a line")
		}
		seen[l.GetLineNo()] = true
		if left > 0 {
			o.Lines = append(o.Lines, fulfilment.SeenLine{LineNo: int(l.GetLineNo()), VariantID: variant.String(),
				SKU: cut(l.GetSku(), 200), Title: cut(l.GetTitle(), 1000), Quantity: int(left)})
		}
	}
	return tenantID, o, true, nil
}

// cut keeps a display text within its column.
func cut(s string, most int) string {
	s = strings.ReplaceAll(s, "\x00", "")
	if r := []rune(s); len(r) > most {
		return string(r[:most])
	}
	return s
}

// Client is the part of the Kafka client the consumer uses.
type Client interface {
	PollFetches(ctx context.Context) kgo.Fetches
	CommitRecords(ctx context.Context, rs ...*kgo.Record) error
}

// Orders takes what was decoded.
type Orders interface {
	See(ctx context.Context, tenantID string, o fulfilment.Seen) (applied bool, err error)
}

// Consumer drives the loop.
type Consumer struct {
	Client Client
	Orders Orders
	Log    *slog.Logger
}

// Run consumes until ctx ends. A record is committed once it is stored or skipped for good.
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
				return // not stored: not committed, redelivered after restart
			}
			if err := c.Client.CommitRecords(ctx, r); err != nil {
				c.Log.Warn("offset commit failed; the record may be redelivered", "error", err)
			}
		})
	}
}

// handle retries until the order is stored: a skipped one would never be packed, or never be stopped. Only
// an event that can never apply is skipped, loudly [OPEN: dead-letter topic].
func (c *Consumer) handle(ctx context.Context, r *kgo.Record) {
	tenant, o, ok, err := Decode(r.Value)
	if err != nil {
		c.Log.Error("skipping an order event", "partition", r.Partition, "offset", r.Offset, "error", err)
		return
	}
	if !ok {
		return
	}
	for backoff := 200 * time.Millisecond; ; backoff = min(backoff*2, 30*time.Second) {
		_, err := c.Orders.See(ctx, tenant, o)
		if err == nil || ctx.Err() != nil {
			return
		}
		state := store.SQLState(err)
		if strings.HasPrefix(state, "22") || strings.HasPrefix(state, "23") { // the same data is refused every time
			c.Log.Error("skipping an order event the database refused", "order_id", o.OrderID, "sqlstate", state, "constraint", store.Constraint(err))
			return
		}
		c.Log.Warn("storing an order event failed; retrying", "order_id", o.OrderID, "sqlstate", state, "backoff", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}
