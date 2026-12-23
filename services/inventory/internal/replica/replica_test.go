package replica

import (
	"errors"
	"testing"

	"google.golang.org/protobuf/proto"

	catalogv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/catalog/v1"
	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
)

const (
	tenant   = "01940000-0000-7000-8000-000000000001"
	merchant = "01940000-0000-7000-8000-000000000002"
	product  = "01940000-0000-7000-8000-000000000003"
	variant  = "01940000-0000-7000-8000-000000000004"
	updated  = "commerceos.catalog.product.updated.v1"
)

func record(t *testing.T, typ, source, envMerchant string, payload proto.Message) []byte {
	t.Helper()
	data, err := proto.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	b, err := proto.Marshal(&eventsv1.Envelope{Id: "e1", Type: typ, Source: source, TenantId: tenant,
		MerchantId: envMerchant, Data: data})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func product1(variants ...*catalogv1.Variant) *catalogv1.Product {
	return &catalogv1.Product{ProductId: product, MerchantId: merchant, Version: 3,
		Status: catalogv1.ProductStatus_PRODUCT_STATUS_PUBLISHED, Variants: variants}
}

func TestDecodeEveryProductEventType(t *testing.T) {
	v := &catalogv1.Variant{VariantId: variant, Sku: "TEE-S", Status: catalogv1.VariantStatus_VARIANT_STATUS_ACTIVE}
	for typ, msg := range map[string]proto.Message{
		updated: &catalogv1.ProductUpdated{Product: product1(v)},
		"commerceos.catalog.product.published.v1": &catalogv1.ProductPublished{Product: product1(v)},
		"commerceos.catalog.product.archived.v1":  &catalogv1.ProductArchived{Product: product1(v)},
		"commerceos.catalog.variant.created.v1":   &catalogv1.VariantCreated{Product: product1(v), VariantId: variant},
		"commerceos.catalog.variant.archived.v1":  &catalogv1.VariantArchived{Product: product1(v), VariantId: variant},
	} {
		s, ok, err := Decode(record(t, typ, "catalog", merchant, msg))
		if err != nil || !ok {
			t.Fatalf("%s: ok=%v err=%v", typ, ok, err)
		}
		if s.ProductID != product || s.Status != "published" || s.Version != 3 || len(s.Variants) != 1 ||
			s.Variants[0] != (Variant{ID: variant, SKU: "TEE-S", Status: "active"}) {
			t.Fatalf("%s: %+v", typ, s)
		}
	}
}

func TestDecodeIgnoresOtherTypes(t *testing.T) {
	b := record(t, "commerceos.pricing.price_list.published.v1", "pricing", merchant, &catalogv1.ProductUpdated{})
	if _, ok, err := Decode(b); ok || err != nil {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
}

func TestDecodeRefusesWhatCanNeverApply(t *testing.T) {
	good := &catalogv1.Variant{VariantId: variant, Sku: "TEE-S", Status: catalogv1.VariantStatus_VARIANT_STATUS_ACTIVE}
	badID := &catalogv1.Variant{VariantId: "x", Sku: "A", Status: catalogv1.VariantStatus_VARIANT_STATUS_ACTIVE}
	unspecified := &catalogv1.Product{ProductId: product, MerchantId: merchant, Version: 1}
	ev := func(p *catalogv1.Product) proto.Message { return &catalogv1.ProductUpdated{Product: p} }
	cases := map[string][]byte{
		"not an envelope":      []byte("\xff\xff"),
		"wrong source":         record(t, updated, "pricing", merchant, ev(product1(good))),
		"merchant mismatch":    record(t, updated, "catalog", product, ev(product1(good))),
		"no product":           record(t, updated, "catalog", merchant, &catalogv1.ProductUpdated{}),
		"unspecified status":   record(t, updated, "catalog", merchant, ev(unspecified)),
		"bad variant id":       record(t, updated, "catalog", merchant, ev(product1(badID))),
		"variant listed twice": record(t, updated, "catalog", merchant, ev(product1(good, good))),
	}
	for name, b := range cases {
		if _, _, err := Decode(b); !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: got %v, want ErrMalformed", name, err)
		}
	}
}
