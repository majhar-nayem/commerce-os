// Package commerceos is the event side of the built-in commerceos connector (Part 05 §5.14.12): it reads
// the store's orders, and from payments and pricing what their tenders are. Each event is kept with "the
// first one wins", so replays, late and reordered events change nothing and no inbox is needed. Turning
// what was kept into imports is importer.RunStores, so a slow import never holds a topic.
package commerceos

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	ordersv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/orders/v1"
	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	pricingv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/pricing/v1"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/importer"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// Group is the connector's consumer group.
const Group = "ingestion.commerceos"

// Topics are what it reads.
var Topics = []string{"orders.v1", "payments.v1", "pricing.v1"}

// The events it needs, by type, and the service each must come from. Within a service they all carry the
// same first field, so one message type decodes them: an Order, a Payment, or a StoredValueMovement itself.
// Several events say the same thing about a tender; any one of them is enough.
var sources = map[string]string{
	"commerceos.orders.order.placed.v1":    "orders",
	"commerceos.orders.order.updated.v1":   "orders",
	"commerceos.orders.order.cancelled.v1": "orders",
	"commerceos.orders.order.completed.v1": "orders",

	"commerceos.payments.intent.created.v1":    "payments",
	"commerceos.payments.intent.authorised.v1": "payments",
	"commerceos.payments.capture.succeeded.v1": "payments",
	"commerceos.payments.refund.succeeded.v1":  "payments",

	"commerceos.pricing.stored_value.issued.v1":   "pricing",
	"commerceos.pricing.stored_value.redeemed.v1": "pricing",
	"commerceos.pricing.stored_value.refunded.v1": "pricing",
}

// Intent says which provider account a payment intent belongs to.
type Intent struct{ TenantID, MerchantID, IntentID, AccountID string }

// StoredValue says what kind of instrument a stored-value account is.
type StoredValue struct{ TenantID, AccountID, Kind string }

// ErrMalformed marks an event that can never apply.
var ErrMalformed = errors.New("malformed event")

var (
	orderNumber = regexp.MustCompile(`^[A-Z0-9-]{4,32}$`)
	currency    = regexp.MustCompile(`^[A-Z]{3}$`)
	statuses    = []string{"placed", "cancellation_pending", "cancelled", "completed"}
)

// Decode reads a record into an importer.SeenOrder, an Intent or a StoredValue, or nil for an event the
// connector does not need. Only what makes an event unreadable is refused here: an order whose tenders do
// not add up is a finding about the merchant's data, and the import records it as one. Errors name IDs only.
func Decode(value []byte) (any, error) {
	var env eventsv1.Envelope
	if proto.Unmarshal(value, &env) != nil {
		return nil, fmt.Errorf("%w: envelope", ErrMalformed)
	}
	source, wanted := sources[env.GetType()]
	if !wanted {
		return nil, nil
	}
	d := decoder{}
	tenant := d.id("tenant", env.GetTenantId())
	event := d.id("event", env.GetId())
	var out any
	switch source {
	case "orders":
		var ev ordersv1.OrderPlaced
		d.read(env.GetData(), &ev)
		out = d.order(tenant, event, env.GetMerchantId(), ev.GetOrder())
	case "payments":
		var ev paymentsv1.PaymentIntentCreated
		d.read(env.GetData(), &ev)
		p := ev.GetPayment()
		out = Intent{TenantID: tenant, MerchantID: d.id("merchant", env.GetMerchantId()),
			IntentID: d.id("payment intent", p.GetPaymentIntentId()), AccountID: d.id("provider account", p.GetProviderAccountId())}
	case "pricing":
		var ev pricingv1.StoredValueMovement
		d.read(env.GetData(), &ev)
		if k := ev.GetAccountKind(); k != "gift_card" && k != "store_credit" {
			d.fail("account kind")
		}
		out = StoredValue{TenantID: tenant, AccountID: d.id("account", ev.GetAccountId()), Kind: ev.GetAccountKind()}
	}
	if env.GetSource() != source {
		d.fail("not from " + source)
	}
	if d.why != "" {
		return nil, fmt.Errorf("%w: %s (event %q, type %s)", ErrMalformed, d.why, env.GetId(), env.GetType())
	}
	return out, nil
}

