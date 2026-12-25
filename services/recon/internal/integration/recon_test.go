//go:build integration

// Package integration runs the recon use cases against a real PostgreSQL with the service's
// migrations applied, as the runtime roles under forced row-level security. Run it with
// scripts/integration.sh, which starts the database and sets:
//
//	RECON_TEST_APP_URL    a login in app_rw
//	RECON_TEST_MAINT_URL  a login in svc_maintenance (run queue)
//	RECON_TEST_ADMIN_URL  the superuser, used only to seed replicas and to inspect
package integration

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	reconv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/recon/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/libs/go/recon"
	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/events"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/runner"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/store"
)

const rules = `{"format": 1,
 "rules": [{"key": "capture_to_order", "priority": 10, "kind": "one_to_one",
   "left": {"record": "provider_transaction", "txn_kinds": ["capture"]}, "right": {"record": "order"},
   "block": {"left": "order_reference", "right": "external_id"},
   "amount": {"left": "amount", "right": "amount", "abs_minor": 100, "bps": 0},
   "date_window_days": 3, "confidence": "auto"}],
 "payouts": {"enabled": true, "bank_window_days": 5}}`

// commitSeq imitates ingestion's global commit order; unique across the tests of one database.
var commitSeq atomic.Int64

func init() { commitSeq.Store(time.Now().UnixMicro()) }

func pool(t *testing.T, env, role string) *pgxpool.Pool {
	t.Helper()
	url := os.Getenv(env)
	if url == "" {
		t.Skip(env + " is not set; run scripts/integration.sh")
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = 8
	if role != "" {
		cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
			_, err := c.Exec(ctx, "SET ROLE "+role)
			return err
		}
	}
	p, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}

type fixture struct {
	svc                     *runner.Service
	objects                 *objectstore.FS
	admin                   *pgxpool.Pool
	tenant, merchant        string
	shop, psp, bank         string // accounts
	owner, author, approver runner.Principal
	reconciler, viewer, bot runner.Principal
	stranger                runner.Principal
}

func setup(t *testing.T) fixture {
	t.Helper()
	admin := pool(t, "RECON_TEST_ADMIN_URL", "")
	app := pool(t, "RECON_TEST_APP_URL", "app_rw")
	maint := pool(t, "RECON_TEST_MAINT_URL", "svc_maintenance")
	objects, err := objectstore.NewFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f := fixture{admin: admin, objects: objects, tenant: uuid.NewString(), merchant: uuid.NewString(),
		shop: uuid.NewString(), psp: uuid.NewString(), bank: uuid.NewString()}
	f.svc = &runner.Service{Store: store.New(app, maint), Objects: objects, Log: slog.Default(), Owner: "test/0",
		Lease: 30 * time.Second}
	user := func() runner.Principal {
		return runner.Principal{TenantID: f.tenant, Type: "user", ID: uuid.NewString()}
	}
	f.owner, f.author, f.approver, f.reconciler, f.viewer, f.stranger = user(), user(), user(), user(), user(), user()
	f.bot = runner.Principal{TenantID: f.tenant, Type: "api_key", ID: uuid.NewString()}
	exec(t, admin, `INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor,
		review_variance_threshold_minor, status, source_version, source_event_id)
		VALUES ($1, $2, 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, uuidv7())`, f.tenant, f.merchant)
	exec(t, admin, `INSERT INTO replica_tenant_settings (tenant_id, tolerance_ceiling_abs_minor, tolerance_ceiling_bps,
		status, source_version, source_event_id) VALUES ($1, 10000, 100, 'active', 1, uuidv7())`, f.tenant)
	for id, kind := range map[string]string{f.shop: "order_source", f.psp: "psp", f.bank: "bank"} {
		exec(t, admin, `INSERT INTO replica_provider_accounts (tenant_id, id, merchant_id, provider, account_kind, currency,
			status, source_version, source_event_id) VALUES ($1, $2, $3, 'generic', $4, 'BDT', 'active', 1, uuidv7())`,
			f.tenant, id, f.merchant, kind)
	}
	for _, b := range []struct {
		p    runner.Principal
		role string
	}{{f.owner, "admin"}, {f.author, "rule_author"}, {f.approver, "approver"}, {f.reconciler, "reconciler"},
		{f.viewer, "viewer"}, {f.bot, "approver"}} {
		exec(t, admin, `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id,
			source_version, source_event_id) VALUES ($1, uuidv7(), $2, $3, $4, $5, 1, uuidv7())`,
			f.tenant, b.p.Type, b.p.ID, b.role, f.merchant)
	}
	return f
}

