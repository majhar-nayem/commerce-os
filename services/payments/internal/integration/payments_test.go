//go:build integration

// Package integration runs the payments service against a real PostgreSQL with its migrations applied,
// as the runtime roles under forced row-level security, through the HTTP API, with a fake Stripe and a
// fake checkout. Run it with scripts/integration.sh, which starts the database and sets:
//
//	PAYMENTS_TEST_APP_URL    a login in app_rw
//	PAYMENTS_TEST_MAINT_URL  a login in svc_maintenance (the workers' lookups)
//	PAYMENTS_TEST_ADMIN_URL  the superuser, used only to seed replicas and to inspect
package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/checkout"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/commands"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/config"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/payments"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

const (
	serviceToken  = "integration-service-token-ABCDEFGHIJ"
	checkoutToken = "integration-checkout-token-0123456789"
)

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
	cfg.MaxConns = 12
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

// testLog sends the service's log to the test's output, and keeps it to look for secrets.
type testLog struct {
	t   *testing.T
	mu  sync.Mutex
	all strings.Builder
}

func (w *testLog) Write(b []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.all.Write(b)
	w.t.Log(strings.TrimSpace(string(b)))
	return len(b), nil
}

type fixture struct {
	t                         *testing.T
	admin                     *pgxpool.Pool
	svc                       *payments.Service
	srv, hooks                *httptest.Server
	dir                       string // webhook bodies
	stripe                    *fakeStripe
	checkout                  *fakeCheckout
	log                       *testLog
	tenant, merchant, account string
}

// setup makes a tenant with one merchant whose account captures "automatic"ally or "manual"ly.
func setup(t *testing.T, method string) *fixture {
	t.Helper()
	f := &fixture{t: t, admin: pool(t, "PAYMENTS_TEST_ADMIN_URL", ""), stripe: newStripe(t), checkout: newCheckout(t), log: &testLog{t: t},
		tenant: uuid.NewString(), merchant: uuid.NewString(), account: uuid.NewString(), dir: t.TempDir()}
	log := slog.New(slog.NewTextHandler(f.log, nil))
	files, err := objectstore.NewFS(f.dir)
	if err != nil {
		t.Fatal(err)
	}
	f.svc = payments.New(payments.Service{
		Store: store.New(pool(t, "PAYMENTS_TEST_APP_URL", "app_rw"), pool(t, "PAYMENTS_TEST_MAINT_URL", "svc_maintenance")),
		Accounts: map[string]payments.Account{f.account: {
			Account: config.Account{TenantID: f.tenant, MerchantID: f.merchant, AccountID: f.account, CaptureMethod: method},
			Provider: &provider.Stripe{BaseURL: f.stripe.srv.URL, Key: "sk_test_integration", WebhookSecret: webhookSecret,
				// Go resends an idempotent request when a reused connection breaks, which would hide a lost answer.
				HTTP: &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}},
		}},
		Checkout: &checkout.Client{URL: f.checkout.srv.URL, Token: checkoutToken, HTTP: f.checkout.srv.Client()},
		Webhooks: files, Timeout: 3 * time.Second, Log: log,
	})
	api := &httpapi.API{Service: f.svc, ServiceToken: serviceToken, Ready: f.svc.Store.Ping, Log: log}
	f.srv = httptest.NewServer(api.Handler())
	t.Cleanup(f.srv.Close)
	f.hooks = httptest.NewServer(api.WebhookHandler())
	t.Cleanup(f.hooks.Close)
	f.exec(`INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor,
		review_variance_threshold_minor, status, source_version, source_event_id)
		VALUES ($1, $2, 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, uuidv7())`, f.tenant, f.merchant)
	f.exec(`INSERT INTO replica_provider_accounts (tenant_id, id, merchant_id, provider, account_kind, currency, status, source_version, source_event_id)
		VALUES ($1, $2, $3, 'stripe', 'psp', NULL, 'active', 1, uuidv7())`, f.tenant, f.account, f.merchant)
	t.Cleanup(func() { // leave nothing due for the next test's workers
		for _, table := range []string{"captures", "refunds"} {
			_, _ = f.admin.Exec(context.Background(), `UPDATE `+table+` SET next_attempt_at = NULL WHERE tenant_id = $1`, f.tenant)
		}
		_, _ = f.admin.Exec(context.Background(), `UPDATE payment_intents SET next_check_at = NULL WHERE tenant_id = $1`, f.tenant)
	})
	return f
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.admin.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("%s: %v", strings.Join(strings.Fields(sql)[:3], " "), err)
	}
}

func value[T any](f *fixture, sql string, args ...any) (v T) {
	f.t.Helper()
	if err := f.admin.QueryRow(context.Background(), sql, args...).Scan(&v); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
	return v
}

