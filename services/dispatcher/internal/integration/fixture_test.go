//go:build integration

package integration

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	ordersv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/orders/v1"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/events"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/orders"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/platform"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/seal"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/webhooks"
)

const (
	gatewayToken = "integration-gateway-token-0123456789"
	ordersToken  = "integration-orders-token-ABCDEFGHIJ"
	accountToken = "integration-account-token-KLMNOPQRS"
	placedType   = "commerceos.orders.order.placed.v1"
)

// testLog sends the service's log to the test's output, shown when a test fails.
type testLog struct{ t *testing.T }

func (w testLog) Write(b []byte) (int, error) {
	w.t.Log(strings.TrimSpace(string(b)))
	return len(b), nil
}

// hit is one request a receiver got.
type hit struct {
	path, id, timestamp, signature string
	body                           []byte
}

// receiver is a merchant's server.
type receiver struct {
	srv    *httptest.Server
	roots  *x509.CertPool
	mu     sync.Mutex
	hits   []hit
	status map[string]int // by path; 0: 200, -1: never answers, -2: 200 after a second
}

func newReceiver(t *testing.T) *receiver {
	r := &receiver{status: map[string]int{}, roots: x509.NewCertPool()}
	r.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		raw, _ := io.ReadAll(q.Body)
		r.mu.Lock()
		r.hits = append(r.hits, hit{q.URL.Path, q.Header.Get("webhook-id"), q.Header.Get("webhook-timestamp"), q.Header.Get("webhook-signature"), raw})
		status := r.status[q.URL.Path]
		r.mu.Unlock()
		switch status {
		case 0:
		case -1:
			<-q.Context().Done()
		case -2:
			time.Sleep(time.Second)
		default:
			w.WriteHeader(status)
		}
	}))
	t.Cleanup(r.srv.Close)
	r.roots.AddCert(r.srv.Certificate())
	return r
}

func (r *receiver) answer(path string, status int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.status[path] = status
}

func (r *receiver) got(path string) []hit {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []hit
	for _, h := range r.hits {
		if h.path == path {
			out = append(out, h)
		}
	}
	return out
}

// fakeOrders answers as orders' internal API does (services/orders/src/http/controllers.ts).
type fakeOrders struct {
	mu     sync.Mutex
	down   bool
	orders map[string]map[string]any // by tenant/merchant/id
	people map[string]map[string]any
}

func (o *fakeOrders) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.down {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	if r.Header.Get("Authorization") != "Bearer "+ordersToken || r.Header.Get("X-Caller-Service") != "dispatcher" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	id, contact := strings.CutSuffix(strings.TrimPrefix(r.URL.Path, "/internal/v1/orders/"), "/contact")
	key := r.Header.Get("X-Tenant-Id") + "/" + r.Header.Get("X-Merchant-Id") + "/" + id
	from := o.orders
	if contact {
		from = o.people
	}
	body, ok := from[key]
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	_ = json.NewEncoder(w).Encode(body)
}

// fakePlatform answers as platform's internal API does (services/platform/src/http/controllers.ts).
type fakePlatform struct {
	mu      sync.Mutex
	down    bool
	letters map[string]map[string]any // by tenant/merchant/link; one that is not there is over
}

func (p *fakePlatform) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.down {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	if r.Header.Get("Authorization") != "Bearer "+accountToken {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	body, ok := p.letters[r.Header.Get("X-Tenant-Id")+"/"+r.Header.Get("X-Merchant-Id")+"/"+strings.TrimPrefix(r.URL.Path, "/internal/v1/customer-links/")]
	if !ok {
		w.WriteHeader(http.StatusGone)
		return
	}
	_ = json.NewEncoder(w).Encode(body)
}

// carrier is a mail provider that delivers nothing and answers what a test wants.
type carrier struct {
	mu         sync.Mutex
	sent       []provider.Message
	answers    []error // for the next sends, then nil
	idempotent bool
}

func (*carrier) Name() string       { return "fake" }
func (*carrier) Channel() string    { return "email" }
func (c *carrier) Idempotent() bool { return c.idempotent }
func (c *carrier) Send(_ context.Context, m provider.Message) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sent = append(c.sent, m)
	if len(c.answers) > 0 {
		err := c.answers[0]
		c.answers = c.answers[1:]
		if err != nil {
			return "", err
		}
	}
	return "fake-" + m.ID, nil
}

func (c *carrier) to(address string) []provider.Message {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []provider.Message
	for _, m := range c.sent {
		if m.To == address {
			out = append(out, m)
		}
	}
	return out
}

type principal struct{ typ, id string }

type fixture struct {
	t                       *testing.T
	ctx                     context.Context
	admin                   *pgxpool.Pool
	st                      *store.Store
	log                     *slog.Logger
	keys                    seal.Keys
	srv                     *httptest.Server
	hook                    *receiver
	hooks                   *webhooks.Worker
	mails                   *messages.Worker
	carrier                 *carrier
	orders                  *fakeOrders
	platform                *fakePlatform
	consumer                *events.Consumer
	tenant, merchant, other string
	// admin of the merchant, of the whole tenant and of the other merchant; one who may only look; a key
	// with the admin's role; somebody with a role elsewhere in the tenant.
	boss, owner, rival, viewer, apiKey, stranger principal
}