func exec(t *testing.T, p *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := p.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", strings.Fields(sql)[0], err)
	}
}

func count(t *testing.T, p *pgxpool.Pool, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := p.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	return n
}

func ptr[T any](v T) *T { return &v }

func at(d, h int) time.Time { return time.Date(2026, 12, d, h, 0, 0, 0, time.UTC) }

func order(id string, amount int64, when time.Time) *parse.Record {
	return &parse.Record{Kind: parse.KindOrder, ExternalID: id, Identity: "provider", Currency: "BDT",
		Order: &parse.Order{OrderedAt: when, Amount: amount, MerchantStatus: "paid"}}
}

func capture(id, orderRef, payout string, gross, fee int64, when time.Time) *parse.Record {
	return &parse.Record{Kind: parse.KindProviderTransaction, ExternalID: id, Identity: "provider", Currency: "BDT",
		Transaction: &parse.ProviderTransaction{OccurredAt: when, Kind: "capture", Amount: gross, Fee: fee, Net: gross + fee,
			OrderReference: ptr(orderRef), PayoutExternalID: ptr(payout)}}
}

func payout(id string, amount int64, when time.Time) *parse.Record {
	return &parse.Record{Kind: parse.KindPayout, ExternalID: id, Identity: "provider", Currency: "BDT",
		Payout: &parse.Payout{InitiatedAt: when, Amount: amount, Status: "paid"}}
}

func bankLine(id string, amount int64, when time.Time) *parse.Record {
	return &parse.Record{Kind: parse.KindBankStatementLine, ExternalID: id, Identity: "provider", Currency: "BDT",
		BankLine: &parse.BankLine{BookedDate: parse.Date{Time: when}, Amount: amount, Description: "settlement"}}
}

