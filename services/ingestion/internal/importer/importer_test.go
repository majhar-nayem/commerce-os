package importer

import (
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestOverThreshold(t *testing.T) {
	cases := []struct {
		errs, rows, bps int
		want            bool
	}{
		{0, 0, 0, false},         // an empty file has no error rate
		{0, 100, 0, false},       // no errors never waits
		{1, 100, 0, true},        // a zero threshold waits on the first error
		{1, 100, 100, false},     // exactly 1% at a 1% threshold is allowed
		{2, 100, 100, true},      // above it waits
		{1, 10001, 1, false},     // 0.99 bps
		{100, 100, 10000, false}, // 100% allowed when the profile says so
	}
	for _, c := range cases {
		if got := overThreshold(c.errs, c.rows, c.bps); got != c.want {
			t.Errorf("overThreshold(%d, %d, %d) = %v", c.errs, c.rows, c.bps, got)
		}
	}
}

func TestValidateDefinitionStoresOnlyKnownFields(t *testing.T) {
	raw := []byte(`{"format":1,"source_kind":"orders","delimiter":",","decimal_mark":".",
	  "excess_precision":"reject","timezone":"UTC","datetime_format":"rfc3339","date_format":"iso_date",
	  "currency":{"fixed":"USD"},"columns":{"external_id":"id","ordered_at":"at","amount":"total"},
	  "max_error_rate_bps":0}`)
	def, canonical, err := validateDefinition(raw)
	if err != nil {
		t.Fatal(err)
	}
	var back map[string]any
	if err := json.Unmarshal(canonical, &back); err != nil {
		t.Fatal(err)
	}
	if def.SourceKind != "orders" || back["source_kind"] != "orders" {
		t.Errorf("canonical = %s", canonical)
	}
	if _, _, err := validateDefinition([]byte(`{"format":1,"source_kind":"orders","evil":true}`)); err == nil {
		t.Error("an unknown field was accepted")
	}
	big := make([]byte, maxProfileBytes+1)
	if _, _, err := validateDefinition(big); err == nil {
		t.Error("an oversized definition was accepted")
	}
}

func TestCappedRefusesRatherThanTruncates(t *testing.T) {
	if b, err := io.ReadAll(&capped{r: strings.NewReader("0123456789"), left: 10}); err != nil || len(b) != 10 {
		t.Fatalf("at the limit: %q, %v", b, err)
	}
	if _, err := io.ReadAll(&capped{r: strings.NewReader("0123456789"), left: 9}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("over the limit: %v", err)
	}
}

func TestTenantKeysDiffer(t *testing.T) {
	s := &Service{HashKey: []byte(strings.Repeat("m", 32))}
	a, _ := s.tenantKey("tenant-a")
	b, _ := s.tenantKey("tenant-b")
	if len(a) != 32 || string(a) == string(b) {
		t.Fatal("tenant keys must be distinct 32-byte keys")
	}
}
