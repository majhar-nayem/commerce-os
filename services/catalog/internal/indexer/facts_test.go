package indexer

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	inventoryv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/inventory/v1"
	pricingv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/pricing/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/search"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

func wrap(t *testing.T, source, typ string, msg proto.Message, change ...func(*eventsv1.Envelope)) []byte {
	t.Helper()
	row, err := outbox.Event(source, outbox.Meta{TenantID: uuid.NewString(), MerchantID: uuid.NewString(), OccurredAt: time.Now()}, "t", typ, msg)
	if err != nil {
		t.Fatal(err)
	}
	var env eventsv1.Envelope
	if err := proto.Unmarshal(row.Payload, &env); err != nil {
		t.Fatal(err)
	}
	for _, f := range change {
		f(&env)
	}
	b, err := proto.Marshal(&env)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func activated() *pricingv1.PriceListVersionActivated {
	return &pricingv1.PriceListVersionActivated{PriceListId: uuid.NewString(), VersionId: uuid.NewString(), Currency: "BDT", Priority: 7,
		ValidFrom: timestamppb.New(time.Unix(1000, 0)), ValidUntil: timestamppb.New(time.Unix(2000, 0)), SupersededVersionId: uuid.NewString(),
		Prices: []*pricingv1.VariantPrice{{VariantId: uuid.NewString(), AmountMinor: 1500}}}
}

func TestDecodePrices(t *testing.T) {
	e := activated()
	u, ok, err := DecodePrices(wrap(t, "pricing", typePricesActivated, e))
	v := u.Version
	if err != nil || !ok || v.ID != e.VersionId || v.ListID != e.PriceListId || v.Priority != 7 || v.Supersedes != e.SupersededVersionId ||
		v.Until == nil || v.Until.Unix() != 2000 || v.Prices[e.Prices[0].VariantId] != 1500 {
		t.Fatalf("%+v %v %v", u, ok, err)
	}
	e.CustomerGroupId = uuid.NewString()
	if _, ok, err := DecodePrices(wrap(t, "pricing", typePricesActivated, e)); ok || err != nil {
		t.Fatalf("a list for some customers must not be shown to everyone: %v %v", ok, err)
	}
	if _, ok, err := DecodePrices(wrap(t, "pricing", "commerceos.pricing.promotion.activated.v1", e)); ok || err != nil {
		t.Fatalf("other types are ignored: %v %v", ok, err)
	}
	bad := map[string]func(*pricingv1.PriceListVersionActivated){
		"version":    func(e *pricingv1.PriceListVersionActivated) { e.VersionId = "v" },
		"currency":   func(e *pricingv1.PriceListVersionActivated) { e.Currency = "taka" },
		"no start":   func(e *pricingv1.PriceListVersionActivated) { e.ValidFrom = nil },
		"window":     func(e *pricingv1.PriceListVersionActivated) { e.ValidUntil = e.ValidFrom },
		"superseded": func(e *pricingv1.PriceListVersionActivated) { e.SupersededVersionId = "v" },
		"variant":    func(e *pricingv1.PriceListVersionActivated) { e.Prices[0].VariantId = "v" },
		"amount":     func(e *pricingv1.PriceListVersionActivated) { e.Prices[0].AmountMinor = -1 },
	}
	for name, change := range bad {
		e := activated()
		change(e)
		if _, ok, err := DecodePrices(wrap(t, "pricing", typePricesActivated, e)); ok || !errors.Is(err, errMalformed) {
			t.Errorf("%s: %v %v", name, ok, err)
		}
	}
	// Only pricing may say what a price is.
	if _, _, err := DecodePrices(wrap(t, "inventory", typePricesActivated, activated())); !errors.Is(err, errMalformed) {
		t.Errorf("source: %v", err)
	}
	noTenant := func(e *eventsv1.Envelope) { e.TenantId = "t" }
	if _, _, err := DecodePrices(wrap(t, "pricing", typePricesActivated, activated(), noTenant)); !errors.Is(err, errMalformed) {
		t.Errorf("tenant: %v", err)
	}
}

func TestDecodeStockTakesEveryEventWithLevels(t *testing.T) {
	level := &inventoryv1.StockLevel{StockItemId: uuid.NewString(), VariantId: uuid.NewString(), Available: 3, Version: 9}
	many := []*inventoryv1.StockLevel{level}
	for typ, msg := range map[string]proto.Message{
		typeStockReserved:       &inventoryv1.StockReserved{Levels: many},
		typeReservationReleased: &inventoryv1.ReservationReleased{Levels: many},
		typeReservationExpired:  &inventoryv1.ReservationExpired{Levels: many},
		typeStockShipped:        &inventoryv1.StockShipped{Levels: many},
		typeStockAdjusted:       &inventoryv1.StockAdjusted{Level: level},
		typeStockLow:            &inventoryv1.StockLow{Level: level},
		typeAvailabilityChanged: &inventoryv1.StockAvailabilityChanged{Level: level},
	} {
		u, ok, err := DecodeStock(wrap(t, "inventory", typ, msg))
		if err != nil || !ok || len(u.Levels) != 1 || u.Levels[0] != (store.StockLevel{StockItemID: level.StockItemId, VariantID: level.VariantId, Available: 3, Version: 9}) {
			t.Errorf("%s: %+v %v %v", typ, u, ok, err)
		}
	}
	if _, ok, err := DecodeStock(wrap(t, "inventory", "commerceos.inventory.reservation.confirmed.v1", &inventoryv1.ReservationConfirmed{})); ok || err != nil {
		t.Errorf("a confirmation changes no quantity: %v %v", ok, err)
	}
	// The same stock item twice in one event: the later version counts.
	older := &inventoryv1.StockLevel{StockItemId: level.StockItemId, VariantId: level.VariantId, Available: 8, Version: 8}
	u, _, err := DecodeStock(wrap(t, "inventory", typeStockShipped, &inventoryv1.StockShipped{Levels: []*inventoryv1.StockLevel{level, older}}))
	if err != nil || len(u.Levels) != 1 || u.Levels[0].Available != 3 {
		t.Errorf("%+v %v", u, err)
	}
	if _, _, err := DecodeStock(wrap(t, "inventory", typeStockAdjusted, &inventoryv1.StockAdjusted{})); !errors.Is(err, errMalformed) {
		t.Errorf("no level: %v", err)
	}
	if _, _, err := DecodeStock(wrap(t, "catalog", typeStockAdjusted, &inventoryv1.StockAdjusted{Level: level})); !errors.Is(err, errMalformed) {
		t.Errorf("source: %v", err)
	}
}

func TestPermanent(t *testing.T) {
	for _, c := range []struct {
		err  error
		want bool
	}{
		{&search.HTTPError{Status: 400}, true},
		{&search.HTTPError{Status: 503}, false},
		{&pgconn.PgError{Code: "22003"}, true},
		{&pgconn.PgError{Code: "23514"}, true},
		{&pgconn.PgError{Code: "40001"}, false},
		{errors.New("connection refused"), false},
	} {
		if permanent(c.err) != c.want {
			t.Errorf("%v: want %v", c.err, c.want)
		}
	}
}

type fakeFacts struct {
	Facts
	due     []store.PriceVersionRef
	indexed []string
}

func (f *fakeFacts) DuePriceVersions(context.Context, int) ([]store.PriceVersionRef, error) {
	return f.due, nil
}
func (f *fakeFacts) ProductsPriced(_ context.Context, _, version string) ([]string, time.Time, error) {
	return []string{"product-of-" + version}, time.Now(), nil
}
func (f *fakeFacts) ProductFacts(context.Context, string, string) (*store.ProductFacts, error) {
	return &store.ProductFacts{Version: 1}, nil
}
func (f *fakeFacts) PricesIndexed(_ context.Context, _, version, _ string, _ time.Time) error {
	f.indexed = append(f.indexed, version)
	return nil
}

type fakeIndex struct {
	Index
	fail map[string]error
}

func (f fakeIndex) EnsureTenantAlias(context.Context, string) error { return nil }
func (f fakeIndex) Apply(_ context.Context, _, product, _ string, _ int64, _ map[string]any, _ time.Time) (string, error) {
	return "updated", f.fail[product]
}

func TestTickMarksOnlyWhatTheIndexTook(t *testing.T) {
	facts := &fakeFacts{due: []store.PriceVersionRef{{TenantID: "t", VersionID: "down"}, {TenantID: "t", VersionID: "refused"}, {TenantID: "t", VersionID: "fine"}}}
	x := &Indexer{Facts: facts, Log: slog.New(slog.NewTextHandler(io.Discard, nil)), Index: fakeIndex{fail: map[string]error{
		"product-of-down":    &search.HTTPError{Status: 503},
		"product-of-refused": &search.HTTPError{Status: 400},
	}}}
	n, err := x.Tick(context.Background())
	if n != 2 || err == nil || len(facts.indexed) != 2 || facts.indexed[0] != "refused" || facts.indexed[1] != "fine" {
		t.Fatalf("a version stays due until its products are written, and holds up no other: %d %v %v", n, err, facts.indexed)
	}
}