// commit stores a snapshot the way ingestion does and feeds the ImportCommitted fact to recon.
// It returns the snapshot's object key.
func (f fixture) commit(t *testing.T, account, kind string, recs ...*parse.Record) string {
	t.Helper()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for i, r := range recs {
		r.Rehash()
		if err := enc.Encode(snapshot.Line{V: snapshot.Version, Row: i + 1, AccountID: account,
			RecordID: uuid.NewSHA1(uuid.NameSpaceOID, []byte(account+r.ExternalID)).String(), Revision: 1,
			Outcome: "created", ContentHash: hex.EncodeToString(r.ContentHash[:]), Record: r}); err != nil {
			t.Fatal(err)
		}
	}
	obj, err := f.objects.PutHashed(context.Background(), "snapshots/"+f.tenant, &buf, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.svc.RecordImport(context.Background(), uuid.NewString(), f.tenant, store.Input{ImportID: uuid.NewString(),
		MerchantID: f.merchant, AccountID: account, SourceKind: kind, CommitSeq: commitSeq.Add(1),
		SnapshotHash: obj.SHA256, SnapshotURI: obj.Key, CommittedAt: time.Now()}); err != nil {
		t.Fatalf("record import: %v", err)
	}
	return obj.Key
}

// scope creates a scope over the three accounts with the rules active.
func (f fixture) scope(t *testing.T) store.Scope {
	t.Helper()
	ctx := context.Background()
	sc, err := f.svc.CreateScope(ctx, f.owner, f.merchant, "main", []string{f.shop, f.psp, f.bank})
	if err != nil {
		t.Fatalf("create scope: %v", err)
	}
	v, err := f.svc.DraftRuleSet(ctx, f.author, sc.ID, "starter", []byte(rules))
	if err != nil {
		t.Fatalf("draft: %v", err)
	}
	if _, err := f.svc.ActivateRuleSet(ctx, f.author, v.ID); err != nil {
		t.Fatalf("activate: %v", err)
	}
	return sc
}

// drain executes every due run of this tenant. Other tests' runs may be claimed too; the queue is
// global, which is what the service does.
func (f fixture) drain(t *testing.T) {
	t.Helper()
	exec(t, f.admin, `UPDATE reconciliation_runs SET not_before = now() WHERE tenant_id = $1 AND status = 'requested'`, f.tenant)
	for range 20 {
		did, err := f.svc.WorkOnce(context.Background())
		if err != nil {
			t.Fatalf("work: %v", err)
		}
		if !did {
			return
		}
		exec(t, f.admin, `UPDATE reconciliation_runs SET not_before = now() WHERE tenant_id = $1 AND status = 'requested'`, f.tenant)
	}
	t.Fatal("runs did not drain")
}

func (f fixture) head(t *testing.T, scopeID string) store.Run {
	t.Helper()
	sc, err := f.svc.GetScope(context.Background(), f.viewer, scopeID)
	if err != nil || sc.HeadRunID == nil {
		t.Fatalf("scope head: %v %+v", err, sc)
	}
	r, err := f.svc.GetRun(context.Background(), f.viewer, *sc.HeadRunID)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestRunLifecycleCarriesOpenItemsForward(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	sc := f.scope(t)
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)), order("o2", 50000, at(1, 10)))
	f.commit(t, f.psp, "provider_transactions", capture("c1", "o1", "po1", 100000, -3000, at(1, 11)))
	f.drain(t)

	first := f.head(t, sc.ID)
	if first.Status != "completed" || first.Counts.Matched != 2 || first.Counts.Unmatched != 1 {
		t.Fatalf("first run: status %s counts %+v", first.Status, first.Counts)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`,
		f.tenant, "commerceos.recon.run.completed.v1"); n < 1 {
		t.Fatalf("RunCompleted events: %d", n)
	}
	items, err := f.svc.ListItems(ctx, f.viewer, first.ID, store.ItemFilter{Outcome: "unmatched", Limit: 10})
	if err != nil || len(items) != 1 || items[0].Kind != "order" {
		t.Fatalf("unmatched items: %v %+v", err, items)
	}

	// The payout and its deposit arrive later: the settled capture is carried forward and the
	// payout balances in the next run, which starts from the first run's open items.
	f.commit(t, f.psp, "payouts", payout("po1", -97000, at(2, 9)))
	f.commit(t, f.bank, "bank_statement", bankLine("b1", 97000, at(3, 0)))
	f.drain(t)
	second := f.head(t, sc.ID)
	if second.ID == first.ID || second.BaseRunID == nil || *second.BaseRunID != first.ID {
		t.Fatalf("second run must chain on the first: %+v", second)
	}
	ds, err := f.svc.ListDecompositions(ctx, f.viewer, second.ID)
	if err != nil || len(ds) != 1 || ds[0].Status != "balanced" || ds[0].Residual != 0 {
		t.Fatalf("decomposition: %v %+v", err, ds)
	}
}

// INV-R-7: the service's result hash is the engine's, computed straight from the same inputs.
func TestServiceResultMatchesTheEngine(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	orders := []*parse.Record{order("o1", 100000, at(1, 9)), order("o2", 2500, at(1, 10))}
	caps := []*parse.Record{capture("c1", "o1", "po1", 100050, -3000, at(1, 12)), capture("c2", "o9", "po1", 700, 0, at(1, 13))}
	f.commit(t, f.shop, "orders", orders...)
	f.commit(t, f.psp, "provider_transactions", caps...)
	paid := payout("po1", -97750, at(2, 9))
	f.commit(t, f.psp, "payouts", paid)
	f.drain(t)
	run := f.head(t, sc.ID)

	var records []recon.Record
	for _, r := range orders {
		records = append(records, recon.FromParsed(uuid.NewSHA1(uuid.NameSpaceOID, []byte(f.shop+r.ExternalID)).String(), f.shop, r))
	}
	for _, r := range caps {
		records = append(records, recon.FromParsed(uuid.NewSHA1(uuid.NameSpaceOID, []byte(f.psp+r.ExternalID)).String(), f.psp, r))
	}
	records = append(records, recon.FromParsed(uuid.NewSHA1(uuid.NameSpaceOID, []byte(f.psp+paid.ExternalID)).String(), f.psp, paid))
	rs, _, _, err := recon.ParseRuleSet([]byte(rules), recon.Ceiling{AbsMinor: 10000, Bps: 100})
	if err != nil {
		t.Fatal(err)
	}
	var base []recon.OpenItem
	if len(run.BaseOpenItemsHash) == 32 {
		rc, err := f.objects.Open(context.Background(), "recon/"+f.tenant+"/open-items/"+hex.EncodeToString(run.BaseOpenItemsHash))
		if err != nil {
			t.Fatal(err)
		}
		base, err = recon.ReadOpenItems(rc)
		rc.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	res, err := recon.Run(recon.Input{Fingerprint: [32]byte(run.Fingerprint), AsOf: run.AsOf, Rules: rs,
		Ceiling: recon.Ceiling{AbsMinor: 10000, Bps: 100}, Base: base, Records: records})
	if err != nil {
		t.Fatal(err)
	}
	h, err := res.Hash()
	if err != nil {
		t.Fatal(err)
	}
	// Analytics reads the facts by the event's claim check, and they tie out to the rows here (WF-14).
	var payload []byte
	if err := f.admin.QueryRow(context.Background(), `SELECT payload FROM outbox_events WHERE tenant_id = $1 AND event_type = $2
	                                                  ORDER BY id DESC LIMIT 1`, f.tenant, events.TypeRunCompleted).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	var env eventsv1.Envelope
	var done reconv1.RunCompleted
	if proto.Unmarshal(payload, &env) != nil || proto.Unmarshal(env.GetData(), &done) != nil {
		t.Fatal("undecodable event")
	}
	if done.GetFactsHash() != hex.EncodeToString(h.Facts[:]) || done.GetFactsUri() != "recon/"+f.tenant+"/facts/"+done.GetFactsHash() {
		t.Fatalf("facts at %q, hash %q", done.GetFactsUri(), done.GetFactsHash())
	}
	rc, err := f.objects.Open(context.Background(), done.GetFactsUri())
	if err != nil {
		t.Fatal(err)
	}
	defer rc.Close()
	var facts, payouts, parts int
	var amount, partSum int64
	for dec := json.NewDecoder(rc); dec.More(); {
		var l struct {
			Type       string            `json:"type"`
			Amount     int64             `json:"amount_minor"`
			Components []recon.Component `json:"components"`
		}
		if err := dec.Decode(&l); err != nil {
			t.Fatal(err)
		}
		if l.Type == "record" {
			facts, amount = facts+1, amount+l.Amount
			continue
		}
		payouts++
		for _, c := range l.Components {
			parts, partSum = parts+1, partSum+c.Amount
		}
	}
	got := fmt.Sprint(facts, amount, payouts, parts, partSum)
	var want string
	if err := f.admin.QueryRow(context.Background(), `
		SELECT concat_ws(' ', (SELECT count(*) FROM reconciliation_items WHERE run_id = $1), (SELECT sum(amount_minor) FROM reconciliation_items WHERE run_id = $1),
		                 (SELECT count(*) FROM payout_decompositions WHERE run_id = $1), (SELECT count(*) FROM payout_components WHERE run_id = $1),
		                 (SELECT coalesce(sum(amount_minor), 0) FROM payout_components WHERE run_id = $1))`, run.ID).Scan(&want); err != nil {
		t.Fatal(err)
	}
	if got != want || payouts != 1 {
		t.Fatalf("the facts say %s, the database %s", got, want)
	}
	if !bytes.Equal(h.Result[:], run.ResultHash) || !bytes.Equal(h.OpenItems[:], run.OpenItemsHash) {
		t.Fatalf("service hash %x, engine hash %x", run.ResultHash, h.Result)
	}
}

// A worker whose lease expired cannot complete: another worker holds a newer fencing token.
func TestStaleWorkerIsFenced(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	sc := f.scope(t)
	exec(t, f.admin, `UPDATE reconciliation_runs SET not_before = now() WHERE tenant_id = $1`, f.tenant)
	var first store.Claim
	for {
		c, err := f.svc.Store.ClaimRun(ctx, "stale", time.Second)
		if err != nil {
			t.Fatalf("claim: %v", err)
		}
		if c.TenantID == f.tenant {
			first = c
			break
		}
		// another test's run: give it back
		exec(t, f.admin, `UPDATE reconciliation_runs SET status = 'requested', lease_owner = NULL, lease_expires_at = NULL
		                  WHERE id = $1`, c.RunID)
	}
	exec(t, f.admin, `UPDATE reconciliation_runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, first.RunID)
	if n, err := f.svc.ExpireLeases(ctx); err != nil || n < 1 {
		t.Fatalf("expire: %d %v", n, err)
	}
	f.drain(t) // a fresh worker completes the run with a new token
	err := f.svc.Store.InTenant(ctx, f.tenant, func(tx store.Tx) error {
		_, err := tx.LockLeased(ctx, first.RunID, first.Token)
		return err
	})
	if !errors.Is(err, store.ErrLeaseLost) {
		t.Fatalf("stale token: %v", err)
	}
	if r := f.head(t, sc.ID); r.ID != first.RunID || r.Status != "completed" {
		t.Fatalf("the run must complete once, by the new holder: %+v", r)
	}
}

