package commerceos

import (
	"context"
	"errors"
	"log/slog"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	ordersv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/orders/v1"
	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	pricingv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/pricing/v1"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/importer"
)

const id = "00000000-0000-7000-8000-00000000000"

var placed = time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

func envelope(t *testing.T, source, kind string, m proto.Message) *eventsv1.Envelope {
	t.Helper()
	data, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return &eventsv1.Envelope{Id: id + "9", Source: source, Type: "commerceos." + kind, TenantId: id + "a", MerchantId: id + "2", Data: data}
}

func bytesOf(t *testing.T, env *eventsv1.Envelope) []byte {
	t.Helper()
	b, err := proto.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func order() *ordersv1.Order {
	return &ordersv1.Order{OrderId: id + "1", OrderNumber: "COS-1001", MerchantId: id + "2", OrderStatus: "placed", Currency: "BDT",
		TotalMinor: 10000, Version: 4, PlacedAt: timestamppb.New(placed), Tenders: []*ordersv1.Tender{
			{TenderIndex: 1, Kind: "provider", PaymentIntentId: id + "3", AmountMinor: 7000, AuthorisedMinor: 7000, CapturedMinor: 4000, RefundedMinor: 500},
			{TenderIndex: 2, Kind: "stored_value", StoredValueAccountId: id + "4", AmountMinor: 3000, CapturedMinor: 3000}}}
}

func TestDecodeReadsWhatEachTopicSays(t *testing.T) {
	payment := &paymentsv1.Payment{PaymentIntentId: id + "3", ProviderAccountId: id + "5"}
	movement := &pricingv1.StoredValueMovement{AccountId: id + "4", AccountKind: "gift_card"}
	seen := importer.SeenOrder{TenantID: id + "a", MerchantID: id + "2", OrderID: id + "1", EventID: id + "9", Version: 4,
		Order: importer.StoreOrder{Number: "COS-1001", Status: "placed", Currency: "BDT", Total: 10000, PlacedAt: placed,
			Tenders: []importer.StoreTender{{Index: 1, PaymentIntentID: id + "3", Amount: 7000, Captured: 4000, Refunded: 500},
				{Index: 2, StoredValueID: id + "4", Amount: 3000, Captured: 3000}}}}
	intent := Intent{TenantID: id + "a", MerchantID: id + "2", IntentID: id + "3", AccountID: id + "5"}
	card := StoredValue{TenantID: id + "a", AccountID: id + "4", Kind: "gift_card"}
	for _, c := range []struct {
		source, kind string
		m            proto.Message
		want         any
	}{
		{"orders", "orders.order.placed.v1", &ordersv1.OrderPlaced{Order: order()}, seen},
		{"orders", "orders.order.updated.v1", &ordersv1.OrderUpdated{Order: order()}, seen},
		{"orders", "orders.order.cancelled.v1", &ordersv1.OrderCancelled{Order: order(), ReasonCode: "shopper"}, seen},
		{"orders", "orders.order.completed.v1", &ordersv1.OrderCompleted{Order: order()}, seen},
		{"payments", "payments.intent.created.v1", &paymentsv1.PaymentIntentCreated{Payment: payment}, intent},
		{"payments", "payments.intent.authorised.v1", &paymentsv1.PaymentAuthorised{Payment: payment}, intent},
		{"payments", "payments.capture.succeeded.v1", &paymentsv1.PaymentCaptured{Payment: payment, AmountMinor: 5, CaptureId: id + "6"}, intent},
		{"payments", "payments.refund.succeeded.v1", &paymentsv1.RefundSucceeded{Payment: payment, Refund: &paymentsv1.Refund{RefundId: id + "7"}}, intent},
		{"pricing", "pricing.stored_value.issued.v1", movement, card},
		{"pricing", "pricing.stored_value.redeemed.v1", movement, card},
		{"pricing", "pricing.stored_value.refunded.v1", movement, card},
		{"orders", "orders.return.requested.v1", &ordersv1.ReturnRequested{}, nil},
		{"pricing", "pricing.promotion.activated.v1", &pricingv1.StoredValueMovement{}, nil},
	} {
		got, err := Decode(bytesOf(t, envelope(t, c.source, c.kind, c.m)))
		if err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %+v, %v", c.kind, got, err)
		}
	}
}

