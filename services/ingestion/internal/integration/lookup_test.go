//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/importer"
)

const gatewayToken = "0123456789abcdef0123456789abcdef"

// get asks the API as a person and decodes the answer.
func (f fixture) get(t *testing.T, p importer.Principal, path string) (int, map[string]any) {
	t.Helper()
	api := &httpapi.API{Service: f.svc, GatewayToken: gatewayToken, Log: slog.Default(),
		Ready: func(context.Context) error { return nil }}
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("X-Gateway-Token", gatewayToken)
	req.Header.Set("X-Tenant-Id", p.TenantID)
	req.Header.Set("X-Principal-Type", p.Type)
	req.Header.Set("X-Principal-Id", p.ID)
	res := httptest.NewRecorder()
	api.Handler().ServeHTTP(res, req)
	var body map[string]any
	if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
		t.Fatalf("%s: %v in %q", path, err, res.Body)
	}
	return res.Code, body
}

func (f fixture) recordID(t *testing.T, externalID string) string {
	t.Helper()
	var id string
	if err := f.admin.QueryRow(context.Background(), `SELECT current_record_id::text FROM record_keys WHERE tenant_id = $1 AND external_id = $2`,
		f.tenant, externalID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestARecordIsReadByIDWithItsRevisions(t *testing.T) {
	f := setup(t)
	f.upload(t, f.writer, txnHeader+row("ch_1", "2026-12-01T10:00:00Z", "capture", "1000.00", "-30.00"))
	first := f.recordID(t, "ch_1")
	f.upload(t, f.writer, txnHeader+row("ch_1", "2026-12-01T10:00:00Z", "capture", "1000.00", "-25.00"))
	second := f.recordID(t, "ch_1")
	if first == second {
		t.Fatal("the correction made no revision")
	}

	for _, c := range []struct {
		path, id, fee string
		revision      float64
	}{
		{first, first, "-3000", 1}, // replaced, and still what an earlier run decided on
		{second, second, "-2500", 2},
		{second + "?revision=1", first, "-3000", 1},
		{first + "?revision=2", second, "-2500", 2},
		{strings.ToUpper(first), first, "-3000", 1},
	} {
		code, body := f.get(t, f.reader, "/v1/records/"+c.path)
		if code != http.StatusOK {
			t.Fatalf("%s: %d %v", c.path, code, body)
		}
		rec := body["record"].(map[string]any)
		txn := rec["provider_transaction"].(map[string]any)
		if rec["id"] != c.id || rec["kind"] != "provider_transaction" || rec["external_id"] != "ch_1" || rec["account_id"] != f.account ||
			rec["merchant_id"] != f.merchant || rec["currency"] != "BDT" || rec["revision"] != c.revision ||
			txn["kind"] != "capture" || txn["amount_minor"] != "100000" || txn["fee_minor"] != c.fee || txn["payout_external_id"] != "po_1" {
			t.Errorf("%s: %v", c.path, rec)
		}
		revs := body["revisions"].([]any)
		if body["current_revision"] != 2.0 || len(revs) != 2 || revs[0].(map[string]any)["record_id"] != second || revs[1].(map[string]any)["record_id"] != first {
			t.Errorf("%s: revisions %v", c.path, body)
		}
		if _, ok := body["tender_id"]; ok {
			t.Errorf("%s: not a tender", c.path)
		}
	}

	// Someone without a role on the merchant, another tenant, and an ID of nothing get the same answer.
	other := setup(t)
	elsewhere := importer.Principal{TenantID: f.tenant, Type: "user", ID: uuid.NewString()}
	exec(t, f.admin, `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id,
		source_version, source_event_id) VALUES ($1, uuidv7(), 'user', $2, 'admin', $3, 1, uuidv7())`, f.tenant, elsewhere.ID, uuid.NewString())
	_, nothing := f.get(t, f.reader, "/v1/records/"+uuid.NewString())
	for name, c := range map[string]struct {
		p    importer.Principal
		path string
	}{
		"no role":               {f.stranger, first},
		"admin elsewhere":       {elsewhere, second},
		"another tenant":        {other.reader, second},
		"not an ID":             {f.reader, "ch_1"},
		"no such revision":      {f.reader, first + "?revision=3"},
		"no role, no revision":  {f.stranger, first + "?revision=3"},
		"the import, no record": {f.reader, f.importID(t)},
	} {
		if code, body := f.get(t, c.p, "/v1/records/"+c.path); code != http.StatusNotFound || body["detail"] != nothing["detail"] {
			t.Errorf("%s: %d %v", name, code, body)
		}
	}
	for _, bad := range []string{"0", "-1", "x", "", "99999999999"} {
		if code, _ := f.get(t, f.reader, "/v1/records/"+first+"?revision="+bad); code != http.StatusBadRequest {
			t.Errorf("revision %q: %d", bad, code)
		}
	}
}

func (f fixture) importID(t *testing.T) string {
	t.Helper()
	var id string
	if err := f.admin.QueryRow(context.Background(), `SELECT id::text FROM imports WHERE tenant_id = $1 LIMIT 1`, f.tenant).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// Reconciliation knows a tender by one ID through all revisions of its order.
func TestATenderIsReadAsItsOrder(t *testing.T) {
	s := openShop(t)
	s.name(t)
	order := uuid.NewString()
	s.see(t, order, "COS-7", 1, 0, 0)
	_, lines := s.one(t)
	tender := lines[0].TenderIDs[0]
	s.see(t, order, "COS-7", 3, 7000, 500)
	s.one(t)

	for path, want := range map[string]struct {
		revision           float64
		captured, refunded string
	}{tender: {3, "7000", "500"}, tender + "?revision=1": {1, "0", "0"}, tender + "?revision=3": {3, "7000", "500"}} {
		code, body := s.get(t, s.reader, "/v1/records/"+path)
		if code != http.StatusOK || body["tender_id"] != tender || body["current_revision"] != 3.0 {
			t.Fatalf("%s: %d %v", path, code, body)
		}
		rec := body["record"].(map[string]any)
		tenders := rec["order"].(map[string]any)["tenders"].([]any)
		first := tenders[0].(map[string]any)
		if rec["kind"] != "order" || rec["external_id"] != "COS-7" || rec["revision"] != want.revision || len(tenders) != 2 || first["id"] != tender ||
			first["payment_intent_id"] != s.intent || first["amount_minor"] != "7000" || first["captured_minor"] != want.captured ||
			first["refunded_minor"] != want.refunded {
			t.Errorf("%s: %v", path, rec)
		}
	}
	if code, _ := s.get(t, s.stranger, "/v1/records/"+tender); code != http.StatusNotFound {
		t.Errorf("a stranger got %d", code)
	}
}

// Every kind is read from its own table, and what is left out stays out.
func TestPayoutsAndBankLinesAreRead(t *testing.T) {
	f := setup(t)
	payoutID, lineID := uuid.NewString(), uuid.NewString()
	hash := make([]byte, 32)
	exec(t, f.admin, `SELECT ensure_record_partitions('bank_statement_lines', ARRAY['2026-12-01'::date])`)
	exec(t, f.admin, `INSERT INTO payouts (tenant_id, id, merchant_id, provider_account_id, external_id, revision, amount_minor, currency,
		status, initiated_at, arrival_date, destination_account_ref, reported_member_count, content_hash, import_id)
		VALUES ($1, $2, $3, $4, 'po_9', 1, -9007199254740993, 'BDT', 'paid', '2026-12-02T00:00:00Z', '2026-12-04', 'SECRET-ACCOUNT', 4, $5, $6)`,
		f.tenant, payoutID, f.merchant, f.account, hash, uuid.NewString())
	exec(t, f.admin, `INSERT INTO bank_statement_lines (tenant_id, id, booked_date, merchant_id, bank_account_id, external_id, identity, revision,
		amount_minor, currency, value_date, description, counterparty_name, bank_reference, content_hash, import_id)
		VALUES ($1, $2, '2026-12-04', $3, $4, 'syn_1', 'synthetic', 1, 97000, 'BDT', NULL, 'settlement', 'A PSP', 'ref 1', $5, $6)`,
		f.tenant, lineID, f.merchant, f.account, hash, uuid.NewString())

	fxID := uuid.NewString()
	exec(t, f.admin, `SELECT ensure_record_partitions('provider_transactions', ARRAY['2026-12-01'::date])`)
	exec(t, f.admin, `INSERT INTO provider_transactions (tenant_id, id, occurred_at, merchant_id, provider_account_id, external_id, revision,
		kind, amount_minor, net_minor, currency, source_amount_minor, source_currency, fx_rate, fx_rate_base, fx_rate_quote, content_hash, import_id)
		VALUES ($1, $2, '2026-12-02T00:00:00Z', $3, $4, 'ch_fx', 1, 'capture', 12050, 12050, 'BDT', 100, 'USD', 120.5, 'USD', 'BDT', $5, $6)`,
		f.tenant, fxID, f.merchant, f.account, hash, uuid.NewString())

	code, body := f.get(t, f.reader, "/v1/records/"+fxID)
	x, _ := body["record"].(map[string]any)["provider_transaction"].(map[string]any)
	if code != http.StatusOK || x["source_amount_minor"] != "100" || x["source_currency"] != "USD" || x["fx_rate_base"] != "USD" || x["fx_rate_quote"] != "BDT" ||
		!strings.HasPrefix(x["fx_rate"].(string), "120.5") {
		t.Errorf("converted: %d %v", code, body)
	}

	code, body = f.get(t, f.reader, "/v1/records/"+payoutID)
	rec, _ := body["record"].(map[string]any)
	p, _ := rec["payout"].(map[string]any)
	if code != http.StatusOK || p["amount_minor"] != "-9007199254740993" || p["status"] != "paid" || p["arrival_date"] != "2026-12-04" || p["reported_member_count"] != 4.0 {
		t.Errorf("payout: %d %v", code, body)
	}
	if raw, _ := json.Marshal(body); strings.Contains(string(raw), "SECRET-ACCOUNT") {
		t.Error("the destination account was shown")
	}
	code, body = f.get(t, f.reader, "/v1/records/"+lineID)
	rec, _ = body["record"].(map[string]any)
	b, _ := rec["bank_statement_line"].(map[string]any)
	if code != http.StatusOK || rec["identity"] != "synthetic" || b["amount_minor"] != "97000" || b["booked_date"] != "2026-12-04" ||
		b["value_date"] != nil || b["counterparty_name"] != "A PSP" {
		t.Errorf("bank line: %d %v", code, body)
	}
	if _, err := f.svc.Record(context.Background(), f.stranger, lineID, 0); !errors.Is(err, importer.ErrNotFound) {
		t.Errorf("a stranger: %v", err)
	}
}