// INV-R-8: a run whose base is no longer the head is superseded, writes nothing, and is re-queued.
func TestMovedHeadSupersedesTheRun(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	f.drain(t) // the activation run becomes the head
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)))
	// Another writer moved the head after the new run was based on it.
	exec(t, f.admin, `UPDATE scopes SET head_run_id = NULL, head_open_items_hash = NULL WHERE id = $1`, sc.ID)
	exec(t, f.admin, `UPDATE reconciliation_runs SET not_before = now() WHERE tenant_id = $1`, f.tenant)
	var superseded string
	for superseded == "" {
		if did, err := f.svc.WorkOnce(context.Background()); err != nil || !did {
			t.Fatalf("work: %v %v", did, err)
		}
		_ = f.admin.QueryRow(context.Background(), `SELECT id::text FROM reconciliation_runs WHERE tenant_id = $1
		    AND status = 'superseded'`, f.tenant).Scan(&superseded)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM reconciliation_items WHERE run_id = $1`, superseded); n != 0 {
		t.Fatalf("a superseded run left %d items visible", n)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM reconciliation_runs WHERE tenant_id = $1 AND status = 'requested'
	                           AND supersede_count = 1`, f.tenant); n != 1 {
		t.Fatalf("replacement runs: %d", n)
	}
}

