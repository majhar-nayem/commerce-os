//go:build integration

package integration

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/libs/go/recon"
	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/runner"
)

// storeOrder is one revision of a first-party order with a card tender and a gift card.
func (f fixture) storeOrder(id, intent, tender string, rev int, captured, refunded int64) snapshot.Line {
	r := &parse.Record{Kind: parse.KindOrder, ExternalID: id, Identity: "provider", Currency: "BDT",
		Order: &parse.Order{OrderedAt: at(1, 9), Amount: 12000, MerchantStatus: "placed", Tenders: []parse.Tender{
			{Index: 1, Kind: parse.TenderProvider, ProviderAccountID: f.psp, PaymentIntentID: intent, Amount: 10000,
				Captured: captured, Refunded: refunded},
			{Index: 2, Kind: parse.TenderGiftCard, StoredValueID: uuid.NewString(), Amount: 2000, Captured: 2000}}}}
	l := line(f.shop, 1, "created", r)
	l.RecordID, l.Revision, l.TenderIDs = uuid.NewString(), rev, []string{tender, uuid.NewString()}
	return l
}

func onIntent(id, intent, kind string, amount int64, when time.Time) *parse.Record {
	return &parse.Record{Kind: parse.KindProviderTransaction, ExternalID: id, Identity: "provider", Currency: "BDT",
		Transaction: &parse.ProviderTransaction{OccurredAt: when, Kind: kind, Amount: amount, Net: amount, PaymentReference: &intent}}
}

// The store's orders and the provider's transactions arrive in separate imports and runs; the group of a
// tender follows the order's revisions.
func TestStoreOrdersMatchTheirCapturesAndRefunds(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	intent, tender := uuid.NewString(), uuid.NewString()
	outcome := func() (out string, members int) {
		t.Helper()
		f.drain(t)
		run := f.head(t, sc.ID)
		if err := f.admin.QueryRow(context.Background(), `
			SELECT i.outcome || '/' || d.reason_code, (SELECT count(*) FROM match_group_members m WHERE m.run_id = i.run_id AND m.group_id = i.group_id)
			  FROM reconciliation_items i JOIN decision_traces d ON d.run_id = i.run_id AND d.id = i.trace_id
			 WHERE i.run_id = $1 AND i.record_id = $2 AND i.record_kind = 'order_tender'`, run.ID, tender).Scan(&out, &members); err != nil {
			t.Fatal(err)
		}
		return out, members
	}
	want := func(step, reason string, members int) {
		t.Helper()
		if got, n := outcome(); got != reason || n != members {
			t.Fatalf("%s: %s with %d members, want %s with %d", step, got, n, reason, members)
		}
	}
	f.commitLines(t, f.shop, "orders", f.storeOrder("COS-1", intent, tender, 1, 6000, 0))
	want("placed", "unmatched/capture_not_reported", 0)
	f.commit(t, f.psp, "provider_transactions", onIntent("c1", intent, "capture", 6000, at(1, 10)))
	want("first parcel", "matched/matched_by_payment_intent", 2)
	f.commitLines(t, f.shop, "orders", f.storeOrder("COS-1", intent, tender, 3, 10000, 1500))
	want("shipped and partly refunded", "unmatched/capture_not_reported", 0)
	f.commit(t, f.psp, "provider_transactions", onIntent("c2", intent, "capture", 4000, at(3, 10)),
		onIntent("r1", intent, "refund", -1500, at(4, 10)))
	want("the provider reports both", "matched/matched_by_payment_intent", 4)
	if n := count(t, f.admin, `SELECT count(*) FROM reconciliation_items WHERE tenant_id = $1 AND record_kind = 'order'`, f.tenant); n != 0 {
		t.Errorf("%d items for the order itself: its tenders stand for it", n)
	}
}