func (f *fixture) events(typ string) int64 {
	f.t.Helper()
	return value[int64](f, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`, f.tenant, typ)
}

func (f *fixture) wantEvents(want map[string]int64) {
	f.t.Helper()
	for typ, n := range want {
		if got := f.events(typ); got != n {
			f.t.Errorf("%s: %d events, want %d", typ, got, n)
		}
	}
}

// tick makes everything of this tenant due and runs one worker pass.
func (f *fixture) tick() {
	f.t.Helper()
	for _, table := range []string{"captures", "refunds"} {
		f.exec(`UPDATE `+table+` SET next_attempt_at = now() WHERE tenant_id = $1 AND status IN ('requested', 'executing', 'outcome_unknown')`, f.tenant)
	}
	f.exec(`UPDATE payment_intents SET next_check_at = now() WHERE tenant_id = $1 AND next_check_at IS NOT NULL`, f.tenant)
	f.svc.Pass(context.Background())
}

type res struct {
	status int
	body   map[string]any
}

func (r res) str(k string) string { s, _ := r.body[k].(string); return s }

func (f *fixture) do(service, method, path string, body any, h map[string]string) res {
	f.t.Helper()
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case string:
		rd = strings.NewReader(b)
	default:
		raw, _ := json.Marshal(b)
		rd = bytes.NewReader(raw)
	}
	url := f.srv.URL
	if strings.HasPrefix(path, "/webhooks/") {
		url = f.hooks.URL
	}
	req, _ := http.NewRequest(method, url+path, rd)
	if service != "" {
		req.Header.Set("Authorization", "Bearer "+serviceToken)
		req.Header.Set("X-Tenant-Id", f.tenant)
		req.Header.Set("X-Caller-Service", service)
		req.Header.Set("X-Merchant-Id", f.merchant)
	}
	for k, v := range h {
		req.Header.Set(k, v)
	}
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer r.Body.Close()
	out := res{status: r.StatusCode, body: map[string]any{}}
	_ = json.NewDecoder(r.Body).Decode(&out.body)
	return out
}

func (f *fixture) want(r res, status int, field, val string) res {
	f.t.Helper()
	if r.status != status || r.str(field) != val {
		f.t.Fatalf("got %d %v, want %d with %s=%s", r.status, r.body, status, field, val)
	}
	return r
}

const base = "/internal/v1/payment-intents"

func (f *fixture) create(checkoutID, amount string) res {
	f.t.Helper()
	return f.do("checkout", "POST", base, map[string]any{"merchant_id": f.merchant, "currency": "BDT", "amount_minor": amount,
		"checkout_id": checkoutID, "metadata": map[string]string{"cos_checkout_id": checkoutID}},
		map[string]string{"Idempotency-Key": "checkout:" + checkoutID})
}

func (f *fixture) get(id string) res {
	f.t.Helper()
	return f.do("checkout", "GET", base+"/"+id, nil, nil)
}

func (f *fixture) cancel(id string) res {
	f.t.Helper()
	return f.do("checkout", "POST", base+"/"+id+"/cancel", map[string]string{"reason": "checkout_expired"}, nil)
}

func (f *fixture) providerID(id string) string {
	f.t.Helper()
	return value[string](f, `SELECT provider_intent_id FROM payment_intents WHERE id = $1`, id)
}

func (f *fixture) status(id string) string {
	f.t.Helper()
	return value[string](f, `SELECT status FROM payment_intents WHERE id = $1`, id)
}

// paid creates and pays a payment of 10,000 and lets the worker see it. With order, the order is linked.
func (f *fixture) paid(order bool) (id, checkoutID, orderID string) {
	f.t.Helper()
	checkoutID = uuid.NewString()
	if order {
		orderID = uuid.NewString()
		f.checkout.set(checkoutID, orderID)
	}
	id = f.create(checkoutID, "10000").str("id")
	f.stripe.pay(f.providerID(id))
	f.tick()
	return id, checkoutID, orderID
}

func (f *fixture) refund(id, source string, attempt int, amount string) res {
	f.t.Helper()
	return f.do("orders", "POST", base+"/"+id+"/refunds", map[string]any{"source_id": source, "attempt": attempt, "amount_minor": amount,
		"currency": "BDT", "reason_code": "return"}, nil)
}

func (f *fixture) capture(id, source string, attempt int, amount string, final bool) res {
	f.t.Helper()
	return f.do("orders", "POST", base+"/"+id+"/captures", map[string]any{"source_id": source, "attempt": attempt, "amount_minor": amount,
		"currency": "BDT", "final": final}, nil)
}

func (f *fixture) one(table, source, column string) string {
	f.t.Helper()
	return value[string](f, `SELECT coalesce(`+column+`::text, '') FROM `+table+` WHERE tenant_id = $1 AND source_id = $2 ORDER BY attempt DESC LIMIT 1`, f.tenant, source)
}

func TestAutomaticPayment(t *testing.T) {
	f := setup(t, "automatic")
	checkoutID, orderID := uuid.NewString(), uuid.NewString()
	first := f.want(f.create(checkoutID, "10000"), 201, "status", "requires_payment_method")
	id, pi := first.str("id"), f.providerID(first.str("id"))
	again := f.create(checkoutID, "10000")
	if again.str("id") != id || first.str("client_secret_ref") == "" || again.str("client_secret_ref") != first.str("client_secret_ref") {
		t.Fatalf("a replay must return the same payment and secret: %v", again.body)
	}
	if n := f.stripe.called("create"); n != 1 {
		t.Fatalf("%d creations at the provider", n)
	}
	f.want(f.create(checkoutID, "9999"), 422, "code", "idempotency_key_reused")
	if m := f.stripe.intent(pi).meta; m["cos_payment_intent_id"] != id || m["cos_checkout_id"] != checkoutID {
		t.Fatalf("metadata %v", m)
	}

	// Paid; the webhook only brings the retrieve forward (PAY-1).
	f.stripe.pay(pi)
	body, sig := event("evt_1", "charge.succeeded", pi, webhookSecret)
	for range 2 { // delivered twice
		if r := f.do("", "POST", "/webhooks/"+f.account, body, map[string]string{"Stripe-Signature": sig}); r.status != 200 {
			t.Fatalf("webhook: %d %v", r.status, r.body)
		}
	}
	if s := f.status(id); s != "created" {
		t.Fatalf("a webhook must not move the status itself: %s", s)
	}
	f.svc.Pass(context.Background())
	r := f.want(f.get(id), 200, "status", "captured")
	if r.str("amount_minor") != "10000" || r.str("client_secret_ref") != "" {
		t.Fatalf("captured view %v", r.body)
	}
	f.wantEvents(map[string]int64{payments.TypeIntentCreated: 1, payments.TypeCaptured: 1, payments.TypeAuthorised: 0})
	if n := value[int64](f, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND partition_key <> $2`, f.tenant, id); n != 0 {
		t.Errorf("%d events are not keyed by the payment", n)
	}
	if n := value[int64](f, `SELECT count(*) FROM provider_webhook_inbox WHERE tenant_id = $1 AND status = 'processed'`, f.tenant); n != 1 {
		t.Errorf("%d processed webhooks, want 1", n)
	}
	if f.checkout.nudges[checkoutID] != 1 {
		t.Errorf("checkout was nudged %d times", f.checkout.nudges[checkoutID])
	}

	// The order exists: the payment is linked and left alone from then on.
	f.checkout.set(checkoutID, orderID)
	f.tick()
	if got := value[string](f, `SELECT order_id::text FROM payment_intents WHERE id = $1 AND next_check_at IS NULL`, id); got != orderID {
		t.Fatalf("linked to %s", got)
	}
	f.want(f.cancel(id), 409, "code", "order_exists")

	// INV-PAY-3: the client secret is in no row, no stored webhook and no log line.
	stored := 0
	_ = filepath.WalkDir(f.dir, func(p string, d os.DirEntry, _ error) error {
		if raw, err := os.ReadFile(p); err == nil && !d.IsDir() {
			if stored++; bytes.Contains(raw, []byte("_secret_")) || !bytes.Contains(raw, []byte("evt_1")) {
				t.Errorf("stored webhook: %s", raw)
			}
		}
		return nil
	})
	if stored != 1 {
		t.Errorf("%d webhook bodies stored", stored)
	}
	for _, table := range []string{"payment_intents", "payment_attempts", "outbox_events", "provider_webhook_inbox"} {
		if n := value[int64](f, `SELECT count(*) FROM `+table+` x WHERE tenant_id = $1 AND x::text LIKE '%secret%'`, f.tenant); n != 0 {
			t.Errorf("%s holds a client secret", table)
		}
	}
	if strings.Contains(f.log.all.String(), "_secret_") || strings.Contains(f.log.all.String(), "sk_test") {
		t.Error("a secret was logged")
	}
}