// A snapshot that no longer matches its hash fails the run; nothing is matched from it.
func TestTamperedSnapshotFailsTheRun(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	f.drain(t) // the activation run, with no inputs
	key := f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)))
	path := strings.TrimPrefix(mustURI(t, f.objects, key), "file://")
	if err := os.WriteFile(path, []byte(`{"v":1}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.drain(t)
	var status, code string
	if err := f.admin.QueryRow(context.Background(), `SELECT status, coalesce(failure_code, '') FROM reconciliation_runs
	    WHERE scope_id = $1 ORDER BY requested_at DESC LIMIT 1`, sc.ID).Scan(&status, &code); err != nil {
		t.Fatal(err)
	}
	if status != "failed" || code != runner.FailInputMismatch {
		t.Fatalf("tampered input: %s %s", status, code)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`,
		f.tenant, "commerceos.recon.run.failed.v1"); n != 1 {
		t.Fatalf("RunFailed events: %d", n)
	}
}

func mustURI(t *testing.T, o *objectstore.FS, key string) string {
	t.Helper()
	uri, err := o.Put(context.Background(), key, io.LimitReader(strings.NewReader(""), 0))
	if err != nil {
		t.Fatal(err)
	}
	return uri
}

// commitLines stores a snapshot of hand-made lines and records it; for re-import cases.
func (f fixture) commitLines(t *testing.T, account, kind string, lines ...snapshot.Line) {
	t.Helper()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, l := range lines {
		if err := enc.Encode(l); err != nil {
			t.Fatal(err)
		}
	}
	obj, err := f.objects.PutHashed(context.Background(), "snapshots/"+f.tenant, &buf, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.svc.RecordImport(context.Background(), uuid.NewString(), f.tenant, store.Input{ImportID: uuid.NewString(),
		MerchantID: f.merchant, AccountID: account, SourceKind: kind, CommitSeq: commitSeq.Add(1),
		SnapshotHash: obj.SHA256, SnapshotURI: obj.Key, CommittedAt: time.Now()}); err != nil {
		t.Fatalf("record import: %v", err)
	}
}

func line(account string, row int, outcome string, r *parse.Record) snapshot.Line {
	r.Rehash()
	return snapshot.Line{V: snapshot.Version, Row: row, AccountID: account,
		RecordID: uuid.NewSHA1(uuid.NameSpaceOID, []byte(account+r.ExternalID)).String(), Revision: 1,
		Outcome: outcome, ContentHash: hex.EncodeToString(r.ContentHash[:]), Record: r}
}

// WF-09 A1: an overlapping re-import repeats rows as "unchanged". A record matched earlier must not
// come back into the pool and turn into a false finding.
func TestReimportedRowsDoNotResurrectMatchedRecords(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)))
	f.commit(t, f.psp, "provider_transactions", capture("c1", "o1", "po1", 100000, -3000, at(1, 11)))
	f.drain(t)
	if r := f.head(t, sc.ID); r.Counts.Matched != 2 {
		t.Fatalf("setup run: %+v", r.Counts)
	}
	f.commitLines(t, f.shop, "orders", line(f.shop, 1, "unchanged", order("o1", 100000, at(1, 9))),
		line(f.shop, 2, "created", order("o2", 5000, at(1, 10))))
	f.drain(t)
	r := f.head(t, sc.ID)
	if r.Counts.Matched != 0 || r.Counts.Unmatched != 1 {
		t.Fatalf("the re-imported order came back: %+v", r.Counts)
	}
}

