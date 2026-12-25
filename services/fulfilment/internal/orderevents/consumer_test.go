package orderevents

import (
	"context"
	"errors"
	"log/slog"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	ordersv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/orders/v1"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/fulfilment"
)

const id = "00000000-0000-7000-8000-00000000000"

func record(t *testing.T, change func(*eventsv1.Envelope, *ordersv1.Order)) []byte {
	t.Helper()
	o := &ordersv1.Order{OrderId: id + "1", OrderNumber: "1001", MerchantId: id + "2", OrderStatus: "placed", ReservationId: id + "3", Version: 4, FulfilmentMethod: "pickup",
		Lines: []*ordersv1.OrderLine{{LineNo: 1, VariantId: id + "4", Sku: "SKU", Title: "Shirt", Quantity: 3, CancelledQuantity: 1},
			{LineNo: 2, VariantId: id + "5", Quantity: 1, CancelledQuantity: 1}}}
	env := &eventsv1.Envelope{Id: id + "9", Source: "orders", Type: "commerceos.orders.order.placed.v1", TenantId: id + "a", MerchantId: id + "2"}
	if change != nil {
		change(env, o)
	}
	if env.Data == nil {
		env.Data, _ = proto.Marshal(&ordersv1.OrderUpdated{Order: o})
	}
	raw, err := proto.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestDecode(t *testing.T) {
	tenant, o, ok, err := Decode(record(t, nil))
	want := fulfilment.Seen{OrderID: id + "1", MerchantID: id + "2", Number: "1001", Status: "placed", ReservationID: id + "3", Version: 4, Asked: "pickup",
		Lines: []fulfilment.SeenLine{{LineNo: 1, VariantID: id + "4", SKU: "SKU", Title: "Shirt", Quantity: 2}}} // cancelled units are left out
	if err != nil || !ok || tenant != id+"a" || !reflect.DeepEqual(o, want) {
		t.Fatalf("got %s %+v %v %v", tenant, o, ok, err)
	}
	if _, _, ok, err := Decode(record(t, func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.Type = "commerceos.orders.return.requested.v1" })); ok || err != nil {
		t.Errorf("another event type: %v %v", ok, err)
	}
	for name, change := range map[string]func(*eventsv1.Envelope, *ordersv1.Order){
		"another source":   func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.Source = "checkout" },
		"another merchant": func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.MerchantId = id + "8" },
		"no tenant":        func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.TenantId = "" },
		"no order":         func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.Data = []byte{} },
		"bad payload":      func(e *eventsv1.Envelope, _ *ordersv1.Order) { e.Data = []byte{0xff} },
		"no reservation":   func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.ReservationId = "" },
		"unknown status":   func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.OrderStatus = "lost" },
		"unknown method":   func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.FulfilmentMethod = "drone" },
		"no version":       func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.Version = 0 },
		"a line twice":     func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.Lines[1].LineNo = 1 },
		"over-cancelled":   func(_ *eventsv1.Envelope, o *ordersv1.Order) { o.Lines[0].CancelledQuantity = 4 },
	} {
		if _, _, ok, err := Decode(record(t, change)); ok || !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: %v %v", name, ok, err)
		}
	}
}

type script struct {
	errs []error
	seen int
}

func (s *script) See(context.Context, string, fulfilment.Seen) (bool, error) {
	s.seen++
	if s.seen <= len(s.errs) {
		return false, s.errs[s.seen-1]
	}
	return true, nil
}

func TestHandleRetriesUntilStored(t *testing.T) {
	for name, c := range map[string]struct {
		value []byte
		errs  []error
		want  int
	}{
		"stored":             {record(t, nil), nil, 1},
		"the database blips": {record(t, nil), []error{errors.New("connection reset"), &pgconn.PgError{Code: "40001"}}, 3},
		"never acceptable":   {record(t, nil), []error{&pgconn.PgError{Code: "23514"}}, 1},
		"malformed":          {[]byte{0xff}, nil, 0},
	} {
		s := &script{errs: c.errs}
		(&Consumer{Orders: s, Log: slog.New(slog.DiscardHandler)}).handle(context.Background(), &kgo.Record{Value: c.value})
		if s.seen != c.want {
			t.Errorf("%s: tried %d times, want %d", name, s.seen, c.want)
		}
	}
}