func TestDecodeRefusesWhatCanNeverApply(t *testing.T) {
	for name, change := range map[string]func(*eventsv1.Envelope, *ordersv1.Order){
		"another source":        func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.Source = "checkout" },
		"another merchant":      func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.MerchantId = id + "8" },
		"no tenant":             func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.TenantId = "" },
		"no order":              func(_ *eventsv1.Envelope, o *ordersv1.Order) { proto.Reset(o) },
		"no number":             func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.OrderNumber = "" },
		"unknown status":        func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.OrderStatus = "lost" },
		"no version":            func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.Version = 0 },
		"a version too high":    func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.Version = 1 << 31 },
		"no currency":           func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.Currency = "" },
		"negative total":        func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.TotalMinor = -1 },
		"no placed_at":          func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.PlacedAt = nil },
		"unknown tender kind":   func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.Tenders[0].Kind = "cash" },
		"tender without its id": func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.Tenders[0].PaymentIntentId = "" },
	} {
		env, o := envelope(t, "orders", "orders.order.placed.v1", &ordersv1.OrderPlaced{}), order()
		change(env, o)
		env.Data, _ = proto.Marshal(&ordersv1.OrderPlaced{Order: o})
		if got, err := Decode(bytesOf(t, env)); !errors.Is(err, ErrMalformed) || got != nil {
			t.Errorf("%s: %+v, %v", name, got, err)
		}
	}
	for name, env := range map[string]*eventsv1.Envelope{
		"payment without account": envelope(t, "payments", "payments.intent.created.v1", &paymentsv1.PaymentIntentCreated{Payment: &paymentsv1.Payment{PaymentIntentId: id + "3"}}),
		"unknown account kind":    envelope(t, "pricing", "pricing.stored_value.issued.v1", &pricingv1.StoredValueMovement{AccountId: id + "4", AccountKind: "points"}),
	} {
		if _, err := Decode(bytesOf(t, env)); !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := Decode([]byte{0xff}); !errors.Is(err, ErrMalformed) {
		t.Errorf("no envelope: %v", err)
	}
}

// fakes: one poll, then the context ends.
type fakeClient struct {
	records   []*kgo.Record
	committed int
	stop      context.CancelFunc
}

func (c *fakeClient) PollFetches(context.Context) kgo.Fetches {
	if c.records == nil {
		c.stop()
		return nil
	}
	f := kgo.Fetches{{Topics: []kgo.FetchTopic{{Topic: "orders.v1", Partitions: []kgo.FetchPartition{{Records: c.records}}}}}}
	c.records = nil
	return f
}

func (c *fakeClient) CommitRecords(_ context.Context, rs ...*kgo.Record) error {
	c.committed += len(rs)
	return nil
}

type fakeStore struct {
	errs   []error
	orders int
}

func (s *fakeStore) SeeOrder(context.Context, importer.SeenOrder) error {
	s.orders++
	if len(s.errs) == 0 {
		return nil
	}
	err := s.errs[0]
	s.errs = s.errs[1:]
	return err
}
func (s *fakeStore) SeeIntent(context.Context, string, string, string, string) error { return nil }
func (s *fakeStore) SeeStoredValue(context.Context, string, string, string) error    { return nil }

func TestRunRetriesUntilStoredAndSkipsOnlyWhatCanNeverApply(t *testing.T) {
	good := bytesOf(t, envelope(t, "orders", "orders.order.placed.v1", &ordersv1.OrderPlaced{Order: order()}))
	for name, c := range map[string]struct {
		value []byte
		errs  []error
		calls int
	}{
		"stored":                  {good, nil, 1},
		"database away once":      {good, []error{errors.New("connection refused")}, 2},
		"refused by the database": {good, []error{&pgconn.PgError{Code: "23514"}}, 1},
		"malformed":               {[]byte{0xff}, nil, 0},
	} {
		ctx, cancel := context.WithCancel(context.Background())
		client, store := &fakeClient{records: []*kgo.Record{{Value: c.value}}, stop: cancel}, &fakeStore{errs: c.errs}
		(&Consumer{Client: client, Store: store, Log: slog.New(slog.DiscardHandler)}).Run(ctx)
		if store.orders != c.calls || client.committed != 1 {
			t.Errorf("%s: %d calls, %d committed", name, store.orders, client.committed)
		}
	}
	// Stopped while the database is away: not committed, so it comes again.
	ctx, cancel := context.WithCancel(context.Background())
	client := &fakeClient{records: []*kgo.Record{{Value: good}}, stop: cancel}
	time.AfterFunc(50*time.Millisecond, cancel)
	(&Consumer{Client: client, Store: &fakeStore{errs: []error{errors.New("away"), errors.New("away")}}, Log: slog.New(slog.DiscardHandler)}).Run(ctx)
	if client.committed != 0 {
		t.Error("an event that was not stored was committed")
	}
}