func TestPoisonImportsAreRejectedNotRetried(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	sc := f.scope(t)
	obj, err := f.objects.PutHashed(ctx, "snapshots/"+f.tenant, strings.NewReader(""), 0)
	if err != nil {
		t.Fatal(err)
	}
	in := func(account, merchant string, seq int64) store.Input {
		return store.Input{ImportID: uuid.NewString(), MerchantID: merchant, AccountID: account, SourceKind: "orders",
			CommitSeq: seq, SnapshotHash: obj.SHA256, SnapshotURI: obj.Key, CommittedAt: time.Now()}
	}
	// Another merchant's account under this merchant's event.
	if err := f.svc.RecordImport(ctx, uuid.NewString(), f.tenant, in(f.shop, uuid.NewString(), commitSeq.Add(1))); !errors.Is(err, runner.ErrRejected) {
		t.Errorf("merchant mismatch: %v", err)
	}
	// A commit sequence some other import already holds.
	seq := commitSeq.Add(1)
	if err := f.svc.RecordImport(ctx, uuid.NewString(), f.tenant, in(f.shop, f.merchant, seq)); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.RecordImport(ctx, uuid.NewString(), f.tenant, in(f.shop, f.merchant, seq)); !errors.Is(err, runner.ErrRejected) {
		t.Errorf("reused commit_seq: %v", err)
	}
	// The same import id redelivered with other facts.
	first := in(f.shop, f.merchant, commitSeq.Add(1))
	if err := f.svc.RecordImport(ctx, uuid.NewString(), f.tenant, first); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.RecordImport(ctx, uuid.NewString(), f.tenant, first); err != nil {
		t.Errorf("an identical redelivery is a no-op: %v", err)
	}
	forged := first
	forged.CommitSeq = commitSeq.Add(1)
	if err := f.svc.RecordImport(ctx, uuid.NewString(), f.tenant, forged); !errors.Is(err, runner.ErrRejected) {
		t.Errorf("a redelivery with other facts: %v", err)
	}
	// An import that arrives below a watermark a run already took.
	f.drain(t)
	late := f.head(t, sc.ID).Watermark
	if err := f.svc.RecordImport(ctx, uuid.NewString(), f.tenant, in(f.shop, f.merchant, late-1)); !errors.Is(err, runner.ErrRejected) {
		t.Errorf("out of order: %v", err)
	}
	// An account the tenancy replica does not know yet: transient, retried.
	if err := f.svc.RecordImport(ctx, uuid.NewString(), f.tenant, in(uuid.NewString(), f.merchant, commitSeq.Add(1))); err == nil || errors.Is(err, runner.ErrRejected) {
		t.Errorf("unknown account must be retried: %v", err)
	}
}