func setup(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{t: t, ctx: context.Background(), admin: pool(t, "DISPATCHER_TEST_ADMIN_URL", ""),
		log: slog.New(slog.NewTextHandler(testLog{t}, nil)), tenant: uuid.NewString(), merchant: uuid.NewString(), other: uuid.NewString(),
		boss: principal{"user", uuid.NewString()}, owner: principal{"user", uuid.NewString()}, rival: principal{"user", uuid.NewString()},
		viewer: principal{"user", uuid.NewString()}, apiKey: principal{"api_key", uuid.NewString()}, stranger: principal{"user", uuid.NewString()},
		carrier: &carrier{}, orders: &fakeOrders{orders: map[string]map[string]any{}, people: map[string]map[string]any{}},
		platform: &fakePlatform{letters: map[string]map[string]any{}}}
	f.st = store.New(pool(t, "DISPATCHER_TEST_APP_URL", "app_rw"), pool(t, "DISPATCHER_TEST_MAINT_URL", "svc_maintenance"))
	if _, err := f.st.EnsurePartitions(f.ctx); err != nil {
		t.Fatal(err)
	}
	// Work other tests left behind is not this one's.
	f.replica(`UPDATE webhook_endpoints SET status = 'paused' WHERE status = 'active'`)
	f.replica(`UPDATE customer_messages SET next_attempt_at = now() + interval '1 year' WHERE status IN ('pending', 'failed', 'sending')`)

	key := []byte("synthetic-key-for-tests-32-bytes")
	var err error
	if f.keys, err = seal.Parse("k1=" + base64.StdEncoding.EncodeToString(key)); err != nil {
		t.Fatal(err)
	}
	f.hook = newReceiver(t)
	f.hooks = f.worker(webhooks.Guard{AllowPrivate: true}, 2*time.Second)
	ordersSrv := httptest.NewServer(f.orders)
	t.Cleanup(ordersSrv.Close)
	platformSrv := httptest.NewServer(f.platform)
	t.Cleanup(platformSrv.Close)
	f.mails = &messages.Worker{Store: f.st, Providers: map[string]provider.MessageProvider{"email": f.carrier}, AddressKey: key, Log: f.log,
		Orders:   &orders.Client{URL: ordersSrv.URL, Token: ordersToken, HTTP: ordersSrv.Client()},
		Accounts: &platform.Client{URL: platformSrv.URL, Token: accountToken, HTTP: platformSrv.Client()}}
	msgs := &messages.Service{Channels: []string{"email"}, Locale: "en"}
	f.consumer = &events.Consumer{Store: f.st, Messages: msgs, MaxAge: 72 * time.Hour, Log: f.log}
	api := &httpapi.API{Store: f.st, Webhooks: &webhooks.Service{Keys: f.keys, Guard: webhooks.Guard{AllowPrivate: true}, Types: events.Types()},
		Messages: msgs, GatewayToken: gatewayToken, Ready: f.st.Ping, Log: f.log}
	f.srv = httptest.NewServer(api.Handler())
	t.Cleanup(f.srv.Close)

	for _, m := range []string{f.merchant, f.other} {
		f.exec(`INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor,
			review_variance_threshold_minor, status, source_version, source_event_id)
			VALUES ($1, $2, 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, uuidv7())`, f.tenant, m)
	}
	f.bind(f.boss, "admin", &f.merchant)
	f.bind(f.owner, "admin", nil)
	f.bind(f.rival, "admin", &f.other)
	f.bind(f.viewer, "viewer", &f.merchant)
	f.bind(f.apiKey, "admin", &f.merchant)
	f.bind(f.stranger, "viewer", &f.other)
	return f
}

func (f *fixture) worker(g webhooks.Guard, timeout time.Duration) *webhooks.Worker {
	return &webhooks.Worker{Store: f.st, Keys: f.keys, Sender: webhooks.NewSender(g, timeout, f.hook.roots), Timeout: timeout,
		DisableAfter: 72 * time.Hour, Log: f.log}
}

func (f *fixture) bind(p principal, role string, merchant *string) {
	f.exec(`INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id,
		source_version, source_event_id) VALUES ($1, uuidv7(), $2, $3, $4, $5, 1, uuidv7())`, f.tenant, p.typ, p.id, role, merchant)
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.admin.Exec(f.ctx, sql, args...); err != nil {
		f.t.Fatalf("%.60s: %v", sql, err)
	}
}

// replica changes rows with the triggers off: how a test moves time.
func (f *fixture) replica(sql string, args ...any) {
	f.t.Helper()
	tx, err := f.admin.Begin(f.ctx)
	if err != nil {
		f.t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(f.ctx) }()
	if _, err = tx.Exec(f.ctx, `SET LOCAL session_replication_role = replica`); err == nil {
		_, err = tx.Exec(f.ctx, sql, args...)
	}
	if err == nil {
		err = tx.Commit(f.ctx)
	}
	if err != nil {
		f.t.Fatalf("%.60s: %v", sql, err)
	}
}

