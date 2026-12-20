//go:build integration

// Package integration runs the ingestion use cases against a real PostgreSQL with the service's
// migrations applied, as the runtime role under forced row-level security. Run it with
// scripts/integration.sh, which starts the database and sets:
//
//	INGESTION_TEST_APP_URL    a login in app_rw
//	INGESTION_TEST_RELAY_URL  a login in svc_maintenance
//	INGESTION_TEST_ADMIN_URL  the superuser, used only to seed replicas and to inspect
package integration

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kgo"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/events"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/importer"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/objectstore"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

const txnProfile = "00000000-0000-7000-8000-0000000c0002" // built-in generic-provider-transactions

const txnHeader = "id,created_at,type,amount,fee,net,settlement_date,payout_id,order_reference,payment_reference,description,currency\n"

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
	// Like the service: the relay needs one connection per shard, or shards starve.
	cfg.MaxConns = outbox.Shards + 2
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

// fixture is one tenant with a merchant, a PSP account and principals with and without roles.
type fixture struct {
	svc      *importer.Service
	admin    *pgxpool.Pool
	tenant   string
	merchant string
	account  string
	writer   importer.Principal
	reader   importer.Principal
	stranger importer.Principal // same tenant, no role
}

func setup(t *testing.T) fixture {
	t.Helper()
	admin := pool(t, "INGESTION_TEST_ADMIN_URL", "")
	app := pool(t, "INGESTION_TEST_APP_URL", "app_rw")
	objects, err := objectstore.NewFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f := fixture{admin: admin, tenant: uuid.NewString(), merchant: uuid.NewString(), account: uuid.NewString()}
	f.svc = importer.New(store.New(app), objects, []byte(strings.Repeat("k", 32)), 1<<20, 8, slog.Default())
	f.writer = importer.Principal{TenantID: f.tenant, Type: "user", ID: uuid.NewString()}
	f.reader = importer.Principal{TenantID: f.tenant, Type: "user", ID: uuid.NewString()}
	f.stranger = importer.Principal{TenantID: f.tenant, Type: "user", ID: uuid.NewString()}
	exec(t, admin, `INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor,
		review_variance_threshold_minor, status, source_version, source_event_id)
		VALUES ($1, $2, 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, uuidv7())`, f.tenant, f.merchant)
	exec(t, admin, `INSERT INTO replica_provider_accounts (tenant_id, id, merchant_id, provider, account_kind, currency,
		status, source_version, source_event_id) VALUES ($1, $2, $3, 'generic', 'psp', 'BDT', 'active', 1, uuidv7())`,
		f.tenant, f.account, f.merchant)
	for p, role := range map[importer.Principal]string{f.writer: "reconciler", f.reader: "viewer"} {
		exec(t, admin, `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id,
			source_version, source_event_id) VALUES ($1, uuidv7(), 'user', $2, $3, $4, 1, uuidv7())`,
			f.tenant, p.ID, role, f.merchant)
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

func (f fixture) upload(t *testing.T, p importer.Principal, body string) importer.Result {
	t.Helper()
	res, err := f.svc.Upload(context.Background(), p, importer.UploadRequest{AccountID: f.account,
		ProfileID: txnProfile, FileName: "export.csv", Body: strings.NewReader(body), CorrelationID: uuid.NewString()})
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	return res
}

func row(id, at, kind, amount, fee string) string {
	return fmt.Sprintf("%s,%s,%s,%s,%s,,,po_1,,,,BDT\n", id, at, kind, amount, fee)
}

func TestImportLifecycle(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	v1 := txnHeader +
		row("t1", "2026-12-01T10:00:00Z", "capture", "1250.50", "-36.27") +
		row("t2", "2026-12-01T11:00:00Z", "refund", "-100.00", "") +
		row("t3", "2026-12-02T09:30:00+06:00", "fee", "-5.00", "")

	// 1. A clean file commits: every row accounted for, a commit sequence, a snapshot, an event.
	res := f.upload(t, f.writer, v1)
	imp := res.Import
	if imp.Status != "committed" || imp.RowsTotal != 3 || imp.RecordsCreated != 3 || imp.ErrorCount != 0 ||
		imp.CommitSeq == nil || len(imp.SnapshotHash) != 32 {
		t.Fatalf("first import = %+v", imp)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM provider_transactions WHERE import_id = $1`, imp.ID); n != 3 {
		t.Fatalf("records = %d", n)
	}
	var net int64
	if err := f.admin.QueryRow(ctx, `SELECT net_minor FROM provider_transactions WHERE external_id = 't1' AND tenant_id = $1`,
		f.tenant).Scan(&net); err != nil || net != 121423 {
		t.Fatalf("t1 net = %d, %v", net, err)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`,
		f.tenant, events.TypeImportCommitted); n != 1 {
		t.Fatalf("ImportCommitted events = %d", n)
	}
	// The snapshot is the run input recon reads: every row's stored identity and canonical record.
	snap, err := f.svc.Objects.Open(ctx, imp.SnapshotURI)
	if err != nil {
		t.Fatal(err)
	}
	var lines []snapshot.Line
	if err := snapshot.Read(snap, func(l snapshot.Line) error { lines = append(lines, l); return nil }); err != nil {
		t.Fatal(err)
	}
	_ = snap.Close()
	if len(lines) != 3 || lines[0].AccountID != f.account || lines[0].Record.ExternalID != "t1" ||
		lines[0].Record.Transaction.Net != 121423 || lines[0].Revision != 1 {
		t.Fatalf("snapshot lines = %+v", lines)
	}

	// 2. The same file again is a no-op: rejected as a duplicate of the committed import.
	dup := f.upload(t, f.writer, v1)
	if dup.Import.Status != "rejected_duplicate" || dup.DuplicateOf != imp.ID {
		t.Fatalf("duplicate = %+v (of %q)", dup.Import, dup.DuplicateOf)
	}

	// 3. A corrected export: t1 changes, t2 and t3 do not, t4 is new.
	v2 := txnHeader +
		row("t1", "2026-12-01T10:00:00Z", "capture", "1250.50", "-40.00") +
		row("t2", "2026-12-01T11:00:00Z", "refund", "-100.00", "") +
		row("t3", "2026-12-02T09:30:00+06:00", "fee", "-5.00", "") +
		row("t4", "2026-12-03T08:00:00Z", "capture", "10.00", "")
	rev := f.upload(t, f.writer, v2).Import
	if rev.Status != "committed" || rev.RecordsCreated != 1 || rev.RecordsUnchanged != 2 || rev.RecordsRevised != 1 ||
		*rev.CommitSeq <= *imp.CommitSeq {
		t.Fatalf("revision import = %+v", rev)
	}
	// Append-only: both revisions of t1 exist and the key points at revision 2.
	if n := count(t, f.admin, `SELECT count(*) FROM provider_transactions WHERE tenant_id = $1 AND external_id = 't1'`, f.tenant); n != 2 {
		t.Fatalf("t1 revisions = %d", n)
	}
	if n := count(t, f.admin, `SELECT current_revision FROM record_keys WHERE tenant_id = $1 AND external_id = 't1'`, f.tenant); n != 2 {
		t.Fatalf("t1 current revision = %d", n)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`,
		f.tenant, events.TypeRecordRevised); n != 1 {
		t.Fatalf("RecordRevised events = %d", n)
	}

	// 4. Reads: a viewer can read; a principal without a role, or another tenant, cannot see it.
	if _, err := f.svc.Get(ctx, f.reader, imp.ID); err != nil {
		t.Fatalf("viewer get: %v", err)
	}
	if _, err := f.svc.Get(ctx, f.stranger, imp.ID); !errors.Is(err, importer.ErrNotFound) {
		t.Fatalf("stranger get: %v", err)
	}
	other := importer.Principal{TenantID: uuid.NewString(), Type: "user", ID: f.writer.ID}
	if _, err := f.svc.Get(ctx, other, imp.ID); !errors.Is(err, importer.ErrNotFound) {
		t.Fatalf("other tenant get: %v", err)
	}
	// A principal with no role on the merchant cannot tell the account exists.
	if _, err := f.svc.Upload(ctx, f.stranger, importer.UploadRequest{AccountID: f.account, ProfileID: txnProfile,
		Body: strings.NewReader(v1)}); !errors.Is(err, importer.ErrNotFound) {
		t.Fatalf("stranger upload: %v", err)
	}
	// A viewer cannot upload.
	if _, err := f.svc.Upload(ctx, f.reader, importer.UploadRequest{AccountID: f.account, ProfileID: txnProfile,
		Body: strings.NewReader(v1)}); !errors.Is(err, importer.ErrForbidden) {
		t.Fatalf("viewer upload: %v", err)
	}
}

func TestErrorThresholdConfirmAndReject(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	// 1 error in 2 rows = 50% > the built-in 1% threshold.
	bad := txnHeader + row("e1", "2026-12-01T10:00:00Z", "capture", "1.00", "") +
		row("e2", "2026-12-01T10:00:00Z", "mystery", "1.00", "")
	waiting := f.upload(t, f.writer, bad).Import
	if waiting.Status != "awaiting_confirmation" || waiting.ErrorCount != 1 || waiting.RowsTotal != 2 {
		t.Fatalf("waiting = %+v", waiting)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM provider_transactions WHERE tenant_id = $1`, f.tenant); n != 0 {
		t.Fatalf("records written before confirmation: %d", n)
	}
	errs, err := f.svc.Errors(ctx, f.reader, waiting.ID, 0, 10)
	if err != nil || len(errs) != 1 || errs[0].ReasonCode != "unknown_kind" || errs[0].Row != 2 {
		t.Fatalf("errors = %+v, %v", errs, err)
	}
	done, err := f.svc.Confirm(ctx, f.writer, waiting.ID, uuid.NewString())
	if err != nil || done.Import.Status != "committed" || done.Import.RecordsCreated != 1 || done.Import.ErrorCount != 1 {
		t.Fatalf("confirm = %+v, %v", done.Import, err)
	}
	if _, err := f.svc.Confirm(ctx, f.writer, waiting.ID, uuid.NewString()); err == nil {
		t.Fatal("a committed import was confirmed twice")
	}

	other := txnHeader + row("x1", "2026-12-01T10:00:00Z", "nope", "1.00", "")
	w2 := f.upload(t, f.writer, other).Import
	rej, err := f.svc.Reject(ctx, f.writer, w2.ID, uuid.NewString())
	if err != nil || rej.Import.Status != "failed" || rej.Import.FailureCode != "rejected_by_user" {
		t.Fatalf("reject = %+v, %v", rej.Import, err)
	}
}

func TestFileErrorsAndOldData(t *testing.T) {
	f := setup(t)
	res := f.upload(t, f.writer, "id,amount\n1,2\n")
	if res.Import.Status != "failed" || res.Import.FailureCode != "header_mismatch" || res.FileError == nil {
		t.Fatalf("header mismatch = %+v", res.Import)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`,
		f.tenant, events.TypeImportFailed); n != 1 {
		t.Fatalf("ImportFailed events = %d", n)
	}
	// History from 2019 has no partitions yet; the import creates them.
	old := f.upload(t, f.writer, txnHeader+row("o1", "2019-03-15T10:00:00Z", "capture", "1.00", "")).Import
	if old.Status != "committed" {
		t.Fatalf("old data = %+v", old)
	}
	// A dry run writes nothing.
	before := count(t, f.admin, `SELECT count(*) FROM imports WHERE tenant_id = $1`, f.tenant)
	dry, err := f.svc.Upload(context.Background(), f.writer, importer.UploadRequest{AccountID: f.account,
		ProfileID: txnProfile, DryRun: true, Body: strings.NewReader(txnHeader + row("d1", "2026-12-01T10:00:00Z", "capture", "1.00", ""))})
	if err != nil || dry.DryRun == nil || dry.DryRun.Records != 1 {
		t.Fatalf("dry run = %+v, %v", dry, err)
	}
	if after := count(t, f.admin, `SELECT count(*) FROM imports WHERE tenant_id = $1`, f.tenant); after != before {
		t.Fatalf("dry run wrote an import")
	}
}

func TestConcurrentUploadsOfOneFileCommitOnce(t *testing.T) {
	f := setup(t)
	body := txnHeader + row("c1", "2026-12-01T10:00:00Z", "capture", "1.00", "")
	var wg sync.WaitGroup
	statuses := make(chan string, 4)
	for range 4 {
		wg.Go(func() {
			res, err := f.svc.Upload(context.Background(), f.writer, importer.UploadRequest{AccountID: f.account,
				ProfileID: txnProfile, Body: strings.NewReader(body)})
			if err != nil {
				var c *importer.ConflictError
				if !errors.As(err, &c) {
					t.Errorf("upload: %v", err)
				}
				statuses <- "conflict"
				return
			}
			statuses <- res.Import.Status
		})
	}
	wg.Wait()
	close(statuses)
	committed := 0
	for s := range statuses {
		if s == "committed" {
			committed++
		}
	}
	if committed != 1 {
		t.Fatalf("committed %d times", committed)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM provider_transactions WHERE tenant_id = $1`, f.tenant); n != 1 {
		t.Fatalf("records = %d", n)
	}
}

// fakeProducer records what the relay sends.
type fakeProducer struct {
	mu      sync.Mutex
	records []*kgo.Record
	fail    bool
}

func (p *fakeProducer) ProduceSync(_ context.Context, rs ...*kgo.Record) kgo.ProduceResults {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make(kgo.ProduceResults, len(rs))
	for i, r := range rs {
		out[i].Record = r
		if p.fail {
			out[i].Err = errors.New("broker down")
		} else {
			p.records = append(p.records, r)
		}
	}
	return out
}

func TestRelayPublishesEveryTenantsOutbox(t *testing.T) {
	f := setup(t)
	f.upload(t, f.writer, txnHeader+row("r1", "2026-12-01T10:00:00Z", "capture", "1.00", ""))
	relayPool := pool(t, "INGESTION_TEST_RELAY_URL", "svc_maintenance")

	down := &fakeProducer{fail: true}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	(&outbox.Relay{Pool: relayPool, Producer: down, Idle: 50 * time.Millisecond, Log: slog.Default()}).Run(ctx)
	cancel()
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND published_at IS NOT NULL`, f.tenant); n != 0 {
		t.Fatalf("published while the broker was down: %d", n)
	}
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND publish_attempts > 0`, f.tenant); n == 0 {
		t.Fatal("failed attempts were not counted")
	}

	up := &fakeProducer{}
	ctx, cancel = context.WithTimeout(context.Background(), 1500*time.Millisecond)
	(&outbox.Relay{Pool: relayPool, Producer: up, Idle: 50 * time.Millisecond, Log: slog.Default()}).Run(ctx)
	cancel()
	if n := count(t, f.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND published_at IS NULL`, f.tenant); n != 0 {
		t.Fatalf("unpublished after the relay ran: %d", n)
	}
	found := false
	up.mu.Lock()
	for _, r := range up.records {
		if string(r.Key) == f.merchant && r.Topic == events.TopicImports {
			found = true
		}
	}
	up.mu.Unlock()
	if !found {
		t.Fatal("the ImportCommitted event was not produced keyed by merchant")
	}
}

// Two different files that share keys in opposite order used to deadlock on record_keys; the
// per-account lock serialises them, and every commit sequence number is distinct.
func TestOverlappingImportsInOppositeOrderAllCommit(t *testing.T) {
	f := setup(t)
	var keys []string
	for i := range 40 {
		keys = append(keys, fmt.Sprintf("k%02d", i))
	}
	file := func(order []string, amount string) string {
		b := strings.Builder{}
		b.WriteString(txnHeader)
		for _, k := range order {
			b.WriteString(row(k, "2026-12-01T10:00:00Z", "capture", amount, ""))
		}
		return b.String()
	}
	reversed := slices.Clone(keys)
	slices.Reverse(reversed)
	var wg sync.WaitGroup
	results := make(chan importer.Result, 6)
	for i := range 6 {
		order, amount := keys, fmt.Sprintf("%d.00", i+1)
		if i%2 == 1 {
			order = reversed
		}
		wg.Go(func() {
			res, err := f.svc.Upload(context.Background(), f.writer, importer.UploadRequest{AccountID: f.account,
				ProfileID: txnProfile, Body: strings.NewReader(file(order, amount))})
			if err != nil {
				t.Errorf("upload: %v", err)
				return
			}
			results <- res
		})
	}
	wg.Wait()
	close(results)
	seqs := map[int64]bool{}
	for r := range results {
		if r.Import.Status != "committed" {
			t.Fatalf("import %s is %s", r.Import.ID, r.Import.Status)
		}
		seqs[*r.Import.CommitSeq] = true
	}
	if len(seqs) != 6 {
		t.Fatalf("commit sequence numbers = %v", seqs)
	}
	// 40 keys, six imports, each changing every amount: 40 x 6 revisions in all.
	if n := count(t, f.admin, `SELECT count(*) FROM provider_transactions WHERE tenant_id = $1`, f.tenant); n != 240 {
		t.Fatalf("revisions = %d", n)
	}
}