// decoder remembers the first thing wrong with an event.
type decoder struct{ why string }

func (d *decoder) fail(why string) {
	if d.why == "" {
		d.why = why
	}
}

func (d *decoder) read(b []byte, m proto.Message) {
	if (proto.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(b, m) != nil {
		d.fail("payload")
	}
}

// id is a UUID in the database's spelling.
func (d *decoder) id(what, s string) string {
	u, err := uuid.Parse(s)
	if err != nil {
		d.fail(what + " is not a UUID")
	}
	return u.String()
}

func (d *decoder) order(tenant, event, merchant string, m *ordersv1.Order) importer.SeenOrder {
	o := importer.SeenOrder{TenantID: tenant, EventID: event, MerchantID: d.id("merchant", merchant),
		OrderID: d.id("order", m.GetOrderId()), Version: int(m.GetVersion()),
		Order: importer.StoreOrder{Number: m.GetOrderNumber(), Status: m.GetOrderStatus(), Currency: m.GetCurrency(),
			Total: m.GetTotalMinor(), PlacedAt: m.GetPlacedAt().AsTime()}}
	switch {
	case !strings.EqualFold(merchant, m.GetMerchantId()):
		d.fail("the order's merchant is not the envelope's")
	case m.GetVersion() < 1 || m.GetVersion() > math.MaxInt32:
		d.fail("version")
	case !orderNumber.MatchString(o.Order.Number):
		d.fail("order number")
	case !slices.Contains(statuses, o.Order.Status):
		d.fail("unknown order status")
	case !currency.MatchString(o.Order.Currency):
		d.fail("currency")
	case o.Order.Total < 0:
		d.fail("negative total")
	case !m.GetPlacedAt().IsValid():
		d.fail("placed_at")
	}
	for _, t := range m.GetTenders() {
		s := importer.StoreTender{Index: int(t.GetTenderIndex()), Amount: t.GetAmountMinor(),
			Captured: t.GetCapturedMinor(), Refunded: t.GetRefundedMinor()}
		switch t.GetKind() {
		case "provider":
			s.PaymentIntentID = d.id("payment intent", t.GetPaymentIntentId())
		case "stored_value":
			s.StoredValueID = d.id("stored-value account", t.GetStoredValueAccountId())
		default:
			d.fail("unknown tender kind")
		}
		o.Order.Tenders = append(o.Order.Tenders, s)
	}
	return o
}

// Client is the part of the Kafka client the consumer uses.
type Client interface {
	PollFetches(ctx context.Context) kgo.Fetches
	CommitRecords(ctx context.Context, rs ...*kgo.Record) error
}

// Store keeps what was decoded.
type Store interface {
	SeeOrder(ctx context.Context, o importer.SeenOrder) error
	SeeIntent(ctx context.Context, tenantID, merchantID, intentID, accountID string) error
	SeeStoredValue(ctx context.Context, tenantID, accountID, kind string) error
}

// Consumer drives the loop.
type Consumer struct {
	Client Client
	Store  Store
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

// handle retries until the event is stored: a skipped order would be missing from every reconciliation.
// Only an event that can never apply is skipped, loudly [OPEN: dead-letter topic].
func (c *Consumer) handle(ctx context.Context, r *kgo.Record) {
	at := []any{"topic", r.Topic, "partition", r.Partition, "offset", r.Offset}
	ev, err := Decode(r.Value)
	if err != nil {
		c.Log.Error("skipping an event", append(at, "error", err)...)
		return
	}
	for backoff := 200 * time.Millisecond; ; backoff = min(backoff*2, 30*time.Second) {
		switch e := ev.(type) {
		case importer.SeenOrder:
			err = c.Store.SeeOrder(ctx, e)
		case Intent:
			err = c.Store.SeeIntent(ctx, e.TenantID, e.MerchantID, e.IntentID, e.AccountID)
		case StoredValue:
			err = c.Store.SeeStoredValue(ctx, e.TenantID, e.AccountID, e.Kind)
		}
		if err == nil || ctx.Err() != nil {
			return
		}
		if store.RefusesData(err) {
			c.Log.Error("skipping an event the database refused", append(at, "error", err)...)
			return
		}
		c.Log.Warn("storing an event failed; retrying", append(at, "error", err, "backoff", backoff)...)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}