func TestCreateWithUnknownOutcome(t *testing.T) {
	f := setup(t, "automatic")
	checkoutID := uuid.NewString()
	f.stripe.fault("create", drop)
	f.want(f.create(checkoutID, "500"), 503, "code", "provider_unavailable")
	r := f.want(f.create(checkoutID, "500"), 201, "status", "requires_payment_method")
	if len(f.stripe.intents) != 1 || r.str("client_secret_ref") == "" {
		t.Fatalf("%d intents at the provider", len(f.stripe.intents))
	}

	// A definite refusal is final, now and on every replay.
	refused := uuid.NewString()
	f.stripe.fault("create", declined)
	for range 2 {
		f.want(f.create(refused, "500"), 422, "code", "card_declined")
	}
	// Refused credentials and rate limits are our problem, not the shopper's: nothing is final.
	later := uuid.NewString()
	f.stripe.fault("create", badKey, limited)
	f.want(f.create(later, "500"), 503, "code", "provider_unavailable")
	f.want(f.create(later, "500"), 503, "code", "provider_unavailable")
	f.want(f.create(later, "500"), 201, "status", "requires_payment_method")

	// Cancelled while nobody knows whether it was created: final at once, and no secret is handed out after.
	lost := uuid.NewString()
	f.stripe.fault("create", crash)
	f.want(f.create(lost, "500"), 503, "code", "provider_unavailable")
	id := value[string](f, `SELECT id::text FROM payment_intents WHERE checkout_id = $1`, lost)
	f.want(f.cancel(id), 200, "status", "canceled")
	if r := f.create(lost, "500"); r.status != 422 || r.str("client_secret_ref") != "" {
		t.Fatalf("a cancelled payment was handed out: %v", r.body)
	}
	// Never answered for longer than the provider remembers the key: not sent again.
	old := uuid.NewString()
	f.stripe.fault("create", down)
	f.want(f.create(old, "500"), 503, "code", "provider_unavailable")
	f.exec(`UPDATE payment_intents SET created_at = now() - interval '21 hours' WHERE checkout_id = $1`, old)
	before := f.stripe.called("create")
	f.want(f.create(old, "500"), 422, "code", "creation_expired")
	if f.stripe.called("create") != before {
		t.Fatal("an expired key was used again")
	}
}

func TestConcurrentCreates(t *testing.T) {
	f := setup(t, "automatic")
	checkoutID := uuid.NewString()
	var wg sync.WaitGroup
	ids := make([]string, 12)
	for n := range ids {
		wg.Go(func() { ids[n] = f.create(checkoutID, "700").str("id") })
	}
	wg.Wait()
	for _, id := range ids {
		if id == "" || id != ids[0] {
			t.Fatalf("ids %v", ids)
		}
	}
	if len(f.stripe.intents) != 1 {
		t.Fatalf("%d intents at the provider", len(f.stripe.intents))
	}
	f.wantEvents(map[string]int64{payments.TypeIntentCreated: 1})
}

func TestDeclineThenSuccess(t *testing.T) {
	f := setup(t, "manual")
	id := f.create(uuid.NewString(), "10000").str("id")
	pi := f.providerID(id)
	f.stripe.change(pi, func(i *sIntent) { i.status = "requires_action" })
	f.want(f.get(id), 200, "status", "requires_action")
	f.stripe.change(pi, func(i *sIntent) { i.status, i.decline = "requires_payment_method", "insufficient_funds" })
	f.want(f.get(id), 200, "failure_code", "insufficient_funds")
	f.want(f.get(id), 200, "status", "requires_payment_method") // seen twice, announced once
	f.stripe.pay(pi)
	f.want(f.get(id), 200, "status", "authorised")
	f.wantEvents(map[string]int64{payments.TypeActionRequired: 1, payments.TypeFailed: 1, payments.TypeAuthorised: 1})

	// The provider is down: no answer is not the last answer.
	f.stripe.fault("retrieve", down)
	f.want(f.get(id), 503, "code", "provider_unavailable")
	// The authorisation runs out (INV-PAY-4).
	f.stripe.change(pi, func(i *sIntent) { i.status, i.reason, i.capturable = "canceled", "automatic", 0 })
	f.want(f.get(id), 200, "status", "canceled")
	if s := value[string](f, `SELECT status || ' ' || failure_code FROM payment_intents WHERE id = $1`, id); s != "failed authorisation_expired" {
		t.Fatalf("got %s", s)
	}
}

func TestMismatchedProviderObjectIsNotApplied(t *testing.T) {
	f := setup(t, "automatic")
	id := f.create(uuid.NewString(), "10000").str("id")
	f.stripe.pay(f.providerID(id))
	f.stripe.change(f.providerID(id), func(i *sIntent) { i.amount, i.received = 1, 1 })
	if r := f.get(id); r.status != 503 {
		t.Fatalf("got %d %v", r.status, r.body)
	}
	if s := f.status(id); s != "created" {
		t.Fatalf("status %s", s)
	}
}

