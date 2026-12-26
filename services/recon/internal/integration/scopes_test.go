//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/recon/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/runner"
)

func TestAMerchantsScopesAreListedForWhoeverMayReadThem(t *testing.T) {
	f := setup(t)
	api := (&httpapi.API{Service: f.svc, GatewayToken: gatewayToken, Log: slog.Default()}).Handler()
	list := func(p runner.Principal, merchant string) (int, []string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/v1/scopes?merchant_id="+merchant, nil)
		req.Header.Set("X-Gateway-Token", gatewayToken)
		req.Header.Set("X-Tenant-Id", p.TenantID)
		req.Header.Set("X-Principal-Type", p.Type)
		req.Header.Set("X-Principal-Id", p.ID)
		res := httptest.NewRecorder()
		api.ServeHTTP(res, req)
		var body struct {
			Scopes *[]struct {
				Name string `json:"name"`
			} `json:"scopes"`
		}
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
			t.Fatalf("%v in %q", err, res.Body)
		}
		if res.Code != http.StatusOK {
			return res.Code, nil
		}
		if body.Scopes == nil {
			t.Fatalf("scopes is not a list: %s", res.Body)
		}
		names := []string{}
		for _, s := range *body.Scopes {
			names = append(names, s.Name)
		}
		return res.Code, names
	}

	if code, names := list(f.viewer, f.merchant); code != http.StatusOK || len(names) != 0 {
		t.Fatalf("before any scope: %d %v", code, names)
	}
	for _, name := range []string{"wholesale", "retail"} {
		if _, err := f.svc.CreateScope(context.Background(), f.owner, f.merchant, name, []string{f.shop, f.psp}); err != nil {
			t.Fatal(err)
		}
	}
	if code, names := list(f.viewer, f.merchant); code != http.StatusOK || len(names) != 2 || names[0] != "retail" || names[1] != "wholesale" {
		t.Fatalf("a viewer reads %d %v, want both by name", code, names)
	}
	// Somebody without a role learns no more than for a merchant that does not exist.
	for who, c := range map[string]struct {
		p        runner.Principal
		merchant string
		want     int
	}{
		"no role":          {f.stranger, f.merchant, http.StatusNotFound},
		"unknown merchant": {f.viewer, uuid.NewString(), http.StatusNotFound},
		"another tenant":   {runner.Principal{TenantID: uuid.NewString(), Type: "user", ID: f.viewer.ID}, f.merchant, http.StatusNotFound},
		"no merchant":      {f.viewer, "", http.StatusUnprocessableEntity},
	} {
		if code, _ := list(c.p, c.merchant); code != c.want {
			t.Errorf("%s: %d, want %d", who, code, c.want)
		}
	}
}
