package indexer

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	catalogv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/catalog/v1"
	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/catalog"
)

func product() *catalogv1.Product {
	return &catalogv1.Product{
		ProductId: uuid.NewString(), MerchantId: uuid.NewString(), Version: 3, Handle: "linen-shirt", Title: "Linen shirt",
		Status: catalogv1.ProductStatus_PRODUCT_STATUS_PUBLISHED, AttributesJson: `{"brand":"Acme","material":"linen"}`,
		Options: []string{"Colour"},
		Variants: []*catalogv1.Variant{
			{VariantId: uuid.NewString(), Sku: "LS-RED", OptionValues: []string{"Red"}, Status: catalogv1.VariantStatus_VARIANT_STATUS_ACTIVE},
			{VariantId: uuid.NewString(), Sku: "LS-OLD", OptionValues: []string{"Old"}, Status: catalogv1.VariantStatus_VARIANT_STATUS_ARCHIVED},
		},
		Categories: []*catalogv1.Category{{CategoryId: uuid.NewString(), Path: "apparel.shirts.linen", Name: "Linen"},
			{CategoryId: uuid.NewString(), Path: "apparel.sale", Name: "Sale"}},
		UpdatedAt: timestamppb.New(time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)),
	}
}

func encode(t *testing.T, typ string, p *catalogv1.Product) []byte {
	t.Helper()
	var msg proto.Message
	switch typ {
	case catalog.TypeVariantArchived:
		msg = &catalogv1.VariantArchived{Product: p, VariantId: p.Variants[1].VariantId}
	case catalog.TypeProductPublish:
		msg = &catalogv1.ProductPublished{Product: p}
	default:
		msg = &catalogv1.ProductUpdated{Product: p}
	}
	row, err := outbox.Event(catalog.Source, outbox.Meta{TenantID: strings.ToUpper(uuid.NewString()), MerchantID: p.MerchantId,
		OccurredAt: time.Now()}, catalog.Topic, typ, msg)
	if err != nil {
		t.Fatal(err)
	}
	return row.Payload
}

func TestDecodeBuildsTheCatalogFields(t *testing.T) {
	p := product()
	u, ok, err := Decode(encode(t, catalog.TypeProductPublish, p))
	if err != nil || !ok {
		t.Fatalf("decode: %v %v", ok, err)
	}
	if u.ProductID != p.ProductId || u.Version != 3 || !u.At.Equal(p.UpdatedAt.AsTime()) || u.TenantID != strings.ToLower(u.TenantID) {
		t.Fatalf("update: %+v", u)
	}
	f := u.Fields
	if f["status"] != "published" || f["brand"] != "Acme" || f["handle"] != "linen-shirt" {
		t.Fatalf("fields: %v", f)
	}
	want := []string{"apparel", "apparel.sale", "apparel.shirts", "apparel.shirts.linen"}
	if got := f["categories"].([]string); !slices.Equal(got, want) {
		t.Fatalf("categories must list every ancestor once: %v", got)
	}
	if v := f["variants"].([]any); len(v) != 1 || v[0].(map[string]any)["sku"] != "LS-RED" {
		t.Fatalf("only active variants are searchable: %v", v)
	}
}

func TestDecodeEveryProductEventType(t *testing.T) {
	for _, typ := range types {
		if _, ok, err := Decode(encode(t, typ, product())); err != nil || !ok {
			t.Errorf("%s: %v %v", typ, ok, err)
		}
	}
}

func TestDecodeIgnoresOtherTypes(t *testing.T) {
	b, _ := proto.Marshal(&eventsv1.Envelope{Id: uuid.NewString(), Type: "commerceos.pricing.price.changed.v1", Source: "pricing"})
	if _, ok, err := Decode(b); ok || err != nil {
		t.Fatalf("other types are not the indexer's: %v %v", ok, err)
	}
}

func reenvelope(t *testing.T, change func(*eventsv1.Envelope)) []byte {
	t.Helper()
	var env eventsv1.Envelope
	if err := proto.Unmarshal(encode(t, catalog.TypeProductUpdated, product()), &env); err != nil {
		t.Fatal(err)
	}
	change(&env)
	b, err := proto.Marshal(&env)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestDecodeRefusesMalformedEvents(t *testing.T) {
	cases := map[string][]byte{
		"not protobuf": []byte("{not proto"),
		// Only the catalog may say what a product is.
		"wrong source":      reenvelope(t, func(e *eventsv1.Envelope) { e.Source = "pricing" }),
		"merchant mismatch": reenvelope(t, func(e *eventsv1.Envelope) { e.MerchantId = uuid.NewString() }),
		"bad tenant":        reenvelope(t, func(e *eventsv1.Envelope) { e.TenantId = "t1" }),
		"no version":        func() []byte { p := product(); p.Version = 0; return encode(t, catalog.TypeProductUpdated, p) }(),
		"bad id":            func() []byte { p := product(); p.ProductId = "x"; return encode(t, catalog.TypeProductUpdated, p) }(),
		"bad attributes": func() []byte {
			p := product()
			p.AttributesJson = "[1]"
			return encode(t, catalog.TypeProductUpdated, p)
		}(),
	}
	for name, b := range cases {
		if _, ok, err := Decode(b); ok || !errors.Is(err, errMalformed) {
			t.Errorf("%s: want malformed, got %v %v", name, ok, err)
		}
	}
}

func TestFieldsWithoutBrandOrCategories(t *testing.T) {
	p := product()
	p.AttributesJson, p.Categories, p.Variants = "", nil, nil
	f, err := Fields(p)
	if err != nil {
		t.Fatal(err)
	}
	if f["brand"] != nil || len(f["categories"].([]string)) != 0 || len(f["variants"].([]any)) != 0 {
		t.Fatalf("fields: %v", f)
	}
}