func TestCancel(t *testing.T) {
	f := setup(t, "manual")
	unpaid := f.create(uuid.NewString(), "10000").str("id")
	f.want(f.cancel(unpaid), 200, "status", "canceled")
	f.want(f.cancel(unpaid), 200, "status", "canceled")

	// Authorised, and the provider's answer to the cancel is lost: not "canceled" until it is known.
	held := f.create(uuid.NewString(), "10000").str("id")
	f.stripe.pay(f.providerID(held))
	f.stripe.fault("cancel", drop)
	f.want(f.cancel(held), 503, "code", "provider_unavailable")
	f.tick()
	f.want(f.get(held), 200, "status", "canceled")
	if s := f.status(held); s != "voided" {
		t.Fatalf("status %s", s)
	}
	f.wantEvents(map[string]int64{payments.TypeVoided: 1})

	// The provider cannot cancel while it processes; a later try has a new key and goes through.
	busy := f.create(uuid.NewString(), "10000").str("id")
	f.stripe.change(f.providerID(busy), func(i *sIntent) { i.status = "processing" })
	f.want(f.cancel(busy), 503, "code", "provider_unavailable")
	f.stripe.change(f.providerID(busy), func(i *sIntent) { i.status = "requires_payment_method" })
	f.tick()
	f.want(f.get(busy), 200, "status", "canceled")
}

func TestCancelReturnsCapturedMoneyOnce(t *testing.T) {
	f := setup(t, "automatic")
	id := f.create(uuid.NewString(), "10000").str("id")
	pi := f.providerID(id)
	f.stripe.pay(pi)
	f.stripe.fault("refund", crash) // refunded, but answered with an error that the key will replay
	f.want(f.cancel(id), 200, "status", "canceled")
	if s := f.one("refunds", id, "status"); s != "outcome_unknown" {
		t.Fatalf("refund %s", s)
	}
	f.want(f.cancel(id), 200, "status", "canceled")
	f.tick()
	f.tick()
	if s := f.one("refunds", id, "status"); s != "succeeded" {
		t.Fatalf("refund %s", s)
	}
	if n := f.stripe.returned(pi); n != 10000 {
		t.Fatalf("returned %d", n)
	}
	f.wantEvents(map[string]int64{payments.TypeRefundSucceeded: 1})
	if n := value[int64](f, `SELECT refunded_minor FROM payment_intents WHERE id = $1`, id); n != 10000 {
		t.Fatalf("refunded_minor %d", n)
	}
}

// S9: the shopper paid and the browser closed; checkout decides what becomes of the money.
func TestOrphanedPayments(t *testing.T) {
	f := setup(t, "manual")
	id, checkoutID, _ := f.paid(false)
	for _, answer := range []string{"", "down"} { // still at work, or not answering: hands off
		f.checkout.set(checkoutID, answer)
		f.tick()
		if s := f.status(id); s != "authorised" {
			t.Fatalf("after %q: %s", answer, s)
		}
	}
	f.checkout.set(checkoutID, "none")
	f.tick()
	if s := f.status(id); s != "voided" {
		t.Fatalf("status %s", s)
	}
	f.wantEvents(map[string]int64{payments.TypeOrphaned: 1, payments.TypeVoided: 1})

	a := setup(t, "automatic")
	id, checkoutID, _ = a.paid(false)
	a.checkout.set(checkoutID, "none")
	a.stripe.fault("refund", declined)
	a.tick()
	a.tick()
	// The refund was declined: the payment is not "canceled", and a person must act.
	a.want(a.get(id), 200, "status", "captured")
	a.wantEvents(map[string]int64{payments.TypeOrphaned: 1, payments.TypeRefundFailed: 1})

	// Nobody ever paid: cancelled after two days, so an old tab cannot pay it.
	stale := f.create(uuid.NewString(), "10000").str("id")
	f.exec(`UPDATE payment_intents SET created_at = now() - interval '49 hours' WHERE id = $1`, stale)
	f.tick()
	if s := f.stripe.intent(f.providerID(stale)).status; s != "canceled" {
		t.Fatalf("abandoned payment is %s at the provider", s)
	}
}

func TestCapturePerShipment(t *testing.T) {
	f := setup(t, "manual")
	id, _, _ := f.paid(true)
	pi := f.providerID(id)
	a, b, c := uuid.NewString(), uuid.NewString(), uuid.NewString()
	f.want(f.capture(id, a, 1, "3000", false), 202, "status", "requested")
	f.want(f.capture(id, a, 1, "3000", false), 202, "status", "requested") // the same shipment
	f.want(f.capture(id, a, 1, "2000", false), 409, "code", "source_reused")
	f.want(f.capture(id, b, 1, "4000", false), 202, "status", "requested")
	f.want(f.capture(id, c, 1, "3001", true), 422, "code", "exceeds_authorised")
	f.stripe.fault("capture", crash) // the first is captured, and answered with an error
	for range 4 {
		f.tick()
	}
	if s := f.one("captures", a, "status") + " " + f.one("captures", b, "status"); s != "succeeded succeeded" {
		t.Fatalf("captures %s", s)
	}
	if n := f.stripe.intent(pi).received; n != 7000 || f.status(id) != "partially_captured" {
		t.Fatalf("captured %d at the provider, %s here", n, f.status(id))
	}
	f.want(f.capture(id, c, 1, "2000", true), 202, "status", "requested") // the rest is released
	f.tick()
	if s := f.status(id); s != "closed" {
		t.Fatalf("status %s", s)
	}
	f.wantEvents(map[string]int64{payments.TypeCaptured: 3, payments.TypeCaptureFailed: 0, payments.TypeVoided: 1})
	f.want(f.capture(id, uuid.NewString(), 1, "1000", true), 409, "code", "not_capturable")
	if n := value[int64](f, `SELECT captured_minor FROM payment_intents WHERE id = $1`, id); n != 9000 {
		t.Fatalf("captured_minor %d", n)
	}
}

