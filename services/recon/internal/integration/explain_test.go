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

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/runner"
)

const gatewayToken = "0123456789abcdef0123456789abcdef"

// explain asks the API why a run decided as it did on a record.
func (f fixture) explain(t *testing.T, p runner.Principal, runID, recordID string) (int, map[string]any) {
	t.Helper()
	api := &httpapi.API{Service: f.svc, GatewayToken: gatewayToken, Log: slog.Default(),
		Ready: func(context.Context) error { return nil }}
	req := httptest.NewRequest(http.MethodGet, "/v1/runs/"+runID+"/items/"+recordID, nil)
	req.Header.Set("X-Gateway-Token", gatewayToken)
	req.Header.Set("X-Tenant-Id", p.TenantID)
	req.Header.Set("X-Principal-Type", p.Type)
	req.Header.Set("X-Principal-Id", p.ID)
	res := httptest.NewRecorder()
	api.Handler().ServeHTTP(res, req)
	var body map[string]any
	if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
		t.Fatalf("%v in %q", err, res.Body)
	}
	return res.Code, body
}

// idOf is the record id that commit gives a record.
func idOf(account, externalID string) string {
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte(account+externalID)).String()
}

func TestARunExplainsWhatItDecided(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)), order("o2", 50000, at(1, 10)), order("o3", 700, at(1, 10)))
	f.commit(t, f.psp, "provider_transactions", capture("c1", "o1", "po1", 99950, 0, at(1, 11)),
		capture("c2", "o2", "po1", 45000, 0, at(1, 12))) // 50.00 short: past the tolerance of 1.00
	f.drain(t)
	run := f.head(t, sc.ID)

	// Matched, with a difference inside the tolerance.
	code, body := f.explain(t, f.viewer, run.ID, idOf(f.psp, "c1"))
	item, _ := body["item"].(map[string]any)
	group, _ := body["group"].(map[string]any)
	trace, _ := body["trace"].(map[string]any)
	detail, _ := trace["detail"].(map[string]any)
	compared, _ := body["compared"].([]any)
	if code != http.StatusOK || body["rule_set_version_id"] != run.RuleSetVersionID || item["outcome"] != "matched_with_variance" ||
		group["id"] != item["group_id"] || group["member_count"] != 2.0 || group["rule_key"] != "capture_to_order" ||
		trace["id"] != item["trace_id"] || trace["subject_record_id"] != idOf(f.psp, "c1") || trace["rule_key"] != "capture_to_order" ||
		trace["reason"] != "matched_by_rule" || detail["tolerance_minor"] != 100.0 || body["counterpart_count"] != 1.0 || len(compared) != 1 ||
		compared[0].(map[string]any)["record_id"] != idOf(f.shop, "o1") || compared[0].(map[string]any)["amount_minor"] != 100000.0 {
		t.Errorf("matched: %d %v", code, body)
	}

	// Not matched: the nearest candidate and the check it failed.
	code, body = f.explain(t, f.viewer, run.ID, idOf(f.shop, "o2"))
	trace, _ = body["trace"].(map[string]any)
	detail, _ = trace["detail"].(map[string]any)
	cands, _ := detail["candidates"].([]any)
	compared, _ = body["compared"].([]any)
	if code != http.StatusOK || body["group"] != nil || len(cands) != 1 || len(compared) != 1 || trace["reason"] != "candidates_rejected" {
		t.Fatalf("not matched: %d %v", code, body)
	}
	if c := cands[0].(map[string]any); c["record_id"] != idOf(f.psp, "c2") || c["failed"] != "amount_tolerance" || c["amount_gap_minor"] != 5000.0 || c["variance_minor"] != nil || c["rule_key"] != "capture_to_order" {
		t.Errorf("candidate %v", c)
	}
	if c := compared[0].(map[string]any); c["record_id"] != idOf(f.psp, "c2") || c["amount_minor"] != 45000.0 || c["outcome"] != "unmatched" {
		t.Errorf("compared with %v", c)
	}

	// Nothing to compare with is a list, not null.
	if code, body = f.explain(t, f.viewer, run.ID, idOf(f.shop, "o3")); code != http.StatusOK || body["trace"] == nil {
		t.Errorf("alone: %d %v", code, body)
	} else if l, ok := body["compared"].([]any); !ok || len(l) != 0 {
		t.Errorf("alone: compared %v", body["compared"])
	}

	other := setup(t)
	for name, c := range map[string]struct {
		p           runner.Principal
		run, record string
	}{
		"no role":        {f.stranger, run.ID, idOf(f.shop, "o2")},
		"another tenant": {other.viewer, run.ID, idOf(f.shop, "o2")},
		"no such record": {f.viewer, run.ID, uuid.NewString()},
		"not an ID":      {f.viewer, run.ID, "o2"},
		"no such run":    {f.viewer, uuid.NewString(), idOf(f.shop, "o2")},
	} {
		if code, body := f.explain(t, c.p, c.run, c.record); code != http.StatusNotFound {
			t.Errorf("%s: %d %v", name, code, body)
		}
	}

	// A run without results says so, and one whose trace is gone fails instead of saying there is no such record.
	exec(t, f.admin, `UPDATE decision_traces SET id = $3 WHERE run_id = $1 AND subject_record_id = $2`, run.ID, idOf(f.shop, "o3"), uuid.NewString())
	if code, _ := f.explain(t, f.viewer, run.ID, idOf(f.shop, "o3")); code != http.StatusInternalServerError {
		t.Errorf("a lost trace: %d", code)
	}
	queued, _, err := f.svc.RequestRun(context.Background(), f.reconciler, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if code, _ := f.explain(t, f.viewer, queued, idOf(f.shop, "o2")); code != http.StatusConflict {
		t.Errorf("a queued run: %d", code)
	}
}

