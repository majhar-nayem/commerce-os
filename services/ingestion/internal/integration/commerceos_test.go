//go:build integration

package integration

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/events"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/importer"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// shop is a merchant whose own store feeds ingestion.
type shop struct {
	fixture
	maint  *pgxpool.Pool
	source string // the commerceos account
	intent string // a payment intent on the PSP account
	card   string // a gift card
	placed time.Time
}

func openShop(t *testing.T) shop {
	f := setup(t)
	s := shop{fixture: f, maint: pool(t, "INGESTION_TEST_RELAY_URL", "svc_maintenance"), source: uuid.NewString(),
		intent: uuid.NewString(), card: uuid.NewString(), placed: time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)}
	s.account = s.connect(t, s.source)
	return s
}

func (s shop) connect(t *testing.T, id string) string {
	exec(t, s.admin, `INSERT INTO replica_provider_accounts (tenant_id, id, merchant_id, provider, account_kind, currency,
		status, source_version, source_event_id) VALUES ($1, $2, $3, 'commerceos', 'order_source', NULL, 'active', 1, uuidv7())`,
		s.tenant, id, s.merchant)
	return id
}

// see announces one version of an order paid 70.00 by card and 30.00 by gift card.
func (s shop) see(t *testing.T, order, number string, version int, captured, refunded int64, change ...func(*importer.StoreOrder)) {
	t.Helper()
	o := importer.StoreOrder{Number: number, Status: "placed", Currency: "BDT", Total: 10000, PlacedAt: s.placed,
		Tenders: []importer.StoreTender{{Index: 1, PaymentIntentID: s.intent, Amount: 7000, Captured: captured, Refunded: refunded},
			{Index: 2, StoredValueID: s.card, Amount: 3000, Captured: 3000}}}
	for _, c := range change {
		c(&o)
	}
	if err := s.svc.SeeOrder(context.Background(), importer.SeenOrder{TenantID: s.tenant, MerchantID: s.merchant, OrderID: order,
		EventID: uuid.NewString(), Version: version, Order: o}); err != nil {
		t.Fatal(err)
	}
}

func (s shop) name(t *testing.T) {
	t.Helper()
	if err := errors.Join(s.svc.SeeIntent(context.Background(), s.tenant, s.merchant, s.intent, s.fixtureAccount(t)),
		s.svc.SeeStoredValue(context.Background(), s.tenant, s.card, "gift_card")); err != nil {
		t.Fatal(err)
	}
}