func TestDeclinedCaptureCanBeTriedAgain(t *testing.T) {
	f := setup(t, "manual")
	id, _, _ := f.paid(true)
	src := uuid.NewString()
	f.want(f.capture(id, src, 1, "10001", true), 422, "code", "exceeds_authorised") // refused: no row, yet attempt 1 is spent
	f.want(f.capture(id, src, 2, "10000", true), 202, "status", "requested")
	f.want(f.capture(id, src, 3, "10000", true), 409, "code", "capture_in_progress")
	f.stripe.fault("capture", limited, declined) // a rate limit is not a decline
	f.tick()
	if s := f.one("captures", src, "status"); s != "executing" {
		t.Fatalf("after a rate limit: %s", s)
	}
	f.tick()
	if s := f.one("captures", src, "status"); s != "failed" {
		t.Fatalf("after a decline: %s", s)
	}
	f.want(f.capture(id, src, 1, "10000", true), 409, "code", "attempt_out_of_order")
	f.want(f.capture(id, src, 3, "10000", true), 202, "status", "requested")
	f.tick()
	if s := f.status(id); s != "captured" {
		t.Fatalf("status %s", s)
	}
	f.wantEvents(map[string]int64{payments.TypeCaptureFailed: 1, payments.TypeCaptured: 1})
}

func TestRefunds(t *testing.T) {
	f := setup(t, "automatic")
	id, _, _ := f.paid(true)
	pi := f.providerID(id)

	// S3: an unknown outcome blocks another attempt, and is settled by looking.
	src := uuid.NewString()
	f.want(f.refund(id, src, 1, "4000"), 202, "status", "requested")
	f.stripe.fault("refund", down, drop)
	f.tick()
	if s := f.one("refunds", src, "status"); s != "outcome_unknown" {
		t.Fatalf("refund %s", s)
	}
	f.want(f.refund(id, src, 2, "4000"), 409, "code", "refund_in_progress")
	f.tick() // sent again under the same key; the answer is lost
	f.tick() // found
	if s := f.one("refunds", src, "status"); s != "succeeded" || f.stripe.returned(pi) != 4000 {
		t.Fatalf("refund %s, returned %d", s, f.stripe.returned(pi))
	}
	f.want(f.refund(id, src, 1, "4000"), 202, "status", "succeeded")
	f.want(f.refund(id, src, 1, "5000"), 409, "code", "source_reused")
	f.want(f.refund(id, uuid.NewString(), 1, "6001"), 422, "code", "exceeds_captured")

	// A decline allows the next attempt.
	src = uuid.NewString()
	f.refund(id, src, 1, "1000")
	f.stripe.fault("refund", declined)
	f.tick()
	f.want(f.refund(id, src, 1, "1000"), 202, "status", "failed")
	f.want(f.refund(id, src, 2, "1000"), 202, "status", "requested")
	f.tick()

	// A refund the provider accepts and finishes later.
	src = uuid.NewString()
	f.stripe.refundStatus = "pending"
	f.refund(id, src, 1, "2000")
	f.tick()
	if s := f.one("refunds", src, "status"); s != "executing" {
		t.Fatalf("pending refund %s", s)
	}
	f.stripe.mu.Lock()
	f.stripe.refunds[len(f.stripe.refunds)-1].status = "succeeded"
	f.stripe.mu.Unlock()
	body, sig := event("evt_r", "charge.refund.updated", pi, webhookSecret)
	f.do("", "POST", "/webhooks/"+f.account, body, map[string]string{"Stripe-Signature": sig})
	f.svc.Pass(context.Background())
	if s := f.one("refunds", src, "status"); s != "succeeded" {
		t.Fatalf("finished refund %s", s)
	}
	f.wantEvents(map[string]int64{payments.TypeRefundSucceeded: 3, payments.TypeRefundFailed: 1, payments.TypeRefundUnknown: 0})
	if n := value[int64](f, `SELECT refunded_minor FROM payment_intents WHERE id = $1`, id); n != 7000 || f.stripe.returned(pi) != 7000 {
		t.Fatalf("refunded %d here, %d at the provider", n, f.stripe.returned(pi))
	}
	acts := f.do("support", "GET", base+"/"+id+"/activity", nil, nil)
	if l, _ := acts.body["refunds"].([]any); len(l) != 4 {
		t.Fatalf("activity %v", acts.body)
	}
}

func TestUnknownRefundReachesAPersonOnce(t *testing.T) {
	f := setup(t, "automatic")
	id, _, _ := f.paid(true)
	src := uuid.NewString()
	f.refund(id, src, 1, "4000")
	for range 12 {
		f.stripe.fault("refund", down)
		f.tick()
	}
	f.wantEvents(map[string]int64{payments.TypeRefundUnknown: 1, payments.TypeRefundFailed: 0})
	// Past the key's life it is only looked up, never sent again.
	f.exec(`UPDATE refunds SET first_sent_at = now() - interval '21 hours' WHERE source_id = $1`, src)
	before := f.stripe.called("refund")
	f.tick()
	if f.stripe.called("refund") != before || f.one("refunds", src, "last_error_code") != "key_expired" {
		t.Fatalf("sent again after the key expired (%s)", f.one("refunds", src, "last_error_code"))
	}
	// A day later the provider still shows no trace of it: it never happened, and may be tried again.
	f.exec(`UPDATE refunds SET first_sent_at = now() - interval '25 hours' WHERE source_id = $1`, src)
	f.tick()
	f.want(f.refund(id, src, 1, "4000"), 202, "failure_code", "never_executed")
	f.want(f.refund(id, src, 2, "4000"), 202, "status", "requested")
	f.tick()
	if n := f.stripe.returned(f.providerID(id)); n != 4000 {
		t.Fatalf("returned %d", n)
	}
}

