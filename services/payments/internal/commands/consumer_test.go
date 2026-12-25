package commands

import (
	"errors"
	"testing"

	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
)

const (
	tenant   = "00000000-0000-7000-8000-00000000000a"
	merchant = "00000000-0000-7000-8000-0000000000a1"
	command  = "00000000-0000-7000-8000-0000000000c1"
	intent   = "00000000-0000-7000-8000-000000000101"
	source   = "00000000-0000-7000-8000-000000000301"
)

func record(t *testing.T, typ, from string, payload proto.Message, change func(*eventsv1.Envelope)) []byte {
	t.Helper()
	data, err := proto.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	env := &eventsv1.Envelope{Id: command, Type: typ, Source: from, TenantId: tenant, MerchantId: merchant, Data: data}
	if change != nil {
		change(env)
	}
	raw, err := proto.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestDecode(t *testing.T) {
	c, err := Decode(record(t, TypeCapture, "orders", &paymentsv1.Capture{PaymentIntentId: intent, SourceId: source, Attempt: 2,
		AmountMinor: 500, Currency: "BDT", Final: true}, nil))
	if err != nil {
		t.Fatal(err)
	}
	a := c.Ask
	if a.Requester != "orders" || a.MerchantID != merchant || a.IntentID != intent || a.SourceID != source || a.Attempt != 2 ||
		a.Amount != 500 || a.Currency != "BDT" || !a.Final || c.TenantID != tenant || c.CorrelationID != command {
		t.Fatalf("decoded %+v", c)
	}
}

func TestDecodeRefuses(t *testing.T) {
	refund := &paymentsv1.RequestRefund{PaymentIntentId: intent}
	cases := map[string][]byte{
		"a sender that may not refund":  record(t, TypeRefund, "support", refund, nil),
		"exceptions asking for capture": record(t, TypeCapture, "exceptions", &paymentsv1.Capture{}, nil),
		"payments' own refund name":     record(t, TypeRefund, "orphaned_payment", refund, nil),
		"no sender":                     record(t, TypeRefund, "", refund, nil),
		"a list of senders":             record(t, TypeRefund, "orders exceptions", refund, nil),
		"an unknown type":               record(t, "commerceos.payments.command.x.v1", "orders", refund, nil),
		"no tenant":                     record(t, TypeRefund, "orders", refund, func(e *eventsv1.Envelope) { e.TenantId = "" }),
		"a broken payload":              record(t, TypeRefund, "orders", refund, func(e *eventsv1.Envelope) { e.Data = []byte{0xff} }),
		"garbage":                       {0xff, 0x01},
	}
	for name, raw := range cases {
		if _, err := Decode(raw); !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}
