package httpapi

import (
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/catalog/internal/catalog"
)

func TestParseSearch(t *testing.T) {
	m := uuid.NewString()
	merchant, q, err := parseSearch(url.Values{"merchant_id": {strings.ToUpper(m)}, "q": {" linen "}, "in_stock": {"true"},
		"price_max_minor": {"5000"}, "sort": {"price_asc"}, "limit": {"10"}, "offset": {"20"}, "category": {"apparel"}})
	if err != nil || merchant != m || q.Text != "linen" || !*q.InStock || *q.PriceMaxMinor != 5000 || q.Limit != 10 ||
		q.Offset != 20 || q.Sort != "price_asc" || q.Category != "apparel" {
		t.Fatalf("%v %+v %v", merchant, q, err)
	}
	if _, q, _ := parseSearch(url.Values{"merchant_id": {m}}); q.Limit != 20 || q.Offset != 0 {
		t.Fatalf("defaults: %+v", q)
	}
	bad := []url.Values{
		{},
		{"merchant_id": {"shop"}},
		{"merchant_id": {m}, "limit": {"51"}},
		{"merchant_id": {m}, "offset": {"1001"}},
		{"merchant_id": {m}, "sort": {"cheapest"}},
		{"merchant_id": {m}, "in_stock": {"maybe"}},
		{"merchant_id": {m}, "price_max_minor": {"-1"}},
		{"merchant_id": {m}, "price_max_minor": {"9.99"}},
		{"merchant_id": {m}, "q": {strings.Repeat("x", 201)}},
	}
	for _, v := range bad {
		var e *catalog.Error
		if _, _, err := parseSearch(v); !errors.As(err, &e) || e.Status != 422 {
			t.Errorf("%v: want 422, got %v", v, err)
		}
	}
}

func TestValidKey(t *testing.T) {
	for k, ok := range map[string]bool{"abc-1234": true, "abc-123": false, "": false, "with space": false, "éééééééé": false,
		strings.Repeat("k", 255): true, strings.Repeat("k", 256): false} {
		if validKey(k) != ok {
			t.Errorf("%q", k)
		}
	}
}

func TestIdentityIsRequired(t *testing.T) {
	token := strings.Repeat("g", 32)
	a := &API{GatewayToken: token, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	h := a.Handler()
	tenant, principal := uuid.NewString(), uuid.NewString()
	cases := []struct {
		name    string
		path    string
		headers map[string]string
	}{
		{"no gateway token", "/v1/products/" + principal, map[string]string{"X-Tenant-Id": tenant}},
		{"wrong gateway token", "/v1/products/" + principal, map[string]string{"X-Gateway-Token": strings.Repeat("x", 32), "X-Tenant-Id": tenant}},
		{"no tenant", "/v1/products/" + principal, map[string]string{"X-Gateway-Token": token}},
		{"no principal", "/v1/products/" + principal, map[string]string{"X-Gateway-Token": token, "X-Tenant-Id": tenant}},
		{"bad principal type", "/v1/products/" + principal, map[string]string{"X-Gateway-Token": token, "X-Tenant-Id": tenant,
			"X-Principal-Id": principal, "X-Principal-Type": "service"}},
		{"storefront without tenant", "/v1/storefront/search?merchant_id=" + principal, map[string]string{"X-Gateway-Token": token}},
	}
	for _, c := range cases {
		r := httptest.NewRequest(http.MethodGet, c.path, nil)
		for k, v := range c.headers {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusUnauthorized || w.Header().Get("Content-Type") != "application/problem+json" {
			t.Errorf("%s: %d %s", c.name, w.Code, w.Body)
		}
	}
}

func TestSearchWithoutAClusterIsUnavailable(t *testing.T) {
	a := &API{Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	r := httptest.NewRequest(http.MethodGet, "/v1/storefront/search?merchant_id="+uuid.NewString(), nil)
	r.Header.Set("X-Tenant-Id", uuid.NewString())
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}