// A run belongs to the engine it was requested for. After an upgrade the queue still holds runs of the
// earlier one: they are requested again, not failed, and their inputs are not lost. One requested by a newer
// version waits for a worker of that version.
func TestAQueuedRunSurvivesAnEngineUpgrade(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)))
	f.commit(t, f.psp, "provider_transactions", capture("c1", "o1", "", 100000, -3000, at(1, 11)))
	exec(t, f.admin, `UPDATE reconciliation_runs SET engine_version = '999999' WHERE tenant_id = $1`, f.tenant)
	f.drain(t)
	if n := count(t, f.admin, `SELECT count(*) FROM reconciliation_runs WHERE tenant_id = $1 AND status = 'requested'`, f.tenant); n != 1 {
		t.Fatalf("%d waiting: a worker took a run it cannot compute", n)
	}
	// Its head moved three times already: the upgrade is not a fourth.
	exec(t, f.admin, `UPDATE reconciliation_runs SET engine_version = '1', supersede_count = 3 WHERE tenant_id = $1`, f.tenant)
	f.drain(t)
	run := f.head(t, sc.ID)
	if run.Status != "completed" || run.Counts.Matched != 2 || run.EngineVersion != recon.EngineVersion {
		t.Fatalf("run %+v", run)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM reconciliation_runs WHERE tenant_id = $1 AND status = 'failed'`, f.tenant); n != 0 {
		t.Fatalf("%d failed", n)
	}
	// An import that joins a queued run makes it a run of this engine.
	f.commit(t, f.shop, "orders", order("o2", 100, at(1, 9)))
	exec(t, f.admin, `UPDATE reconciliation_runs SET engine_version = '1' WHERE tenant_id = $1 AND status = 'requested'`, f.tenant)
	f.commit(t, f.shop, "orders", order("o3", 100, at(1, 9)))
	if n := count(t, f.admin, `SELECT count(*) FROM reconciliation_runs WHERE tenant_id = $1 AND status = 'requested' AND engine_version = $2`,
		f.tenant, recon.EngineVersion); n != 1 {
		t.Fatal("the queued run still names the earlier engine")
	}
}

// The decision path of the exceptions service: a person accepts a difference on a tender, by its record id.
func TestAnAcceptedDifferenceOnATender(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	intent, tender := uuid.NewString(), uuid.NewString()
	f.commitLines(t, f.shop, "orders", f.storeOrder("COS-2", intent, tender, 1, 6000, 0))
	c := onIntent("c1", intent, "capture", 5900, at(1, 10))
	f.commit(t, f.psp, "provider_transactions", c)
	f.drain(t)
	var captureID string
	if err := f.admin.QueryRow(context.Background(), `SELECT record_id::text FROM reconciliation_items WHERE tenant_id = $1
		AND record_kind = 'provider_transaction' LIMIT 1`, f.tenant).Scan(&captureID); err != nil {
		t.Fatal(err)
	}
	// Over HTTP, as the exceptions service sends it; the retry of a request it lost the answer to is no second decision.
	resolution := uuid.NewString()
	for i, w := range []struct{ revision, status int }{{1, http.StatusCreated}, {1, http.StatusOK}, {2, http.StatusConflict}, {0, http.StatusUnprocessableEntity}} {
		req := httptest.NewRequest("POST", "/v1/scopes/"+sc.ID+"/directives", strings.NewReader(fmt.Sprintf(`{"kind": "accept_variance",
			"subjects": [%q, %q], "subject_revisions": {%q: %d}, "justification": "the provider rounded the capture", "resolution_id": %q}`,
			captureID, tender, tender, w.revision, resolution)))
		req.Header.Set("X-Tenant-Id", f.tenant)
		req.Header.Set("X-Principal-Type", "user")
		req.Header.Set("X-Principal-Id", f.approver.ID)
		res := httptest.NewRecorder()
		(&httpapi.API{Service: f.svc, Log: slog.Default()}).Handler().ServeHTTP(res, req)
		if res.Code != w.status {
			t.Fatalf("request %d: %d %s, want %d", i, res.Code, res.Body, w.status)
		}
	}
	f.drain(t)
	run := f.head(t, sc.ID)
	if n := count(t, f.admin, `SELECT count(*) FROM match_groups WHERE run_id = $1 AND variance_minor = 100 AND directive_id IS NOT NULL`, run.ID); n != 1 {
		t.Fatal("the difference was not accepted")
	}
	f.commitLines(t, f.shop, "orders", f.storeOrder("COS-2", intent, tender, 2, 6000, 5000))
	f.drain(t)
	if n := count(t, f.admin, `SELECT count(*) FROM match_groups WHERE run_id = $1`, f.head(t, sc.ID).ID); n != 0 {
		t.Fatal("the decision was applied to an order that changed since")
	}
}

// A scope with the store's own orders must say so in its rules, or a payout could explain a capture away
// before its order arrives.
func TestAStoreScopeNeedsATendersSection(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	exec(t, f.admin, `UPDATE replica_provider_accounts SET provider = 'commerceos' WHERE id = $1`, f.shop)
	ctx := context.Background()
	var invalid *runner.InvalidError
	if _, err := f.svc.DraftRuleSet(ctx, f.author, sc.ID, "v2", []byte(rules)); !errors.As(err, &invalid) {
		t.Fatalf("draft without the section: %v", err)
	}
	with := strings.Replace(rules, `{"format": 1,`, `{"format": 1, "tenders": {"hold_days": 30},`, 1)
	if with == rules {
		t.Fatal("the test rules changed shape")
	}
	v, err := f.svc.DraftRuleSet(ctx, f.author, sc.ID, "v2", []byte(with))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ActivateRuleSet(ctx, f.author, v.ID); err != nil {
		t.Fatal(err)
	}
}