func (s shop) fixtureAccount(t *testing.T) string {
	var id string
	if err := s.admin.QueryRow(context.Background(), `SELECT id::text FROM replica_provider_accounts
		WHERE tenant_id = $1 AND account_kind = 'psp'`, s.tenant).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// run imports what is ready and returns the imports committed since, oldest first.
func (s shop) run(t *testing.T) []string {
	t.Helper()
	before := count(t, s.admin, `SELECT coalesce(max(commit_seq), 0) FROM imports WHERE tenant_id = $1`, s.tenant)
	if err := s.svc.ImportStores(context.Background(), s.maint); err != nil {
		t.Fatal(err)
	}
	rows, err := s.admin.Query(context.Background(), `SELECT id::text FROM imports WHERE tenant_id = $1 AND commit_seq > $2 ORDER BY commit_seq`, s.tenant, before)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	return ids
}

func (s shop) one(t *testing.T) (importID string, lines []snapshot.Line) {
	t.Helper()
	ids := s.run(t)
	if len(ids) != 1 {
		t.Fatalf("%d imports, want 1", len(ids))
	}
	imp, err := s.svc.Get(context.Background(), s.reader, ids[0]) // readable like any other import, without a profile
	if err != nil {
		t.Fatal(err)
	}
	if imp.Status != "committed" || imp.Source != "event_stream" || imp.SourceKind != "orders" || imp.AccountID != s.source {
		t.Fatalf("import %+v", imp)
	}
	r, err := s.svc.Objects.Open(context.Background(), imp.SnapshotURI)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if err := snapshot.Read(r, func(l snapshot.Line) error { lines = append(lines, l); return nil }); err != nil {
		t.Fatal(err)
	}
	if n := count(t, s.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`, s.tenant, events.TypeRecordRevised); n != 0 {
		t.Fatal("an order that moved on is not a provider's correction")
	}
	return ids[0], lines
}

func TestStoreOrdersBecomeCanonicalOrders(t *testing.T) {
	s := openShop(t)
	order := uuid.NewString()
	s.see(t, order, "COS-1001", 1, 0, 0)
	if ids := s.run(t); len(ids) != 0 {
		t.Fatal("imported an order before knowing which account and which instrument paid it")
	}
	if err := s.svc.SeeIntent(context.Background(), s.tenant, s.merchant, s.intent, s.fixtureAccount(t)); err != nil {
		t.Fatal(err)
	}
	if ids := s.run(t); len(ids) != 0 {
		t.Fatal("imported an order before knowing whether its instrument is a gift card")
	}
	s.name(t)
	_, lines := s.one(t)
	want := []parse.Tender{
		{Index: 1, Kind: "provider", ProviderAccountID: s.fixtureAccount(t), PaymentIntentID: s.intent, Amount: 7000},
		{Index: 2, Kind: "gift_card", StoredValueID: s.card, Amount: 3000, Captured: 3000}}
	if len(lines) != 1 || lines[0].Outcome != "created" || lines[0].Revision != 1 || lines[0].Record.ExternalID != "COS-1001" ||
		!reflect.DeepEqual(lines[0].Record.Order.Tenders, want) || len(lines[0].TenderIDs) != 2 {
		t.Fatalf("lines %+v", lines)
	}
	tenders := lines[0].TenderIDs

	// Shipped, which reconciliation does not see; then a capture and a refund. The gap in the numbers stays.
	s.see(t, order, "COS-1001", 2, 0, 0)
	s.see(t, order, "COS-1001", 4, 4000, 500)
	_, lines = s.one(t)
	if len(lines) != 2 || lines[0].Outcome != "unchanged" || lines[0].Revision != 1 || lines[1].Outcome != "revised" || lines[1].Revision != 4 {
		t.Fatalf("lines %+v", lines)
	}
	if !reflect.DeepEqual(lines[0].TenderIDs, tenders) || !reflect.DeepEqual(lines[1].TenderIDs, tenders) {
		t.Fatal("a tender changed its identity between revisions")
	}

	// Version 3 arrives after version 4: refused, and version 4 stands.
	s.see(t, order, "COS-1001", 3, 1000, 0)
	id, lines := s.one(t)
	errs, err := s.svc.Errors(context.Background(), s.reader, id, 0, 10)
	if err != nil || len(lines) != 0 || len(errs) != 1 || errs[0].ReasonCode != "revision_goes_back" || errs[0].Detail["version"] != "3" {
		t.Fatalf("lines %+v errors %+v, %v", lines, errs, err)
	}
	if n := count(t, s.admin, `SELECT current_revision FROM record_keys WHERE tenant_id = $1 AND external_id = 'COS-1001'`, s.tenant); n != 4 {
		t.Fatalf("current revision %d", n)
	}

	// Everything again, as a consumer that lost its offsets would send it.
	for v := range 4 {
		s.see(t, order, "COS-1001", v+1, 0, 0)
	}
	if ids := s.run(t); len(ids) != 0 {
		t.Fatal("a redelivered event was imported again")
	}
	if n := count(t, s.admin, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`, s.tenant, events.TypeImportCommitted); n != 3 {
		t.Fatalf("%d ImportCommitted", n)
	}
}

// A version whose content was already recorded still counts: one before it is late, even though its number is
// above the record's revision.
func TestAnUnchangedVersionStillSetsTheOrder(t *testing.T) {
	s := openShop(t)
	s.name(t)
	order := uuid.NewString()
	s.see(t, order, "COS-1", 1, 0, 0)
	s.see(t, order, "COS-1", 5, 0, 0)
	s.one(t)
	s.see(t, order, "COS-1", 3, 7000, 0)
	if _, lines := s.one(t); len(lines) != 0 {
		t.Fatalf("version 3 was applied over version 5: %+v", lines)
	}
}

func TestABadOrderDoesNotHoldUpTheOthers(t *testing.T) {
	s := openShop(t)
	s.name(t)
	theirs := uuid.NewString()
	if err := s.svc.SeeIntent(context.Background(), s.tenant, uuid.NewString(), theirs, uuid.NewString()); err != nil {
		t.Fatal(err)
	}
	back, dropped := uuid.NewString(), uuid.NewString()
	s.see(t, uuid.NewString(), "COS-GOOD", 1, 7000, 0)
	s.see(t, uuid.NewString(), "COS-FREE", 1, 0, 0, func(o *importer.StoreOrder) { o.Total, o.Tenders = 0, nil })
	s.see(t, uuid.NewString(), "COS-SHORT", 1, 0, 0, func(o *importer.StoreOrder) { o.Total = 10001 })
	s.see(t, uuid.NewString(), "COS-UNPAID", 1, 0, 0, func(o *importer.StoreOrder) { o.Tenders = nil })
	s.see(t, uuid.NewString(), "COS-THEIRS", 1, 0, 0, func(o *importer.StoreOrder) { o.Tenders[0].PaymentIntentID = theirs })
	s.see(t, uuid.NewString(), "COS-OLD", 1, 0, 0, func(o *importer.StoreOrder) { o.PlacedAt = time.Date(1999, 1, 1, 0, 0, 0, 0, time.UTC) })
	s.see(t, back, "COS-BACK", 1, 5000, 0)
	s.see(t, back, "COS-BACK", 2, 4000, 0) // less captured than before
	s.see(t, back, "COS-BACK", 3, 6000, 0) // and the next one is fine
	s.see(t, uuid.NewString(), "COS-INDEX", 1, 0, 0, func(o *importer.StoreOrder) { o.Tenders[0].Index = 40000 })
	s.see(t, uuid.NewString(), "COS-CURR", 1, 0, 0, func(o *importer.StoreOrder) { o.Currency = "BD" }) // only the database refuses it
	s.see(t, dropped, "COS-DROP", 1, 0, 0)
	s.see(t, dropped, "COS-DROP", 3, 0, 0, func(o *importer.StoreOrder) { o.Total, o.Tenders = 0, nil })
	s.see(t, dropped, "COS-DROP", 2, 0, 0, func(o *importer.StoreOrder) { o.Tenders = o.Tenders[:1]; o.Tenders[0].Amount = 10000 })

	id, _ := s.one(t)
	imp, err := s.svc.Get(context.Background(), s.reader, id)
	if err != nil || imp.RowsTotal != 14 || imp.RecordsCreated != 4 || imp.RecordsRevised != 1 || imp.ErrorCount != 9 {
		t.Fatalf("import %+v, %v", imp, err)
	}
	errs, err := s.svc.Errors(context.Background(), s.reader, id, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	reasons := map[string]int{}
	for _, e := range errs {
		reasons[e.ReasonCode]++
	}
	if want := map[string]int{"tenders_do_not_sum": 2, "tender_of_another_merchant": 1, "date_out_of_range": 1,
		"tender_amounts_invalid": 1, "invalid_record": 1, "conflicts_with_another_revision": 3}; !reflect.DeepEqual(reasons, want) {
		t.Fatalf("reasons %v", reasons)
	}
	if n := count(t, s.admin, `SELECT current_revision FROM record_keys WHERE tenant_id = $1 AND external_id = 'COS-BACK'`, s.tenant); n != 3 {
		t.Fatalf("COS-BACK is at revision %d", n)
	}
	if ids := s.run(t); len(ids) != 0 {
		t.Fatal("a refused order came back")
	}
}

func TestStoreOrdersWaitForTheMerchantsAccount(t *testing.T) {
	s := openShop(t)
	s.name(t)
	exec(t, s.admin, `UPDATE replica_provider_accounts SET status = 'disabled' WHERE id = $1`, s.source)
	s.see(t, uuid.NewString(), "COS-1", 1, 0, 0)
	if ids := s.run(t); len(ids) != 0 {
		t.Fatal("imported into a disabled account")
	}
	exec(t, s.admin, `UPDATE replica_provider_accounts SET status = 'active' WHERE id = $1`, s.source)
	if _, lines := s.one(t); len(lines) != 1 {
		t.Fatalf("lines %+v", lines)
	}
}

// An order's identity includes its account: on another account every order would be recorded a second time.
func TestAMerchantsOrdersStayOnOneAccount(t *testing.T) {
	s := openShop(t)
	s.name(t)
	stranded := func() (accounts []string) {
		exec(t, s.admin, `UPDATE commerceos_order_versions SET received_at = now() - interval '1 hour' WHERE tenant_id = $1`, s.tenant)
		all, err := store.Stranded(context.Background(), s.maint, 10*time.Minute, 1000)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range all {
			if m.TenantID == s.tenant {
				accounts = append(accounts, m.AccountID)
			}
		}
		return accounts
	}
	s.see(t, uuid.NewString(), "COS-BAD", 1, 0, 0, func(o *importer.StoreOrder) { o.Total = 1 })
	s.one(t)
	if n := count(t, s.admin, `SELECT count(*) FROM commerceos_sources WHERE tenant_id = $1`, s.tenant); n != 0 {
		t.Fatal("a refused order tied the merchant to the account")
	}
	order := uuid.NewString()
	exec(t, s.admin, `UPDATE replica_provider_accounts SET status = 'disabled' WHERE id = $1`, s.source)
	s.see(t, order, "COS-1", 1, 0, 0)
	if got := stranded(); !reflect.DeepEqual(got, []string{""}) {
		t.Fatalf("a merchant without an account: %q", got)
	}
	exec(t, s.admin, `UPDATE replica_provider_accounts SET status = 'active' WHERE id = $1`, s.source)
	if got := stranded(); got != nil {
		t.Fatalf("a merchant with one: %q", got)
	}
	s.one(t)

	exec(t, s.admin, `UPDATE replica_provider_accounts SET status = 'disabled' WHERE id = $1`, s.source)
	s.connect(t, uuid.NewString())
	s.see(t, order, "COS-1", 2, 7000, 0)
	if ids := s.run(t); len(ids) != 0 {
		t.Fatal("the order was recorded on a second account")
	}
	if got := stranded(); !reflect.DeepEqual(got, []string{s.source}) {
		t.Fatalf("a merchant whose account is disabled: %q", got)
	}
	exec(t, s.admin, `UPDATE replica_provider_accounts SET status = 'active' WHERE id = $1`, s.source)
	if _, lines := s.one(t); len(lines) != 1 || lines[0].Revision != 2 {
		t.Fatalf("lines %+v", lines)
	}
}

func TestReplicasImportEachVersionOnce(t *testing.T) {
	s := openShop(t)
	s.name(t)
	const orders = 520 // more than one batch
	for i := range orders {
		s.see(t, uuid.NewString(), "COS-"+strings.Repeat("0", i/10%3)+uuid.NewString()[:8], 1, int64(i), 0, func(o *importer.StoreOrder) { o.Number = strings.ToUpper(o.Number) })
	}
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			if err := s.svc.ImportStores(context.Background(), s.maint); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	s.run(t) // what a losing replica left
	for what, sql := range map[string]string{
		"records": `SELECT count(*) FROM orders WHERE tenant_id = $1`,
		"created": `SELECT sum(records_created) FROM imports WHERE tenant_id = $1`,
		"rows":    `SELECT sum(rows_total) FROM imports WHERE tenant_id = $1`,
		"settled": `SELECT count(*) FROM commerceos_order_versions WHERE tenant_id = $1 AND status = 'imported' AND payload IS NULL`,
		"tenders": `SELECT count(*) / 2 FROM order_tenders WHERE tenant_id = $1`,
	} {
		if n := count(t, s.admin, sql, s.tenant); n != orders {
			t.Errorf("%s = %d, want %d", what, n, orders)
		}
	}
}

func TestNothingElseWritesToTheStoresAccount(t *testing.T) {
	s := openShop(t)
	_, err := s.svc.Upload(context.Background(), s.writer, importer.UploadRequest{AccountID: s.source,
		ProfileID: "00000000-0000-7000-8000-0000000c0001", Body: strings.NewReader("x")})
	var invalid *importer.InvalidError
	if !errors.As(err, &invalid) || invalid.Code != "account_is_built_in" {
		t.Fatalf("upload: %v", err)
	}
	s.name(t)
	s.see(t, uuid.NewString(), "COS-1", 1, 0, 0)
	id, _ := s.one(t)
	for name, call := range map[string]func(context.Context, importer.Principal, string, string) (importer.Result, error){
		"confirm": s.svc.Confirm, "retry": s.svc.Retry, "reject": s.svc.Reject} {
		var conflict *importer.ConflictError
		if _, err := call(context.Background(), s.writer, id, uuid.NewString()); !errors.As(err, &conflict) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