func TestCancelServesTheDeferredFollowUp(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	sc := f.scope(t)
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)))
	exec(t, f.admin, `UPDATE reconciliation_runs SET status = 'running', lease_owner = 'elsewhere',
	                  lease_expires_at = now() + interval '1 hour', fencing_token = nextval('fencing_token_seq')
	                  WHERE tenant_id = $1 AND status = 'requested'`, f.tenant)
	f.commit(t, f.shop, "orders", order("o2", 5000, at(1, 10))) // deferred: a run is executing
	runs, err := f.svc.ListRuns(ctx, f.viewer, sc.ID, 10)
	if err != nil || len(runs) != 1 {
		t.Fatalf("runs before cancel: %v %d", err, len(runs))
	}
	if err := f.svc.CancelRun(ctx, f.reconciler, runs[0].ID); err != nil {
		t.Fatal(err)
	}
	f.drain(t)
	if r := f.head(t, sc.ID); r.Counts.Unmatched != 2 {
		t.Fatalf("the follow-up must cover both imports: %+v", r.Counts)
	}
}

// A deferral committed while the completing worker waits for the scope lock must survive: the
// follow-up it asked for is still queued.
func TestADeferralDuringCompletionIsNotLost(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	sc := f.scope(t)
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)))

	hold, err := f.admin.Begin(ctx) // a requester that deferred and has not committed yet
	if err != nil {
		t.Fatal(err)
	}
	if _, err := hold.Exec(ctx, `UPDATE scopes SET rerun_requested_at = clock_timestamp() WHERE id = $1`, sc.ID); err != nil {
		t.Fatal(err)
	}
	exec(t, f.admin, `UPDATE reconciliation_runs SET not_before = now() WHERE tenant_id = $1 AND status = 'requested'`, f.tenant)
	done := make(chan error, 1)
	go func() {
		_, err := f.svc.WorkOnce(ctx) // blocks on the scope row in its completion transaction
		done <- err
	}()
	// Wait until the worker really is blocked on the scope row, so the race is exercised.
	deadline := time.Now().Add(10 * time.Second)
	for count(t, f.admin, `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM scopes%FOR UPDATE%'`) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("the worker never waited for the scope lock")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := hold.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM reconciliation_runs WHERE scope_id = $1 AND status = 'requested'`, sc.ID); n != 1 {
		t.Fatalf("the deferred follow-up was lost: %d queued", n)
	}
}

func TestARunThatKeepsCrashingFails(t *testing.T) {
	f := setup(t)
	sc := f.scope(t)
	f.commit(t, f.shop, "orders", order("o1", 100000, at(1, 9)))
	exec(t, f.admin, `UPDATE reconciliation_runs SET status = 'running', lease_owner = 'gone', attempt = 5,
	                  lease_expires_at = now() - interval '1 second', fencing_token = nextval('fencing_token_seq')
	                  WHERE tenant_id = $1 AND status = 'requested'`, f.tenant)
	if _, err := f.svc.ExpireLeases(context.Background()); err != nil {
		t.Fatal(err)
	}
	runs, err := f.svc.ListRuns(context.Background(), f.viewer, sc.ID, 10)
	if err != nil || len(runs) != 1 || runs[0].Status != "failed" || runs[0].FailureCode == nil ||
		*runs[0].FailureCode != runner.FailAttempts {
		t.Fatalf("the run must fail after its last attempt: %v %+v", err, runs)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`,
		f.tenant, "commerceos.recon.run.failed.v1"); n != 1 {
		t.Fatalf("RunFailed events: %d", n)
	}
}

func TestImportsMustNameTheTenantsOwnSnapshot(t *testing.T) {
	f := setup(t)
	other := uuid.NewString()
	err := f.svc.RecordImport(context.Background(), uuid.NewString(), f.tenant, store.Input{ImportID: uuid.NewString(),
		MerchantID: f.merchant, AccountID: f.shop, SourceKind: "orders", CommitSeq: commitSeq.Add(1),
		SnapshotHash: bytes.Repeat([]byte{1}, 32), SnapshotURI: "snapshots/" + other + "/" + strings.Repeat("01", 32),
		CommittedAt: time.Now()})
	if !errors.Is(err, runner.ErrRejected) {
		t.Fatalf("an import naming another tenant's object: %v", err)
	}
}

