package importer

import (
	"math"
	"reflect"
	"testing"
	"time"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

func TestCanonicalOrder(t *testing.T) {
	now := time.Date(2026, 12, 25, 0, 0, 0, 0, time.UTC)
	known := store.Known{Intents: map[string]store.Intent{"pi": {MerchantID: "m", AccountID: "psp"}, "theirs": {MerchantID: "other", AccountID: "x"}},
		StoredValues: map[string]string{"gc": "gift_card"}}
	base := func() StoreOrder {
		return StoreOrder{Number: "COS-1", Status: "placed", Currency: "BDT", Total: 10000, PlacedAt: now.Add(1500 * time.Nanosecond),
			Tenders: []StoreTender{{Index: 2, StoredValueID: "gc", Amount: 3000, Captured: 3000, Refunded: 100},
				{Index: 1, PaymentIntentID: "pi", Amount: 7000, Captured: 4000, Refunded: 500}}}
	}
	got, reason := canonicalOrder("m", base(), known, now)
	want := &parse.Record{Kind: parse.KindOrder, ExternalID: "COS-1", Identity: "provider", Currency: "BDT", Order: &parse.Order{
		OrderedAt: now.Add(time.Microsecond), Amount: 10000, MerchantStatus: "placed", Tenders: []parse.Tender{
			{Index: 1, Kind: "provider", ProviderAccountID: "psp", PaymentIntentID: "pi", Amount: 7000, Captured: 4000, Refunded: 500},
			{Index: 2, Kind: "gift_card", StoredValueID: "gc", Amount: 3000, Captured: 3000, Refunded: 100}}}}
	if reason != "" || !reflect.DeepEqual(got, want) {
		t.Fatalf("%s %+v", reason, got)
	}
	free := base()
	free.Total, free.Tenders = 0, nil
	if got, reason := canonicalOrder("m", free, known, now); reason != "" || got.Order.Amount != 0 {
		t.Errorf("an order that cost nothing has no tenders: %s", reason)
	}
	for name, c := range map[string]struct {
		change func(*StoreOrder)
		want   string
	}{
		"too little": {func(o *StoreOrder) { o.Total = 10001 }, reasonTenderSum},
		"too much":   {func(o *StoreOrder) { o.Total = 9999 }, reasonTenderSum},
		"no tenders": {func(o *StoreOrder) { o.Tenders = nil }, reasonTenderSum},
		"a sum that overflows": {func(o *StoreOrder) {
			o.Tenders[0].Amount, o.Tenders[0].Captured = math.MaxInt64, math.MaxInt64
			o.Tenders[1].Amount = math.MaxInt64
		}, reasonTenderSum},
		"nothing paid":            {func(o *StoreOrder) { o.Tenders[1].Amount = 0; o.Tenders[1].Captured = 0; o.Tenders[1].Refunded = 0 }, reasonTenderAmounts},
		"captured over amount":    {func(o *StoreOrder) { o.Tenders[1].Captured = 7001 }, reasonTenderAmounts},
		"refunded over captured":  {func(o *StoreOrder) { o.Tenders[1].Refunded = 4001 }, reasonTenderAmounts},
		"negative refund":         {func(o *StoreOrder) { o.Tenders[1].Refunded = -1 }, reasonTenderAmounts},
		"one index twice":         {func(o *StoreOrder) { o.Tenders[1].Index = 2 }, reasonTenderAmounts},
		"gift card not spent":     {func(o *StoreOrder) { o.Tenders[0].Captured = 2999 }, reasonTenderAmounts},
		"another merchant's card": {func(o *StoreOrder) { o.Tenders[1].PaymentIntentID = "theirs" }, reasonTenderOwner},
		"before 2000":             {func(o *StoreOrder) { o.PlacedAt = time.Date(1999, 12, 31, 0, 0, 0, 0, time.UTC) }, reasonDate},
		"over a year ahead":       {func(o *StoreOrder) { o.PlacedAt = now.AddDate(1, 0, 1) }, reasonDate},
	} {
		o := base()
		c.change(&o)
		if got, reason := canonicalOrder("m", o, known, now); reason != c.want || got != nil {
			t.Errorf("%s: %q, %+v", name, reason, got)
		}
	}
}