func TestConcurrentRefundsAndWorkers(t *testing.T) {
	f := setup(t, "automatic")
	id, _, _ := f.paid(true)
	var wg sync.WaitGroup
	codes := make([]int, 20)
	for n := range codes {
		wg.Go(func() { codes[n] = f.refund(id, uuid.NewString(), 1, "1500").status })
	}
	wg.Wait()
	accepted := 0
	for _, c := range codes {
		if c == 202 {
			accepted++
		}
	}
	if accepted != 6 {
		t.Fatalf("%d refunds of 1,500 accepted on 10,000: %v", accepted, codes)
	}
	for range 4 {
		wg.Go(func() { f.svc.Pass(context.Background()) })
	}
	wg.Wait()
	f.tick()
	if n := f.stripe.returned(f.providerID(id)); n != 9000 || f.stripe.called("refund") != 6 {
		t.Fatalf("returned %d in %d calls", n, f.stripe.called("refund"))
	}
	f.wantEvents(map[string]int64{payments.TypeRefundSucceeded: 6})
}

func TestVoidForAnOrder(t *testing.T) {
	f := setup(t, "manual")
	id, _, orderID := f.paid(true)
	void := func(id, order string) res {
		return f.do("orders", "POST", base+"/"+id+"/void", map[string]string{"reason_code": "order_cancelled", "order_id": order}, nil)
	}
	f.want(void(id, uuid.NewString()), 409, "code", "order_mismatch")
	// A capture on its way is finished first; then what is left is released.
	src := uuid.NewString()
	f.capture(id, src, 1, "4000", false)
	if r := void(id, orderID); r.status != 202 {
		t.Fatalf("void: %d %v", r.status, r.body)
	}
	f.want(f.capture(id, uuid.NewString(), 1, "1000", false), 409, "code", "not_capturable")
	for range 3 {
		f.tick()
	}
	if s := f.status(id); s != "closed" || f.stripe.intent(f.providerID(id)).received != 4000 {
		t.Fatalf("status %s", s)
	}
	if f.stripe.called("refund") != 0 {
		t.Fatal("the shipped parcel's money must stay: the order decides about it")
	}
	f.wantEvents(map[string]int64{payments.TypeVoided: 1}) // the order hears that the rest was released
	f.want(void(id, orderID), 409, "code", "already_captured")
}

func TestWebhookRefusals(t *testing.T) {
	f := setup(t, "automatic")
	id := f.create(uuid.NewString(), "10000").str("id")
	pi := f.providerID(id)
	send := func(account, body, sig string) int {
		return f.do("", "POST", "/webhooks/"+account, body, map[string]string{"Stripe-Signature": sig}).status
	}
	forged, sig := event("evt_x", "charge.succeeded", pi, "whsec_wrong")
	if got := send(f.account, forged, sig); got != 400 {
		t.Errorf("forged: %d", got)
	}
	if got := send(uuid.NewString(), forged, sig); got != 404 {
		t.Errorf("unknown account: %d", got)
	}
	if n := value[int64](f, `SELECT count(*) FROM provider_webhook_inbox WHERE tenant_id = $1`, f.tenant); n != 0 {
		t.Errorf("%d refused webhooks recorded", n)
	}
	dispute, sig := event("evt_d", "charge.dispute.created", pi, webhookSecret)
	if got := send(f.account, dispute, sig); got != 200 {
		t.Errorf("dispute: %d", got)
	}
	if s := value[string](f, `SELECT status FROM provider_webhook_inbox WHERE tenant_id = $1`, f.tenant); s != "ignored" {
		t.Errorf("dispute was %s", s)
	}
}