func scan[T any](f *fixture, sql string, args ...any) T {
	f.t.Helper()
	var v T
	if err := f.admin.QueryRow(f.ctx, sql, args...).Scan(&v); err != nil {
		f.t.Fatalf("%.80s: %v", sql, err)
	}
	return v
}

type answer struct {
	status int
	body   map[string]any
	raw    string
	header http.Header
}

func (a answer) str(k string) string { s, _ := a.body[k].(string); return s }

// call makes a console request; key is the Idempotency-Key, "" sends none.
func (f *fixture) call(p principal, method, path, key string, body any) answer {
	f.t.Helper()
	return f.callAs(f.tenant, p, method, path, key, body)
}

func (f *fixture) callAs(tenant string, p principal, method, path, key string, body any) answer {
	f.t.Helper()
	var raw []byte
	if body != nil {
		var err error
		if raw, err = json.Marshal(body); err != nil {
			f.t.Fatal(err)
		}
	}
	req, err := http.NewRequest(method, f.srv.URL+path, bytes.NewReader(raw))
	if err != nil {
		f.t.Fatal(err)
	}
	req.Header.Set("X-Gateway-Token", gatewayToken)
	req.Header.Set("X-Tenant-Id", tenant)
	req.Header.Set("X-Principal-Type", p.typ)
	req.Header.Set("X-Principal-Id", p.id)
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	out, _ := io.ReadAll(res.Body)
	a := answer{status: res.StatusCode, raw: string(out), header: res.Header}
	_ = json.Unmarshal(out, &a.body)
	return a
}

func (f *fixture) want(a answer, status int) answer {
	f.t.Helper()
	if a.status != status {
		f.t.Fatalf("status %d, want %d: %s", a.status, status, a.raw)
	}
	return a
}

// endpoint registers one for the merchant and returns its ID and secret.
func (f *fixture) endpoint(path string) (id, secret string) {
	f.t.Helper()
	a := f.want(f.call(f.boss, "POST", "/v1/merchants/"+f.merchant+"/webhook-endpoints", uuid.NewString(),
		map[string]any{"url": f.hook.srv.URL + path, "event_types": []string{placedType}}), 201)
	return a.str("id"), a.str("secret")
}

// placed is an order and the event that announces it. Orders knows the order and its contact.
type placed struct {
	order, event, email string
	record              []byte
}

func (f *fixture) place(change func(*eventsv1.Envelope)) placed {
	f.t.Helper()
	p := placed{order: uuid.NewString(), event: uuid.NewString()}
	p.email = "shopper-" + p.order[:8] + "@example.test"
	customer := uuid.NewString()
	key := f.tenant + "/" + f.merchant + "/" + p.order
	f.orders.mu.Lock()
	f.orders.orders[key] = map[string]any{"id": p.order, "merchant_id": f.merchant, "order_number": "SYN-1001", "customer_id": customer,
		"currency": "USD", "total_minor": "12000"}
	f.orders.people[key] = map[string]any{"erased": false, "contact": map[string]any{"email": p.email, "name": "Synthetic Shopper"}}
	f.orders.mu.Unlock()
	data, err := proto.Marshal(&ordersv1.OrderPlaced{Order: &ordersv1.Order{OrderId: p.order, OrderNumber: "SYN-1001", MerchantId: f.merchant,
		CustomerId: customer, Currency: "USD", TotalMinor: 12000}})
	if err != nil {
		f.t.Fatal(err)
	}
	env := &eventsv1.Envelope{Id: p.event, Type: placedType, Source: "orders", TenantId: f.tenant, MerchantId: f.merchant,
		OccurredAt: timestamppb.New(time.Now().Add(-time.Minute)), Data: data}
	if change != nil {
		change(env)
	}
	if p.record, err = proto.Marshal(env); err != nil {
		f.t.Fatal(err)
	}
	return p
}

func (f *fixture) apply(p placed) {
	f.t.Helper()
	e, err := events.Decode("orders.v1", p.record)
	if err != nil {
		f.t.Fatal(err)
	}
	if err := f.consumer.Apply(f.ctx, *e); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) person(p placed, body map[string]any) {
	f.orders.mu.Lock()
	defer f.orders.mu.Unlock()
	f.orders.people[f.tenant+"/"+f.merchant+"/"+p.order] = body
}

// due makes the waiting deliveries of an endpoint, or messages of an order, due now.
func (f *fixture) due(id string) {
	f.t.Helper()
	f.replica(`UPDATE webhook_deliveries SET next_attempt_at = now() - interval '1 second' WHERE endpoint_id = $1 AND status IN ('pending', 'failed', 'delivering')`, id)
	f.replica(`UPDATE customer_messages SET next_attempt_at = now() - interval '1 second' WHERE order_id = $1 AND status IN ('pending', 'failed', 'sending')`, id)
}