// A tender's explanation carries the sums. The tender rule compares no pair of amounts, so it states no gap.
func TestATendersSumsAreExplained(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	intent, tender := uuid.NewString(), uuid.NewString()
	f.commitLines(t, f.shop, "orders", f.storeOrder("COS-1", intent, tender, 1, 6000, 0))
	f.commit(t, f.psp, "provider_transactions", onIntent("c1", intent, "capture", 5000, at(1, 10)))
	f.drain(t)
	code, body := f.explain(t, f.viewer, f.head(t, sc.ID).ID, tender)
	trace, _ := body["trace"].(map[string]any)
	detail, _ := trace["detail"].(map[string]any)
	sums, _ := detail["tender"].(map[string]any)
	if code != http.StatusOK || sums["captured_minor"] != 6000.0 || sums["captures_seen_minor"] != 5000.0 {
		t.Errorf("%d %v", code, body)
	}
	cands, _ := detail["candidates"].([]any)
	if len(cands) != 1 {
		t.Fatalf("candidates %v", detail)
	}
	if gap, ok := cands[0].(map[string]any)["amount_gap_minor"]; ok {
		t.Errorf("a gap of %v that nothing computed", gap)
	}
}

// A person's decision is named on the group, an excluded record has no trace, and a pair they forbade has no gap.
func TestDecisionsOfPeopleAreExplained(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)), order("o2", 50000, at(1, 9)), order("o3", 700, at(1, 9)))
	f.commit(t, f.psp, "provider_transactions", capture("c1", "none", "po1", 90000, 0, at(1, 11)), capture("c2", "o2", "po1", 50000, 0, at(1, 11)))
	direct := func(kind string, subjects ...string) string {
		t.Helper()
		d, _, err := f.svc.RecordDirective(context.Background(), f.approver, sc.ID, runner.DirectiveRequest{Kind: kind, Subjects: subjects,
			Justification: "agreed with the provider"})
		if err != nil {
			t.Fatal(err)
		}
		return d.ID
	}
	direct("force_unmatch", idOf(f.shop, "o2"), idOf(f.psp, "c2")) // before they match
	f.drain(t)
	forced := direct("force_match", idOf(f.shop, "o1"), idOf(f.psp, "c1"))
	direct("exclude_record", idOf(f.shop, "o3"))
	f.drain(t)
	run := f.head(t, sc.ID).ID

	_, body := f.explain(t, f.viewer, run, idOf(f.shop, "o1"))
	if group, _ := body["group"].(map[string]any); group["directive_id"] != forced || group["rule_key"] != nil {
		t.Errorf("forced: %v", body)
	}
	code, body := f.explain(t, f.viewer, run, "urn:uuid:"+idOf(f.shop, "o3"))
	item, _ := body["item"].(map[string]any)
	if _, traced := body["trace"]; code != http.StatusOK || item["outcome"] != "excluded" || traced {
		t.Errorf("excluded: %d %v", code, body)
	}
	_, body = f.explain(t, f.viewer, run, idOf(f.shop, "o2"))
	cands := body["trace"].(map[string]any)["detail"].(map[string]any)["candidates"].([]any)
	if c := cands[0].(map[string]any); c["failed"] != "forbidden_by_directive" || c["amount_gap_minor"] != nil {
		t.Errorf("forbidden: %v", c)
	}
}

// A payout can settle thousands of records; the explanation says how many and names a bounded number.
func TestALongListOfCounterpartsIsCut(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	intent, tender := uuid.NewString(), uuid.NewString()
	var recs []*parse.Record
	for range 130 {
		recs = append(recs, onIntent(uuid.NewString(), intent, "capture", 10, at(1, 10)))
	}
	f.commitLines(t, f.shop, "orders", f.storeOrder("COS-1", intent, tender, 1, 1300, 0))
	f.commit(t, f.psp, "provider_transactions", recs...)
	f.drain(t)
	run := f.head(t, sc.ID).ID
	code, body := f.explain(t, f.viewer, run, tender)
	if code != http.StatusOK || body["counterpart_count"] != 130.0 {
		t.Fatalf("%d %v", code, body)
	}
	named := body["trace"].(map[string]any)["detail"].(map[string]any)["counterparts"].([]any)
	if compared := body["compared"].([]any); len(named) != 100 || len(compared) != 100 {
		t.Errorf("%d named, %d compared", len(named), len(compared))
	}
	// From a capture's side the tender comes first, before its many siblings.
	if _, body = f.explain(t, f.viewer, run, idOf(f.psp, recs[0].ExternalID)); body["compared"].([]any)[0].(map[string]any)["record_id"] != tender {
		t.Errorf("first compared %v", body["compared"].([]any)[0])
	}
}
