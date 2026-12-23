package inventory

import (
	"errors"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

const (
	v1 = "01940000-0000-7000-8000-0000000000a1"
	v2 = "01940000-0000-7000-8000-0000000000a2"
	l1 = "01940000-0000-7000-8000-0000000000b1"
	s1 = "01940000-0000-7000-8000-0000000000c1"
	s2 = "01940000-0000-7000-8000-0000000000c2"
	m1 = "01940000-0000-7000-8000-0000000000d1"
)

func TestNormaliseMergesAndValidates(t *testing.T) {
	keys, sums, err := normalise([]LineInput{{VariantID: v1, Quantity: 2}, {VariantID: v2, LocationID: l1, Quantity: 1},
		{VariantID: v1, Quantity: 3}})
	if err != nil {
		t.Fatal(err)
	}
	if len(keys) != 2 || sums[lineKey{variant: v1}] != 5 || sums[lineKey{variant: v2, location: l1}] != 1 {
		t.Fatalf("keys %v sums %v", keys, sums)
	}
	for name, lines := range map[string][]LineInput{
		"no lines":         nil,
		"zero quantity":    {{VariantID: v1}},
		"negative":         {{VariantID: v1, Quantity: -1}},
		"item and variant": {{StockItemID: s1, VariantID: v1, Quantity: 1}},
		"neither":          {{Quantity: 1}},
		"bad uuid":         {{VariantID: "nope", Quantity: 1}},
		"too many units":   {{VariantID: v1, Quantity: MaxQuantity}, {VariantID: v1, Quantity: 1}},
	} {
		var e *Error
		if _, _, err := normalise(lines); !errors.As(err, &e) || e.Status != 422 {
			t.Errorf("%s: got %v, want 422", name, err)
		}
	}
}

func TestSameRequest(t *testing.T) {
	r := Reservation{MerchantID: m1, Lines: []ReservationLine{
		{StockItemID: s1, VariantID: v1, LocationID: l1, Quantity: 5},
		{StockItemID: s2, VariantID: v2, LocationID: l1, Quantity: 1},
	}}
	same := func(merchant string, lines ...LineInput) bool {
		keys, sums, err := normalise(lines)
		if err != nil {
			t.Fatal(err)
		}
		return sameRequest(r, merchant, keys, sums)
	}
	if !same(m1, LineInput{VariantID: v1, Quantity: 5}, LineInput{StockItemID: s2, Quantity: 1}) {
		t.Fatal("the same lines, named differently, are the same request")
	}
	if same(m1, LineInput{VariantID: v1, Quantity: 4}, LineInput{StockItemID: s2, Quantity: 1}) {
		t.Fatal("a different quantity is a different request")
	}
	if same(m1, LineInput{VariantID: v1, Quantity: 5}) {
		t.Fatal("fewer lines is a different request")
	}
	if same(v2, LineInput{VariantID: v1, Quantity: 5}, LineInput{StockItemID: s2, Quantity: 1}) {
		t.Fatal("another merchant is a different request")
	}
}

func TestCrossings(t *testing.T) {
	th := int64(3)
	e := &emitter{}
	was := map[string]before{s1: {available: 4}, s2: {available: 0}}
	now := map[string]StockItem{
		s1: {ID: s1, Available: 0, LowStockThreshold: &th}, // sold out, and fell below the threshold
		s2: {ID: s2, Available: 2, LowStockThreshold: &th}, // back in stock, below a threshold it was not flagged for
	}
	if err := e.crossings(was, now); err != nil {
		t.Fatal(err)
	}
	var types []string
	for _, r := range e.rows {
		types = append(types, r.EventType)
	}
	want := []string{TypeAvailabilityChanged, TypeStockLow, TypeAvailabilityChanged, TypeStockLow}
	if !slices.Equal(types, want) {
		t.Fatalf("got %v, want %v", types, want)
	}
	// Already low before: no second low event.
	e = &emitter{}
	if err := e.crossings(map[string]before{s1: {available: 2, low: true}},
		map[string]StockItem{s1: {ID: s1, Available: 1, LowStockThreshold: &th}}); err != nil {
		t.Fatal(err)
	}
	if len(e.rows) != 0 {
		t.Fatalf("a fall that stays below the threshold announced %d events", len(e.rows))
	}
}

func TestClassify(t *testing.T) {
	for constraint, code := range map[string]string{
		"stock_items_no_oversell":                          "stock_reserved",
		"stock_items_on_hand_check":                        "insufficient_stock",
		"stock_items_tenant_id_variant_id_location_id_key": "stock_item_exists",
		"stock_locations_tenant_id_merchant_id_code_key":   "location_code_taken",
	} {
		var e *Error
		if err := Classify(&pgconn.PgError{Code: "23514", ConstraintName: constraint}); !errors.As(err, &e) || e.Code != code {
			t.Errorf("%s: got %v, want %s", constraint, err, code)
		}
	}
	var e *Error
	for _, code := range []string{"55P03", "57014"} {
		if err := Classify(&pgconn.PgError{Code: code}); !errors.As(err, &e) || e.Status != 503 || e.Code != "busy" {
			t.Errorf("%s: got %v, want 503 busy", code, err)
		}
	}
	if err := Classify(&pgconn.PgError{Code: "40P01"}); errors.As(err, &e) {
		t.Fatal("a deadlock is not a refusal: it stays internal")
	}
}