func TestCommands(t *testing.T) {
	f := setup(t, "automatic")
	id, _, _ := f.paid(true)
	ctx := context.Background()
	cmd := func(merchant, source, amount string) commands.Command {
		n := map[string]int64{"4000": 4000, "20000": 20000}[amount]
		return commands.Command{ID: uuid.NewString(), TenantID: f.tenant, CorrelationID: uuid.NewString(), Type: commands.TypeRefund,
			Ask: payments.Ask{Requester: "exceptions", MerchantID: merchant, IntentID: id, SourceID: source, Attempt: 1, Amount: n, Currency: "BDT", Reason: "missing_refund"}}
	}
	handle := func(c commands.Command) {
		t.Helper()
		if err := commands.Handle(ctx, f.svc, c); err != nil {
			t.Fatal(err)
		}
	}
	ok := cmd(f.merchant, uuid.NewString(), "4000")
	for range 3 { // redelivered
		handle(ok)
		f.tick()
	}
	f.wantEvents(map[string]int64{payments.TypeRefundSucceeded: 1, payments.TypeRefundFailed: 0})
	tooMuch := cmd(f.merchant, uuid.NewString(), "20000")
	handle(tooMuch)
	handle(tooMuch)
	f.wantEvents(map[string]int64{payments.TypeRefundFailed: 1})
	handle(cmd(uuid.NewString(), uuid.NewString(), "4000")) // another merchant's payment
	f.wantEvents(map[string]int64{payments.TypeRefundFailed: 2})
	// The first request succeeded: "failed" must not be said about its source and attempt.
	reused := cmd(f.merchant, ok.Ask.SourceID, "20000")
	handle(reused)
	f.wantEvents(map[string]int64{payments.TypeRefundFailed: 2, payments.TypeRefundSucceeded: 1})
	// Malformed ones are refused too: none of them may be retried forever, and free text is not repeated.
	for name, change := range map[string]func(*payments.Ask){
		"free text":     func(a *payments.Ask) { a.Reason = "jane@example.com asked" },
		"a NUL":         func(a *payments.Ask) { a.IntentID = "x\x00" },
		"a huge amount": func(a *payments.Ask) { a.Amount = 1<<63 - 1 },
		"no currency":   func(a *payments.Ask) { a.Currency = "\x00" },
	} {
		for _, typ := range []string{commands.TypeRefund, commands.TypeCapture, commands.TypeVoid} {
			c := cmd(f.merchant, uuid.NewString(), "4000")
			c.Type = typ
			change(&c.Ask)
			if err := commands.Handle(ctx, f.svc, c); err != nil {
				t.Errorf("%s, %s: %v", name, typ, err)
			}
		}
	}
	if n := value[int64](f, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND position('jane'::bytea IN payload) > 0`, f.tenant); n != 0 {
		t.Error("free text reached an event")
	}
	if n := f.stripe.returned(f.providerID(id)); n != 4000 {
		t.Fatalf("returned %d", n)
	}
}

// A request that waited for days without being sent is still sent: the key's life starts at the first send.
func TestRequestsHeldUpForDays(t *testing.T) {
	f := setup(t, "automatic")
	id, _, _ := f.paid(true)
	src := uuid.NewString()
	f.refund(id, src, 1, "4000")
	f.stripe.fault("refund", badKey, limited)
	f.tick()
	f.tick()
	f.exec(`UPDATE refunds SET requested_at = now() - interval '3 days' WHERE source_id = $1`, src)
	f.tick()
	if s := f.one("refunds", src, "status"); s != "succeeded" {
		t.Fatalf("refund %s", s)
	}
}

func TestCaptureRetriedAfterThePaymentEnded(t *testing.T) {
	f := setup(t, "manual")
	id, _, _ := f.paid(true)
	a, b := uuid.NewString(), uuid.NewString()
	f.capture(id, a, 1, "4000", false)
	f.tick()
	f.capture(id, b, 1, "3000", false)
	f.stripe.fault("capture", down)
	f.tick()
	if s := f.one("captures", b, "status"); s != "outcome_unknown" {
		t.Fatalf("capture %s", s)
	}
	f.stripe.change(f.providerID(id), func(i *sIntent) { i.status, i.capturable, i.reason = "canceled", 0, "automatic" })
	f.tick()
	if s := f.one("captures", b, "status || ' ' || last_error_code"); s != "failed payment_ended" {
		t.Fatalf("capture %s", s)
	}
	f.wantEvents(map[string]int64{payments.TypeCaptureFailed: 1, payments.TypeVoided: 1, payments.TypeCaptured: 1})
}

// Exceptions refunded the money before the checkout gave up: it is back, whoever asked.
func TestCancelCountsEveryRefund(t *testing.T) {
	f := setup(t, "automatic")
	byExceptions := func(id, amount string) string {
		src := uuid.NewString()
		f.want(f.do("exceptions", "POST", base+"/"+id+"/refunds", map[string]any{"source_id": src, "attempt": 1, "amount_minor": amount,
			"currency": "BDT", "reason_code": "missing_refund"}, nil), 202, "status", "requested")
		return src
	}
	id, _, _ := f.paid(false)
	byExceptions(id, "10000")
	f.want(f.cancel(id), 200, "status", "canceled")
	f.tick()
	f.want(f.cancel(id), 200, "status", "canceled")
	if n := f.stripe.returned(f.providerID(id)); n != 10000 {
		t.Fatalf("returned %d", n)
	}

	// Theirs is declined after the cancel counted on it: payments returns the money itself.
	id, _, _ = f.paid(false)
	byExceptions(id, "10000")
	f.stripe.fault("refund", declined)
	f.want(f.cancel(id), 200, "status", "canceled")
	f.tick()
	f.tick()
	f.tick()
	if n := f.stripe.returned(f.providerID(id)); n != 10000 {
		t.Fatalf("returned %d after a declined refund", n)
	}
	f.want(f.get(id), 200, "status", "canceled")
}

// The process died after the cancel was recorded and before anything was refunded.
func TestCancelIsFinishedByTheWorker(t *testing.T) {
	f := setup(t, "automatic")
	id, _, _ := f.paid(false)
	f.exec(`UPDATE payment_intents SET cancel_requested_at = now(), cancel_reason = 'checkout_expired' WHERE id = $1`, id)
	f.want(f.get(id), 200, "status", "captured") // not returned yet, and not said to be
	f.tick()
	f.tick()
	if n := f.stripe.returned(f.providerID(id)); n != 10000 {
		t.Fatalf("returned %d", n)
	}
}

func TestStaleAnswerDoesNotOverwrite(t *testing.T) {
	f := setup(t, "manual")
	id := f.create(uuid.NewString(), "10000").str("id")
	pi := f.providerID(id)
	f.stripe.change(pi, func(i *sIntent) { i.status, i.decline = "requires_payment_method", "insufficient_funds" })
	arrived, release := f.stripe.hold("retrieve") // this answer is on its way for a while
	done := make(chan struct{})
	go func() { f.get(id); close(done) }()
	<-arrived
	f.stripe.change(pi, func(i *sIntent) { i.status, i.decline = "requires_action", "" })
	f.want(f.get(id), 200, "status", "requires_action")
	close(release)
	<-done
	if s := value[string](f, `SELECT provider_status FROM payment_intents WHERE id = $1`, id); s != "requires_action" {
		t.Fatalf("an old answer overwrote a newer one: %s", s)
	}
	f.wantEvents(map[string]int64{payments.TypeFailed: 0})
}

func TestWebhooksWorkersAndRequestsAtOnce(t *testing.T) {
	f := setup(t, "automatic")
	f.stripe.refundStatus = "pending"
	id, _, _ := f.paid(true)
	pi := f.providerID(id)
	srcs := make([]string, 5)
	for n := range srcs {
		srcs[n] = uuid.NewString()
		f.refund(id, srcs[n], 1, "2000")
	}
	f.tick()
	var wg sync.WaitGroup
	for n := range 40 {
		wg.Go(func() {
			body, sig := event("evt_"+uuid.NewString(), "charge.refund.updated", pi, webhookSecret)
			if r := f.do("", "POST", "/webhooks/"+f.account, body, map[string]string{"Stripe-Signature": sig}); r.status != 200 && r.str("code") != "busy" {
				t.Errorf("webhook %d: %d %v", n, r.status, r.body)
			}
		})
		if n%4 == 0 {
			wg.Go(func() { f.svc.Pass(context.Background()) })
			wg.Go(func() { f.refund(id, srcs[n%5], 1, "2000") })
		}
	}
	wg.Wait()
	f.stripe.mu.Lock()
	for _, r := range f.stripe.refunds {
		r.status = "succeeded"
	}
	f.stripe.mu.Unlock()
	f.tick()
	f.tick()
	if strings.Contains(f.log.all.String(), "40P01") {
		t.Error("deadlock")
	}
	if n := value[int64](f, `SELECT refunded_minor FROM payment_intents WHERE id = $1`, id); n != 10000 || f.stripe.called("refund") != 5 {
		t.Fatalf("refunded %d in %d calls", n, f.stripe.called("refund"))
	}
}

// Two workers on one refund: the first was told "not executed" after the second had sent it. The refund
// still counts as sent, so it is looked up even after the provider has forgotten the key.
func TestALapsedClaimDoesNotHideASentRefund(t *testing.T) {
	f := setup(t, "automatic")
	id, _, _ := f.paid(true)
	src := uuid.NewString()
	due := func() { f.exec(`UPDATE refunds SET next_attempt_at = now() WHERE source_id = $1`, src) }
	f.refund(id, src, 1, "4000")
	f.stripe.fault("refund", limited, drop)
	arrived, release := f.stripe.hold("refund")
	done := make(chan struct{})
	go func() { f.svc.Pass(context.Background()); close(done) }()
	<-arrived
	due()
	f.svc.Pass(context.Background())
	close(release)
	<-done
	f.stripe.mu.Lock()
	clear(f.stripe.replies)
	f.stripe.mu.Unlock()
	due()
	f.svc.Pass(context.Background())
	if n := f.stripe.returned(f.providerID(id)); n != 4000 || f.one("refunds", src, "status") != "succeeded" {
		t.Fatalf("returned %d, refund %s", n, f.one("refunds", src, "status"))
	}
}

// The orphan refund covered what another refund did not; then that one failed.
func TestOrphanRefundIsToppedUp(t *testing.T) {
	f := setup(t, "automatic")
	id, _, _ := f.paid(false)
	f.stripe.refundStatus = "pending"
	f.want(f.do("exceptions", "POST", base+"/"+id+"/refunds", map[string]any{"source_id": uuid.NewString(), "attempt": 1,
		"amount_minor": "4000", "currency": "BDT", "reason_code": "missing_refund"}, nil), 202, "status", "requested")
	f.tick()
	f.stripe.mu.Lock()
	f.stripe.refundStatus = "succeeded"
	f.stripe.mu.Unlock()
	f.want(f.cancel(id), 200, "status", "canceled")
	f.stripe.mu.Lock()
	for _, r := range f.stripe.refunds {
		if r.amount == 4000 {
			r.status = "failed"
		}
	}
	f.stripe.mu.Unlock()
	for range 4 {
		f.tick()
	}
	if n := f.stripe.returned(f.providerID(id)); n != 10000 {
		t.Fatalf("returned %d", n)
	}
	f.want(f.get(id), 200, "status", "canceled")
}

// A webhook touches the row while an answer is on its way; that alone does not make the answer old.
func TestAWebhookDoesNotDiscardAnAnswer(t *testing.T) {
	f := setup(t, "manual")
	id := f.create(uuid.NewString(), "10000").str("id")
	pi := f.providerID(id)
	f.stripe.change(pi, func(i *sIntent) { i.status = "processing" })
	arrived, release := f.stripe.hold("retrieve")
	done := make(chan res)
	go func() { done <- f.get(id) }()
	<-arrived
	body, sig := event("evt_"+uuid.NewString(), "payment_intent.processing", pi, webhookSecret)
	f.do("", "POST", "/webhooks/"+f.account, body, map[string]string{"Stripe-Signature": sig})
	close(release)
	f.want(<-done, 200, "status", "processing")
}

func TestAccess(t *testing.T) {
	f := setup(t, "automatic")
	id := f.create(uuid.NewString(), "10000").str("id")
	path := base + "/" + id
	f.want(f.do("", "GET", path, nil, nil), 401, "code", "unauthenticated")
	f.want(f.do("checkout", "GET", path, nil, map[string]string{"Authorization": "Bearer wrong"}), 401, "code", "unauthenticated")
	f.want(f.do("pricing", "GET", path, nil, nil), 403, "code", "forbidden")
	f.want(f.do("exceptions", "POST", path+"/captures", map[string]any{}, nil), 403, "code", "forbidden")
	f.want(f.do("orders", "POST", path+"/cancel", map[string]any{}, nil), 403, "code", "forbidden")
	f.want(f.do("checkout", "GET", path, nil, map[string]string{"X-Tenant-Id": uuid.NewString()}), 404, "code", "not_found")
	f.want(f.do("support", "GET", path, nil, map[string]string{"X-Merchant-Id": uuid.NewString()}), 404, "code", "not_found")
	f.want(f.do("support", "GET", path+"/activity", nil, map[string]string{"X-Merchant-Id": uuid.NewString()}), 404, "code", "not_found")
	f.want(f.do("support", "GET", path, nil, map[string]string{"X-Merchant-Id": ""}), 400, "code", "invalid_request")
	// ai reads for a person whose right it has checked, and can do nothing else.
	for _, p := range []string{path, path + "/activity"} {
		f.want(f.do("ai", "GET", p, nil, nil), 200, "code", "")
		f.want(f.do("ai", "GET", p, nil, map[string]string{"X-Merchant-Id": uuid.NewString()}), 404, "code", "not_found")
		f.want(f.do("ai", "GET", p, nil, map[string]string{"X-Merchant-Id": ""}), 400, "code", "invalid_request")
	}
	for _, p := range []string{"/captures", "/refunds", "/void", "/cancel"} {
		f.want(f.do("ai", "POST", path+p, map[string]any{}, nil), 403, "code", "forbidden")
	}
	if r, err := http.Get(f.hooks.URL + path); err != nil || r.StatusCode != 404 {
		t.Errorf("the webhook port serves an internal route: %v %v", r, err)
	}
	f.want(f.refund(id, "x", 1, "100"), 400, "code", "invalid_request")
	f.want(f.refund(id, uuid.NewString(), 1, "-5"), 400, "code", "invalid_request")
	f.want(f.create(uuid.NewString(), "1.5"), 400, "code", "invalid_request")
	f.exec(`UPDATE replica_provider_accounts SET status = 'disabled' WHERE id = $1`, f.account)
	f.want(f.create(uuid.NewString(), "100"), 422, "code", "no_payment_account")
}