func TestDirectivesNeedAHumanApprover(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	sc := f.scope(t)
	req := runner.DirectiveRequest{Kind: "force_match", Subjects: []string{uuid.NewString(), uuid.NewString()},
		Justification: "confirmed against the bank advice", ResolutionID: uuid.NewString()}
	for name, p := range map[string]runner.Principal{"api key": f.bot, "reconciler": f.reconciler, "viewer": f.viewer} {
		if _, _, err := f.svc.RecordDirective(ctx, p, sc.ID, req); !errors.Is(err, runner.ErrForbidden) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, _, err := f.svc.RecordDirective(ctx, f.stranger, sc.ID, req); !errors.Is(err, runner.ErrNotFound) {
		t.Errorf("stranger: %v", err)
	}
	d, created, err := f.svc.RecordDirective(ctx, f.approver, sc.ID, req)
	if err != nil || !created {
		t.Fatalf("approver: %v", err)
	}
	again, created, err := f.svc.RecordDirective(ctx, f.approver, sc.ID, req)
	if err != nil || created || again.ID != d.ID {
		t.Fatalf("replay must return the first directive: %v %v %s", err, created, again.ID)
	}
	req.Kind = "accept_variance"
	var conflict *runner.ConflictError
	if _, _, err := f.svc.RecordDirective(ctx, f.approver, sc.ID, req); !errors.As(err, &conflict) {
		t.Fatalf("a reused resolution id for another directive: %v", err)
	}
	revoke := runner.DirectiveRequest{Kind: "revoke", Justification: "matched the wrong pair", Revokes: d.ID}
	if _, _, err := f.svc.RecordDirective(ctx, f.approver, sc.ID, revoke); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	first, _, err := f.svc.RecordDirective(ctx, f.approver, sc.ID, revoke)
	if err != nil {
		t.Fatal(err)
	}
	if again, created, err := f.svc.RecordDirective(ctx, f.approver, sc.ID, revoke); err != nil || created || again.ID != first.ID {
		t.Fatalf("a retried revoke must return the first one: %v %v", err, created)
	}
	revoke.ResolutionID = uuid.NewString()
	if _, _, err := f.svc.RecordDirective(ctx, f.approver, sc.ID, revoke); !errors.As(err, &conflict) {
		t.Fatalf("a second, different revoke: %v", err)
	}
}

func TestRuleSetsAreActivatedByPeopleOnly(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	sc, err := f.svc.CreateScope(ctx, f.owner, f.merchant, "main", []string{f.shop, f.psp, f.bank})
	if err != nil {
		t.Fatal(err)
	}
	v, err := f.svc.DraftRuleSet(ctx, f.author, sc.ID, "starter", []byte(rules))
	if err != nil {
		t.Fatal(err)
	}
	exec(t, f.admin, `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id,
	                  source_version, source_event_id) VALUES ($1, uuidv7(), 'api_key', $2, 'rule_author', $3, 1, uuidv7())`,
		f.tenant, f.bot.ID, f.merchant)
	if _, err := f.svc.ActivateRuleSet(ctx, f.bot, v.ID); !errors.Is(err, runner.ErrForbidden) {
		t.Fatalf("an API key activated rules: %v", err)
	}
}

func TestRuleSetsRespectTheTenantCeiling(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	sc := f.scope(t)
	loose := strings.Replace(rules, `"abs_minor": 100`, `"abs_minor": 20000`, 1)
	var inv *runner.InvalidError
	if _, err := f.svc.DraftRuleSet(ctx, f.author, sc.ID, "loose", []byte(loose)); !errors.As(err, &inv) {
		t.Fatalf("a rule above the ceiling: %v", err)
	}
	if _, err := f.svc.DraftRuleSet(ctx, f.reconciler, sc.ID, "x", []byte(rules)); !errors.Is(err, runner.ErrForbidden) {
		t.Fatalf("a reconciler drafting rules: %v", err)
	}
	v, err := f.svc.DraftRuleSet(ctx, f.author, sc.ID, "starter", []byte(rules))
	if err != nil || v.Version != 2 {
		t.Fatalf("second version: %v %+v", err, v)
	}
	// Lowering the ceiling below an existing draft blocks its activation.
	exec(t, f.admin, `UPDATE replica_tenant_settings SET tolerance_ceiling_abs_minor = 50 WHERE tenant_id = $1`, f.tenant)
	if _, err := f.svc.ActivateRuleSet(ctx, f.author, v.ID); !errors.As(err, &inv) {
		t.Fatalf("activation above the lowered ceiling: %v", err)
	}
}
