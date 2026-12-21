package catalog

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

func valid() CreateProduct {
	return CreateProduct{
		Handle: "  Linen-Shirt ", Title: " Linen shirt ", Options: []string{" Colour", "Size "},
		Variants: []VariantInput{{SKU: " LS-RED-M ", OptionValues: []string{"Red ", " M"}}},
		Media:    []MediaInput{{ObjectKey: "m/ls/red.jpg", ContentType: "image/jpeg", VariantSKU: "ls-red-m"}},
	}
}

func TestCreateProductNormalises(t *testing.T) {
	c := valid()
	if err := c.normalise(); err != nil {
		t.Fatal(err)
	}
	v := c.Variants[0]
	if c.Handle != "linen-shirt" || c.Title != "Linen shirt" || c.Options[0] != "Colour" || c.Options[1] != "Size" ||
		v.SKU != "LS-RED-M" || v.OptionValues[0] != "Red" || v.OptionValues[1] != "M" || v.TaxClass != "standard" {
		t.Fatalf("normalised: %+v", c)
	}
}

func TestCreateProductRefusals(t *testing.T) {
	cases := map[string]func(*CreateProduct){
		"handle with space":       func(c *CreateProduct) { c.Handle = "linen shirt" },
		"handle starts with dash": func(c *CreateProduct) { c.Handle = "-x" },
		"empty title":             func(c *CreateProduct) { c.Title = "  " },
		"control in title":        func(c *CreateProduct) { c.Title = "a\x00b" },
		"four options":            func(c *CreateProduct) { c.Options = []string{"a", "b", "c", "d"} },
		"option twice":            func(c *CreateProduct) { c.Options = []string{"Size", "Size"} },
		"too few values":          func(c *CreateProduct) { c.Variants[0].OptionValues = []string{"Red"} },
		"blank value":             func(c *CreateProduct) { c.Variants[0].OptionValues = []string{"Red", " "} },
		"unit separator":          func(c *CreateProduct) { c.Variants[0].OptionValues = []string{"Red\x1f", "M"} },
		"bad tax class":           func(c *CreateProduct) { c.Variants[0].TaxClass = "Standard!" },
		"negative weight":         func(c *CreateProduct) { w := int32(-1); c.Variants[0].WeightGrams = &w },
		"bad category id":         func(c *CreateProduct) { c.CategoryIDs = []string{"apparel"} },
		"absolute object key":     func(c *CreateProduct) { c.Media[0].ObjectKey = "/etc/passwd" },
		"object key climbs":       func(c *CreateProduct) { c.Media[0].ObjectKey = "a/../../b" },
		"media type":              func(c *CreateProduct) { c.Media[0].ContentType = "text/html" },
		"too many variants":       func(c *CreateProduct) { c.Variants = make([]VariantInput, MaxVariants+1) },
	}
	for name, change := range cases {
		c := valid()
		change(&c)
		err := c.normalise()
		var e *Error
		if !errors.As(err, &e) || e.Status != 422 {
			t.Errorf("%s: want 422, got %v", name, err)
		}
	}
}

func TestCategoryIDsAreCanonicalAndDeduplicated(t *testing.T) {
	id := uuid.NewString()
	got, err := uuidList("category_ids", []string{strings.ToUpper(id), id}, 5)
	if err != nil || len(got) != 1 || got[0] != id {
		t.Fatalf("%v %v", got, err)
	}
}

func TestJSONObject(t *testing.T) {
	for raw, ok := range map[string]bool{"": true, "null": true, `{"brand":"Acme"}`: true, "[]": false, `"x"`: false,
		`{"a":"\u0000"}`: false, "{": false} {
		out, err := jsonObject("attributes", json.RawMessage(raw))
		if (err == nil) != ok {
			t.Errorf("%q: %v", raw, err)
		}
		if ok && (raw == "" || raw == "null") && out != "{}" {
			t.Errorf("%q: absent must be {}: %q", raw, out)
		}
	}
	big := `{"a":"` + strings.Repeat("x", maxJSONBytes) + `"}`
	if _, err := jsonObject("attributes", json.RawMessage(big)); err == nil {
		t.Error("oversized object accepted")
	}
}

func TestClassify(t *testing.T) {
	cases := []struct {
		err  error
		code string
	}{
		{&pgconn.PgError{Code: "23505", ConstraintName: "variants_tenant_id_merchant_id_sku_key"}, "sku_taken"},
		{&pgconn.PgError{Code: "23505", ConstraintName: "variants_tenant_id_product_id_option_key_key"}, "duplicate_options"},
		{&pgconn.PgError{Code: "23505", ConstraintName: "products_tenant_id_merchant_id_handle_key"}, "handle_taken"},
		{&pgconn.PgError{Code: "23505", ConstraintName: "products_handle_key"}, "handle_taken"},
		{&pgconn.PgError{Code: "23505", ConstraintName: "categories_tenant_id_merchant_id_path_key"}, "category_path_taken"},
		{&pgconn.PgError{Code: "23514", Message: "published product 1 must have at least one active variant"}, "no_active_variant"},
		{&pgconn.PgError{Code: "23503", Message: "category a still has children"}, "category_has_children"},
		{&pgconn.PgError{Code: "P0001", Message: "category a.b has no parent a"}, "invalid_request"},
		{fmt.Errorf("commit: %w", &pgconn.PgError{Code: "23514", Message: "published product x must have at least one active variant"}), "no_active_variant"},
		{store.ErrKeyReused, "idempotency_key_reused"},
	}
	for _, c := range cases {
		var e *Error
		if !errors.As(Classify(c.err), &e) || e.Code != c.code {
			t.Errorf("%v: want %s, got %v", c.err, c.code, Classify(c.err))
		}
	}
	other := &pgconn.PgError{Code: "40001"}
	if Classify(other) != error(other) {
		t.Error("unknown database errors must pass through unchanged")
	}
}
