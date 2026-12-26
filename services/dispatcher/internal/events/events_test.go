package events

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	ordersv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/orders/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	reconv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/recon/v1"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
)

func record(t *testing.T, change func(*eventsv1.Envelope), typ string, data proto.Message) []byte {
	t.Helper()
	raw, err := proto.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	env := &eventsv1.Envelope{Id: uuid.NewString(), Type: "commerceos." + typ + ".v1", Source: strings.SplitN(typ, ".", 2)[0],
		TenantId: uuid.NewString(), MerchantId: uuid.NewString(), OccurredAt: timestamppb.Now(), Data: raw}
	if change != nil {
		change(env)
	}
	out, err := proto.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestAccountLinks(t *testing.T) {
	const typ = "platform.customer.link_requested"
	if slices.Contains(Types(), "commerceos."+typ+".v1") {
		t.Error("a webhook may subscribe to account links")
	}
	for purpose, key := range map[string]string{"register": "account.registration", "reset": "account.password_reset", "other": ""} {
		link := uuid.NewString()
		e, err := Decode("platform.customers.v1", record(t, nil, typ, &platformv1.CustomerLinkRequested{LinkId: link, Purpose: purpose}))
		if err != nil || e == nil || !e.Private {
			t.Fatalf("%s: %+v %v", purpose, e, err)
		}
		m, err := plan(*e)
		if key == "" {
			if err == nil {
				t.Errorf("%s was planned: %+v", purpose, m)
			}
			continue
		}
		if err != nil || m.Key != key || m.LinkID != link || m.OrderID != "" {
			t.Errorf("%s: %+v %v", purpose, m, err)
		}
	}
	if e, err := Decode("platform.customers.v1", record(t, nil, "platform.customer.registered", &platformv1.CustomerRegistered{})); e != nil || err != nil {
		t.Errorf("the other account events are passed over: %v %v", e, err)
	}
}

func TestDecode(t *testing.T) {
	placed := &ordersv1.OrderPlaced{Order: &ordersv1.Order{OrderId: uuid.NewString(), TotalMinor: 1250}}
	e, err := Decode("orders.v1", record(t, nil, "orders.order.placed", placed))
	if err != nil || e == nil || e.OccurredAt.Nanosecond()%1000 != 0 {
		t.Fatalf("%+v %v", e, err)
	}
	if got := e.Data.(*ordersv1.OrderPlaced).GetOrder().GetTotalMinor(); got != 1250 {
		t.Errorf("total %d", got)
	}
	if e, err := Decode("orders.v1", record(t, nil, "orders.command.refused", &ordersv1.CommandRefused{})); e != nil || err != nil {
		t.Errorf("an internal event is passed over: %v %v", e, err)
	}
	for name, raw := range map[string][]byte{
		"another service's topic": record(t, func(e *eventsv1.Envelope) { e.Source = "support" }, "orders.order.placed", placed),
		"another service's type":  record(t, func(e *eventsv1.Envelope) { e.Type = "commerceos.payments.refund.succeeded.v1" }, "orders.order.placed", placed),
		"no tenant":               record(t, func(e *eventsv1.Envelope) { e.TenantId = "" }, "orders.order.placed", placed),
		"a broken id":             record(t, func(e *eventsv1.Envelope) { e.Id = "x" }, "orders.order.placed", placed),
		"no time":                 record(t, func(e *eventsv1.Envelope) { e.OccurredAt = nil }, "orders.order.placed", placed),
		"a broken payload":        record(t, func(e *eventsv1.Envelope) { e.Data = []byte{0xff} }, "orders.order.placed", placed),
		"not an envelope":         {0xff, 0xff},
		"too big":                 make([]byte, maxEvent+1),
	} {
		if _, err := Decode("orders.v1", raw); !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestPublicJSON(t *testing.T) {
	raw, err := publicJSON(&reconv1.RunCompleted{RunId: "r", FindingsUri: "s3://internal/x", FactsUri: "s3://internal/y", InputCommitWatermark: 7})
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "internal") || got["input_commit_watermark"] != "7" || got["run_id"] != "r" || got["engine_version"] != "" {
		t.Errorf("%s", raw)
	}
}

func TestPlan(t *testing.T) {
	order := uuid.NewString()
	refund := func(dest string, minor int64) *ordersv1.OrderRefundCompleted {
		return &ordersv1.OrderRefundCompleted{Refund: &ordersv1.OrderRefund{OrderId: order, Destination: dest, AmountMinor: minor, Currency: "USD"}}
	}
	back := &ordersv1.Return{OrderId: order}
	parcel := &fulfilmentv1.Shipment{OrderId: order, Carrier: "sandbox", Lines: []*fulfilmentv1.Line{{Quantity: 2}, {Quantity: 1}}}
	for _, c := range []struct {
		data  proto.Message
		key   string
		facts map[string]string
	}{
		{&ordersv1.OrderPlaced{Order: &ordersv1.Order{OrderId: order}}, "order.confirmation", nil},
		{&ordersv1.OrderCancelled{Order: &ordersv1.Order{OrderId: order}}, "order.cancelled", nil},
		{&ordersv1.ReturnApproved{ReturnRequest: back}, "return.approved", nil},
		{&ordersv1.ReturnRejected{ReturnRequest: back}, "return.rejected", nil},
		{&ordersv1.ReturnReceived{ReturnRequest: back}, "return.received", nil},
		{refund("tender", 1250), "refund.issued", map[string]string{"refund_amount": "12.50 USD"}},
		{refund("store_credit", 1250), "", nil},
		{&ordersv1.StoreCreditIssued{OrderId: order, AmountMinor: 500, Currency: "JPY"}, "store_credit.issued", map[string]string{"credit_amount": "500 JPY"}},
		{&fulfilmentv1.ShipmentShipped{Shipment: parcel}, "shipment.dispatched", map[string]string{"item_count": "3", "carrier": "sandbox", "tracking_number": "–"}},
		{&fulfilmentv1.ShipmentDelivered{Shipment: parcel}, "shipment.delivered", map[string]string{"item_count": "3"}},
		{&fulfilmentv1.PickupReady{Pickup: &fulfilmentv1.Pickup{OrderId: order, CollectBy: timestamppb.New(time.Date(2027, 2, 1, 9, 0, 0, 0, time.UTC))}},
			"pickup.ready", map[string]string{"collect_by": "1 February 2027"}},
		{&fulfilmentv1.PickupExpired{Pickup: &fulfilmentv1.Pickup{OrderId: order}}, "pickup.expired", nil},
		{&ordersv1.OrderUpdated{}, "", nil},
	} {
		m, err := plan(Event{ID: uuid.NewString(), MerchantID: uuid.NewString(), Data: c.data})
		if err != nil {
			t.Errorf("%T: %v", c.data, err)
			continue
		}
		if c.key == "" {
			if m != nil {
				t.Errorf("%T calls for no message, got %s", c.data, m.Key)
			}
			continue
		}
		if m == nil || m.Key != c.key || m.OrderID != order {
			t.Errorf("%T: %+v", c.data, m)
			continue
		}
		k, ok := messages.Find(m.Key)
		if !ok {
			t.Errorf("%s is not in the catalogue", m.Key)
		}
		for name, want := range c.facts {
			if m.Facts[name] != want {
				t.Errorf("%s: %s = %q, want %q", m.Key, name, m.Facts[name], want)
			}
		}
		for _, v := range k.Variables { // every variable has a source
			if _, fact := m.Facts[v]; !fact && v != "customer_name" && v != "order_number" && v != "order_total" {
				t.Errorf("%s: nothing fills %s", m.Key, v)
			}
		}
	}
	for name, d := range map[string]proto.Message{"no amount": refund("tender", 0), "negative": refund("tender", -5), "no order": &ordersv1.OrderPlaced{}} {
		if m, err := plan(Event{MerchantID: uuid.NewString(), Data: d}); err == nil {
			t.Errorf("%s: %+v", name, m)
		}
	}
}

func TestTooOld(t *testing.T) {
	now := time.Now()
	if tooOld(now.Add(-time.Hour), now, 72*time.Hour) || !tooOld(now.Add(-73*time.Hour), now, 72*time.Hour) || !tooOld(now.Add(2*time.Hour), now, 72*time.Hour) {
		t.Error("only events of the last days are announced")
	}
}
