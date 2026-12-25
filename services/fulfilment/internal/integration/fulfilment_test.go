//go:build integration

// Package integration runs the fulfilment service against a real PostgreSQL with its migrations applied, as
// the runtime roles under forced row-level security, through the HTTP API and the order consumer's
// entrance, with fakes for inventory, orders and the carrier. Run it with scripts/integration.sh, which
// starts the database and sets:
//
//	FULFILMENT_TEST_APP_URL    a login in app_rw
//	FULFILMENT_TEST_MAINT_URL  a login in svc_maintenance (the workers' lookups)
//	FULFILMENT_TEST_ADMIN_URL  the superuser, used only to seed replicas and to inspect
package integration

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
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
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/carrier"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/clients"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/fulfilment"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/pii"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

const (
	gatewayToken   = "integration-gateway-token-ABCDEFGHIJ"
	serviceToken   = "integration-service-token-ABCDEFGHIJ"
	inventoryToken = "integration-inventory-token-ABCDEFGH"
	ordersToken    = "integration-orders-token-ABCDEFGHIJK"
	carrierKey     = "synthetic-carrier-credentials"
	webhookSecret  = "synthetic-carrier-webhook-secret"
	credentialsRef = "vault://test/carrier/key"
	webhookRef     = "vault://test/carrier/webhook"

	// Synthetic contact. None of these may be seen outside the sealed objects.
	personName = "Testperson Exampleson"
	personLine = "12 Nowhere Example Road"
	personMail = "testperson@example.test"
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
	cfg.MaxConns = 16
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

// testLog sends the service's log to the test's output, and keeps it to look for what must not be there.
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

type secrets struct{ tenant, merchant string }

func (s secrets) Resolve(tenant, merchant, ref string) (string, bool) {
	v, ok := map[string]string{credentialsRef: carrierKey, webhookRef: webhookSecret}[ref]
	return v, ok && tenant == s.tenant && merchant == s.merchant
}

type fixture struct {
	t                         *testing.T
	admin                     *pgxpool.Pool
	svc                       *fulfilment.Service
	srv, hooks                *httptest.Server
	dir                       string // sealed objects
	inventory                 *fakeInventory
	orders                    *fakeOrders
	carrier                   *fakeCarrier
	log                       *testLog
	tenant, merchant, account string
	staff, boss               who
}

type who struct{ typ, id string }

func key(seed byte) string {
	k := make([]byte, 32)
	for i := range k {
		k[i] = seed + byte(i)*7
	}
	return base64.StdEncoding.EncodeToString(k)
}

func setup(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{t: t, admin: pool(t, "FULFILMENT_TEST_ADMIN_URL", ""), inventory: newInventory(t), orders: newOrders(t), carrier: newCarrier(),
		log: &testLog{t: t}, tenant: uuid.NewString(), merchant: uuid.NewString(), account: uuid.NewString(), dir: t.TempDir(),
		staff: who{"user", uuid.NewString()}, boss: who{"user", uuid.NewString()}}
	f.start()
	f.merchantReplica(f.merchant)
	f.grant(f.staff, "fulfilment_operator", f.merchant)
	f.grant(f.boss, "admin", f.merchant)
	f.exec(`INSERT INTO carrier_accounts (tenant_id, id, merchant_id, carrier, mode, credentials_ref, webhook_secret_ref)
		VALUES ($1, $2, $3, 'sandbox', 'sandbox', $4, $5)`, f.tenant, f.account, f.merchant, credentialsRef, webhookRef)
	t.Cleanup(func() { // leave nothing due for the next test's workers
		for _, table := range []string{"orders_seen", "shipments", "pickups", "carrier_webhook_inbox"} {
			_, _ = f.admin.Exec(context.Background(), `UPDATE `+table+` SET next_attempt_at = NULL WHERE tenant_id = $1`, f.tenant)
		}
	})
	return f
}

// start starts the service; called again, it is a restart: nothing survives but the database and the objects.
func (f *fixture) start() {
	f.t.Helper()
	log := slog.New(slog.NewTextHandler(f.log, nil))
	files, err := objectstore.NewFS(f.dir)
	if err != nil {
		f.t.Fatal(err)
	}
	sealer, err := pii.NewSealer("k1=" + key(1))
	if err != nil {
		f.t.Fatal(err)
	}
	codes, err := pii.NewCodes(key(9))
	if err != nil {
		f.t.Fatal(err)
	}
	// Go resends an idempotent request when a reused connection breaks, which would hide a lost answer.
	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	f.svc = fulfilment.New(fulfilment.Service{
		Store:     store.New(pool(f.t, "FULFILMENT_TEST_APP_URL", "app_rw"), pool(f.t, "FULFILMENT_TEST_MAINT_URL", "svc_maintenance")),
		Inventory: &clients.Inventory{HTTP: clients.HTTP{Service: "inventory", URL: f.inventory.srv.URL, Token: inventoryToken, Timeout: 10 * time.Second, Client: client}},
		Orders:    &clients.Orders{HTTP: clients.HTTP{Service: "orders", URL: f.orders.srv.URL, Token: ordersToken, Timeout: 10 * time.Second, Client: client}},
		Carriers:  map[string]carrier.Adapter{"sandbox": f.carrier}, Secrets: secrets{f.tenant, f.merchant}, Objects: files, Sealer: sealer, Codes: codes,
		CarrierTimeout: 10 * time.Second, CollectFor: 48 * time.Hour, Log: log})
	api := &httpapi.API{Service: f.svc, GatewayToken: gatewayToken, ServiceToken: serviceToken, Ready: f.svc.Store.Ping, Log: log}
	f.srv, f.hooks = httptest.NewServer(api.Handler()), httptest.NewServer(api.WebhookHandler())
	f.t.Cleanup(f.srv.Close)
	f.t.Cleanup(f.hooks.Close)
}

func (f *fixture) merchantReplica(id string) {
	f.t.Helper()
	f.exec(`INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor,
		review_variance_threshold_minor, status, source_version, source_event_id)
		VALUES ($1, $2, 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, uuidv7())`, f.tenant, id)
}

func (f *fixture) grant(p who, role, merchant string) {
	f.t.Helper()
	f.exec(`INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id)
		VALUES ($1, uuidv7(), $2, $3, $4, $5, 1, uuidv7())`, f.tenant, p.typ, p.id, role, merchant)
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

func (f *fixture) wantEvents(want map[string]int64) {
	f.t.Helper()
	for typ, n := range want {
		if got := value[int64](f, `SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`, f.tenant, typ); got != n {
			f.t.Errorf("%s: %d events, want %d", typ, got, n)
		}
	}
}

// tick makes everything of this tenant that is owed due and runs one worker pass.
func (f *fixture) tick() {
	f.t.Helper()
	for _, table := range []string{"orders_seen", "shipments", "carrier_webhook_inbox"} {
		f.exec(`UPDATE `+table+` SET next_attempt_at = now() WHERE tenant_id = $1 AND next_attempt_at IS NOT NULL`, f.tenant)
	}
	f.exec(`UPDATE pickups SET next_attempt_at = now() WHERE tenant_id = $1 AND handover_requested_at IS NOT NULL AND next_attempt_at IS NOT NULL`, f.tenant)
	f.svc.Pass(context.Background())
}

type res struct {
	status int
	body   map[string]any
	raw    string
}

func (r res) str(k string) string { s, _ := r.body[k].(string); return s }

func (f *fixture) send(req *http.Request) res {
	f.t.Helper()
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer r.Body.Close()
	raw, _ := io.ReadAll(r.Body)
	out := res{status: r.StatusCode, body: map[string]any{}, raw: string(raw)}
	_ = json.Unmarshal(raw, &out.body)
	return out
}

func (f *fixture) request(method, url string, body any, h map[string]string) *http.Request {
	var rd io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, url, rd)
	if err != nil {
		f.t.Fatal(err)
	}
	req.Header.Set("X-Tenant-Id", f.tenant)
	for k, v := range h {
		req.Header.Set(k, v)
	}
	return req
}

// as calls the console API.
func (f *fixture) as(p who, method, path string, body any, extra ...string) res {
	f.t.Helper()
	h := map[string]string{"X-Gateway-Token": gatewayToken, "X-Principal-Type": p.typ, "X-Principal-Id": p.id, "Idempotency-Key": uuid.NewString()}
	for i := 0; i+1 < len(extra); i += 2 {
		h[extra[i]] = extra[i+1]
	}
	return f.send(f.request(method, f.srv.URL+path, body, h))
}

// from calls the internal API.
func (f *fixture) from(service, path, merchant string) res {
	f.t.Helper()
	h := map[string]string{"Authorization": "Bearer " + serviceToken, "X-Caller-Service": service}
	if merchant != "" {
		h["X-Merchant-Id"] = merchant
	}
	return f.send(f.request("GET", f.srv.URL+path, nil, h))
}

func (f *fixture) want(r res, status int, field, val string) res {
	f.t.Helper()
	if r.status != status || (field != "" && r.str(field) != val) {
		f.t.Fatalf("got %d %s, want %d with %s=%s", r.status, r.raw, status, field, val)
	}
	return r
}

// order is an order as the neighbours know it.
type order struct {
	id, reservation string
	seen            fulfilment.Seen
}

type stock struct {
	location string
	quantity int64
}

// newOrder makes one order line per argument, each reserved at the given places. pickup: no address.
func (f *fixture) newOrder(pickup bool, lines ...[]stock) order {
	f.t.Helper()
	o := order{id: uuid.NewString(), reservation: uuid.NewString()}
	r := &reservation{ID: o.reservation, MerchantID: f.merchant, Status: "confirmed", OrderID: &o.id, refs: map[string][]shipLine{}}
	o.seen = fulfilment.Seen{OrderID: o.id, MerchantID: f.merchant, Number: "1001", Status: "placed", ReservationID: o.reservation, Version: 1}
	for i, places := range lines {
		l := fulfilment.SeenLine{LineNo: i + 1, VariantID: uuid.NewString(), SKU: fmt.Sprintf("SKU-%d", i+1), Title: "Synthetic shirt"}
		for _, p := range places {
			r.Lines = append(r.Lines, &reservationLine{StockItemID: uuid.NewString(), VariantID: l.VariantID, LocationID: p.location, Quantity: p.quantity})
			l.Quantity += int(p.quantity)
		}
		o.seen.Lines = append(o.seen.Lines, l)
	}
	contact := map[string]any{"email": personMail, "name": personName}
	if !pickup {
		contact["address"] = map[string]string{"line1": personLine, "city": "Dhaka", "postal_code": "1207", "country": "BD"}
	}
	f.inventory.mu.Lock()
	f.inventory.reservations[o.reservation] = r
	f.inventory.mu.Unlock()
	f.orders.mu.Lock()
	f.orders.orders[o.id] = &fakeOrder{contact: contact, shipments: map[string][]orderLine{}}
	f.orders.mu.Unlock()
	return o
}

// see delivers an order event.
func (f *fixture) see(o order, status string, version int64) bool {
	f.t.Helper()
	o.seen.Status, o.seen.Version = status, version
	applied, err := f.svc.See(context.Background(), f.tenant, o.seen)
	if err != nil {
		f.t.Fatal(err)
	}
	return applied
}

func (f *fixture) fulfilmentOrders(o order) []string {
	f.t.Helper()
	rows, err := f.admin.Query(context.Background(), `SELECT id::text FROM fulfilment_orders WHERE tenant_id = $1 AND order_id = $2 ORDER BY location_id`, f.tenant, o.id)
	if err != nil {
		f.t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		f.t.Fatal(err)
	}
	return ids
}

// planned makes an order of n units at one location and plans it.
func (f *fixture) planned(n int64) (order, string) {
	f.t.Helper()
	o := f.newOrder(false, []stock{{uuid.NewString(), n}})
	f.see(o, "placed", 1)
	f.tick()
	ids := f.fulfilmentOrders(o)
	if len(ids) != 1 {
		f.t.Fatalf("%d fulfilment orders, want 1", len(ids))
	}
	return o, ids[0]
}

func (f *fixture) packing(n int) map[string]any {
	return map[string]any{"carrier_account_id": f.account, "service": "standard", "weight_g": 500, "lines": []map[string]int{{"order_line_no": 1, "quantity": n}}}
}

func (f *fixture) pack(fo string, n int) res {
	f.t.Helper()
	return f.as(f.staff, "POST", "/v1/fulfilment-orders/"+fo+"/shipments", f.packing(n))
}

// parcel packs n units and expects a label.
func (f *fixture) parcel(fo string, n int) string {
	f.t.Helper()
	return f.want(f.pack(fo, n), 201, "label_status", "ready").str("id")
}

func (f *fixture) ship(id string) res {
	f.t.Helper()
	return f.as(f.staff, "POST", "/v1/shipments/"+id+"/ship", nil)
}

func (f *fixture) void(id string) res {
	f.t.Helper()
	return f.as(f.staff, "POST", "/v1/shipments/"+id+"/void", nil)
}

func (f *fixture) shipment(id string) res {
	f.t.Helper()
	return f.as(f.staff, "GET", "/v1/shipments/"+id, nil)
}

func (f *fixture) orderStatus(fo string) string {
	f.t.Helper()
	return value[string](f, `SELECT status FROM fulfilment_orders WHERE id = $1`, fo)
}

func (f *fixture) hook(account, id, tracking, status string, at time.Time, secret string) res {
	f.t.Helper()
	body, _ := json.Marshal(map[string]any{"id": id, "type": "tracking", "tracking_number": tracking, "status": status, "reason_code": "address_problem",
		"occurred_at": at.UTC().Format(time.RFC3339), "description": "left with " + personName})
	req, _ := http.NewRequest("POST", f.hooks.URL+"/webhooks/carriers/"+account, bytes.NewReader(body))
	req.Header.Set("X-Carrier-Signature", carrier.Sign(secret, body, time.Now()))
	return f.send(req)
}

// nothingLeaked looks for the synthetic person everywhere but inside the seal.
func (f *fixture) nothingLeaked() {
	f.t.Helper()
	places := map[string]string{"the log": f.log.all.String()}
	for _, table := range []string{"orders_seen", "fulfilment_orders", "fulfilment_order_lines", "shipments", "shipment_lines", "pickups", "tracking_events",
		"carrier_webhook_inbox", "idempotency_records"} {
		places[table] = value[string](f, `SELECT coalesce(string_agg(to_jsonb(x)::text, ''), '') FROM `+table+` x WHERE tenant_id = $1`, f.tenant)
	}
	places["the outbox"] = value[string](f, `SELECT coalesce(string_agg(encode(payload, 'escape'), ''), '') FROM outbox_events WHERE tenant_id = $1`, f.tenant)
	_ = filepath.WalkDir(f.dir, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			raw, _ := os.ReadFile(p)
			places[p] = string(raw)
		}
		return err
	})
	for where, text := range places {
		for _, private := range []string{personName, personLine, personMail, carrierKey, webhookSecret} {
			if strings.Contains(text, private) {
				f.t.Errorf("%s holds %q", where, private)
			}
		}
	}
}

func TestAnOrderShipsFromTwoPlaces(t *testing.T) {
	f := setup(t)
	a, b := uuid.NewString(), uuid.NewString()
	o := f.newOrder(false, []stock{{a, 2}, {b, 1}}, []stock{{a, 1}})
	f.see(o, "placed", 1)
	f.tick()
	fos := f.fulfilmentOrders(o)
	if len(fos) != 2 {
		t.Fatalf("%d fulfilment orders, want one per location", len(fos))
	}
	f.wantEvents(map[string]int64{fulfilment.TypeOrderCreated: 2})
	for _, fo := range fos {
		v := f.want(f.as(f.staff, "GET", "/v1/fulfilment-orders/"+fo, nil), 200, "method", "ship")
		var lines []map[string]int
		for _, l := range v.body["lines"].([]any) {
			m := l.(map[string]any)
			lines = append(lines, map[string]int{"order_line_no": int(m["order_line_no"].(float64)), "quantity": int(m["quantity"].(float64))})
		}
		body := f.packing(1)
		body["lines"] = lines
		p := f.want(f.as(f.staff, "POST", "/v1/fulfilment-orders/"+fo+"/shipments", body), 201, "label_status", "ready")
		if got := f.orderStatus(fo); got != "in_progress" {
			t.Errorf("packed: %s", got)
		}
		label := f.as(f.staff, "GET", "/v1/shipments/"+p.str("id")+"/label", nil)
		if label.status != 200 || !strings.Contains(label.raw, personLine) || !strings.Contains(label.raw, p.str("tracking_number")) {
			t.Errorf("label: %d", label.status)
		}
		f.want(f.ship(p.str("id")), 200, "status", "shipped")
		f.want(f.ship(p.str("id")), 200, "status", "shipped") // a double click
		if got := f.orderStatus(fo); got != "fulfilled" {
			t.Errorf("shipped: %s", got)
		}
	}
	if s, u := f.inventory.shipped(o.reservation), f.orders.units(o.id); s != 4 || u != 4 {
		t.Errorf("inventory shipped %d, orders counted %d, want 4", s, u)
	}
	f.wantEvents(map[string]int64{fulfilment.TypeShipmentShipped: 2})
	// The event names the order, the lines and the tracking number, keyed by the order.
	var raw []byte
	var partition string
	if err := f.admin.QueryRow(context.Background(), `SELECT payload, partition_key FROM outbox_events WHERE tenant_id = $1 AND event_type = $2 LIMIT 1`,
		f.tenant, fulfilment.TypeShipmentShipped).Scan(&raw, &partition); err != nil {
		t.Fatal(err)
	}
	var env eventsv1.Envelope
	var ev fulfilmentv1.ShipmentShipped
	if proto.Unmarshal(raw, &env) != nil || proto.Unmarshal(env.GetData(), &ev) != nil {
		t.Fatal("the event cannot be read")
	}
	if s := ev.GetShipment(); partition != o.id || s.GetOrderId() != o.id || s.GetStatus() != "shipped" || s.GetTrackingNumber() == "" || len(s.GetLines()) == 0 || s.GetShippedAt() == nil {
		t.Errorf("event %v under %s", s, partition)
	}
	f.nothingLeaked()
}

func TestOrderEventsInAnyOrder(t *testing.T) {
	f := setup(t)
	o := f.newOrder(false, []stock{{uuid.NewString(), 1}})
	if !f.see(o, "placed", 2) || f.see(o, "placed", 2) || f.see(o, "placed", 1) {
		t.Error("only a newer version applies")
	}
	f.tick()
	f.see(o, "placed", 3) // an unrelated change, after planning
	f.tick()
	if n := len(f.fulfilmentOrders(o)); n != 1 {
		t.Errorf("%d fulfilment orders, want 1", n)
	}

	late := f.newOrder(false, []stock{{uuid.NewString(), 1}})
	f.see(late, "cancelled", 5)
	f.see(late, "placed", 1)
	f.tick()
	if n := len(f.fulfilmentOrders(late)); n != 0 {
		t.Errorf("a cancelled order was planned %d times", n)
	}

	// Two instances plan the same order at once.
	twice := f.newOrder(false, []stock{{uuid.NewString(), 1}})
	f.see(twice, "placed", 1)
	h := f.inventory.hold("read")
	done := make(chan struct{})
	go func() { defer close(done); f.svc.Pass(context.Background()) }()
	<-h.arrived
	f.tick()
	close(h.release)
	<-done
	if n := len(f.fulfilmentOrders(twice)); n != 1 {
		t.Errorf("%d fulfilment orders, want 1", n)
	}
}

func TestPlanningWaitsForClearAnswers(t *testing.T) {
	f := setup(t)
	o := f.newOrder(false, []stock{{uuid.NewString(), 1}})
	f.inventory.set(o.reservation, "held") // checkout confirms just after placing
	f.see(o, "placed", 1)
	problem := func(want string) {
		t.Helper()
		f.tick()
		if got := value[string](f, `SELECT coalesce(last_error_code, '') FROM orders_seen WHERE order_id = $1`, o.id); got != want {
			t.Errorf("problem %q, want %q", got, want)
		}
	}
	problem("inventory.reservation_held")
	if r := f.as(f.staff, "GET", "/v1/merchants/"+f.merchant+"/fulfilment-problems", nil); !strings.Contains(r.raw, "inventory.reservation_held") {
		t.Errorf("staff are not told: %s", r.raw)
	}
	f.inventory.set(o.reservation, "confirmed")
	f.inventory.fault("read", down)
	problem("inventory.no_answer")
	f.orders.fault("contact", down)
	problem("orders.no_answer") // never read as "no address", which would make it a pickup
	if n := len(f.fulfilmentOrders(o)); n != 0 {
		t.Fatalf("planned %d times without an answer", n)
	}
	problem("")
	if n := len(f.fulfilmentOrders(o)); n != 1 {
		t.Errorf("%d fulfilment orders, want 1", n)
	}

	// Met for the first time after it was shipped, as in a rebuilt database: never packed again.
	old := f.newOrder(false, []stock{{uuid.NewString(), 1}})
	f.inventory.ship(old.reservation, old.id, "shipment:earlier", []shipLine{{f.inventory.reservations[old.reservation].Lines[0].StockItemID, 1}})
	o = old
	f.see(o, "placed", 1)
	problem("inventory.already_shipped")
	problem("inventory.already_shipped")
	if n := len(f.fulfilmentOrders(o)); n != 0 {
		t.Errorf("shipped goods were planned %d times", n)
	}
	f.see(o, "completed", 4)
	problem("")

	short := f.newOrder(false, []stock{{uuid.NewString(), 1}})
	short.seen.Lines[0].Quantity = 2
	o = short
	f.see(o, "placed", 1)
	problem("inventory.lines_mismatch")
}

// Every step's answer is lost once, and every step fails cleanly once. Nothing happens twice.
func TestUnknownOutcomesAreRepeatedNotRefused(t *testing.T) {
	for _, fault := range []string{drop, down} {
		t.Run(fault, func(t *testing.T) {
			f := setup(t)
			o, fo := f.planned(1)
			f.carrier.fault("label", fault)
			p := f.want(f.pack(fo, 1), 201, "label_status", "pending")
			id := p.str("id")
			if p.str("problem") != "carrier.no_answer" {
				t.Errorf("problem %q", p.str("problem"))
			}
			f.want(f.ship(id), 409, "code", "no_label")
			f.tick()
			f.want(f.shipment(id), 200, "label_status", "ready")

			f.inventory.fault("ship", fault)
			f.want(f.ship(id), 202, "status", "label_created")
			f.wantEvents(map[string]int64{fulfilment.TypeShipmentShipped: 0})
			f.orders.fault("record", fault)
			f.tick()
			if r := f.shipment(id); r.str("status") != "label_created" || r.str("problem") != "orders.no_answer" {
				t.Errorf("got %s", r.raw)
			}
			f.want(f.void(id), 409, "code", "already_handed_over")
			f.tick()
			f.want(f.shipment(id), 200, "status", "shipped")
			if s, u := f.inventory.shipped(o.reservation), f.orders.units(o.id); s != 1 || u != 1 {
				t.Errorf("inventory shipped %d, orders counted %d, want 1", s, u)
			}
			f.wantEvents(map[string]int64{fulfilment.TypeShipmentShipped: 1})
			f.nothingLeaked()
		})
	}
}

// The process dies after each step; a new one finishes the handover from what is written down.
func TestAHandoverSurvivesACrash(t *testing.T) {
	for _, op := range []string{"ship", "record"} {
		t.Run(op, func(t *testing.T) {
			f := setup(t)
			o, fo := f.planned(1)
			id := f.parcel(fo, 1)
			neighbour := f.inventory.script
			if op == "record" {
				neighbour = f.orders.script
			}
			h := neighbour.hold(op)
			done := make(chan res)
			go func() { done <- f.ship(id) }()
			<-h.arrived // applied there, and nobody here knows yet
			f.start()
			f.tick()
			f.want(f.shipment(id), 200, "status", "shipped")
			close(h.release) // the first process was only slow: its answer changes nothing
			f.want(<-done, 200, "status", "shipped")
			if s, u := f.inventory.shipped(o.reservation), f.orders.units(o.id); s != 1 || u != 1 {
				t.Errorf("inventory shipped %d, orders counted %d, want 1", s, u)
			}
			f.wantEvents(map[string]int64{fulfilment.TypeShipmentShipped: 1})
		})
	}
}

func TestInventorysNoStopsAHandover(t *testing.T) {
	f := setup(t)
	o, fo := f.planned(1)
	id := f.parcel(fo, 1)
	f.inventory.set(o.reservation, "released")
	r := f.want(f.ship(id), 409, "code", "refused")
	if !strings.Contains(r.str("detail"), "inventory.reservation_not_confirmed") {
		t.Errorf("detail %q", r.str("detail"))
	}
	f.want(f.shipment(id), 200, "status", "label_created")
	f.wantEvents(map[string]int64{fulfilment.TypeShipmentShipped: 0})
	if f.orders.count("record") != 0 {
		t.Error("orders was told about goods that never left")
	}
	f.inventory.set(o.reservation, "confirmed")
	f.want(f.ship(id), 200, "status", "shipped") // a person tries again
}

// What inventory has already done is not undone by a no: neither its own about a reused reference, nor orders'.
func TestAfterInventoryThereIsNoWayBack(t *testing.T) {
	f := setup(t)
	o, fo := f.planned(2)
	id := f.parcel(fo, 1)
	f.inventory.mu.Lock()
	f.inventory.reservations[o.reservation].refs["shipment:"+id] = []shipLine{}
	f.inventory.mu.Unlock()
	f.want(f.ship(id), 202, "problem", "inventory.shipment_reused")
	f.inventory.mu.Lock()
	delete(f.inventory.reservations[o.reservation].refs, "shipment:"+id)
	f.inventory.mu.Unlock()

	f.orders.change(o.id, func(o *fakeOrder) { o.refuse = "over_shipped" })
	f.tick()
	r := f.want(f.shipment(id), 200, "problem", "orders.over_shipped")
	if r.str("status") != "label_created" || r.body["handover_requested"] != true {
		t.Errorf("got %s", r.raw)
	}
	f.orders.change(o.id, func(o *fakeOrder) { o.refuse = "" })
	f.tick()
	f.want(f.shipment(id), 200, "status", "shipped")
}

func TestPackersCannotShareAUnit(t *testing.T) {
	f := setup(t)
	_, fo := f.planned(3)
	for name, body := range map[string]map[string]any{
		"a line twice":    {"carrier_account_id": f.account, "service": "standard", "lines": []map[string]int{{"order_line_no": 1, "quantity": 1}, {"order_line_no": 1, "quantity": 1}}},
		"no such line":    {"carrier_account_id": f.account, "service": "standard", "lines": []map[string]int{{"order_line_no": 9, "quantity": 1}}},
		"no such service": {"carrier_account_id": f.account, "service": "teleport", "lines": []map[string]int{{"order_line_no": 1, "quantity": 1}}},
		"no such account": {"carrier_account_id": uuid.NewString(), "service": "standard", "lines": []map[string]int{{"order_line_no": 1, "quantity": 1}}},
	} {
		if r := f.as(f.staff, "POST", "/v1/fulfilment-orders/"+fo+"/shipments", body); r.status != 422 {
			t.Errorf("%s: %d %s", name, r.status, r.raw)
		}
	}
	var wg sync.WaitGroup
	got := make([]int, 8)
	for i := range got {
		wg.Go(func() { got[i] = f.pack(fo, 1).status })
	}
	wg.Wait()
	n := map[int]int{}
	for _, s := range got {
		n[s]++
	}
	if n[201] != 3 || n[409] != 5 {
		t.Errorf("answers %v, want 3 parcels of 3 units (INV-F-1)", n)
	}
}

func TestPackingOnceUnderOneKey(t *testing.T) {
	f := setup(t)
	_, fo := f.planned(5)
	path, k := "/v1/fulfilment-orders/"+fo+"/shipments", uuid.NewString()
	var wg sync.WaitGroup
	ids := make([]string, 6)
	for i := range ids {
		wg.Go(func() { ids[i] = f.as(f.staff, "POST", path, f.packing(1), "Idempotency-Key", k).str("id") })
	}
	wg.Wait()
	for _, id := range ids {
		if id == "" || id != ids[0] {
			t.Fatalf("parcels %v, want one", ids)
		}
	}
	if n := value[int64](f, `SELECT count(*) FROM shipments WHERE tenant_id = $1`, f.tenant); n != 1 || f.carrier.count("label") != 1 {
		t.Errorf("%d parcels, %d labels asked for, want 1", n, f.carrier.count("label"))
	}
	f.want(f.as(f.staff, "POST", path, f.packing(2), "Idempotency-Key", k), 422, "code", "idempotency_key_reused")
	f.want(f.as(f.staff, "POST", path, f.packing(1), "Idempotency-Key", ""), 400, "code", "idempotency_key_required")
}

// Cancel and ship at the same moment, as orders does it: inventory first, then the event. One side wins.
func TestACancellationRacesTheHandover(t *testing.T) {
	f := setup(t)
	shippedWon := 0
	const rounds = 12
	for round := range rounds {
		o, fo := f.planned(1)
		id := f.parcel(fo, 1)
		var wg sync.WaitGroup
		var cancelled bool
		// The first round cancels first and the last one ships first; in between they really race.
		var shipDone, cancelDone = make(chan struct{}), make(chan struct{})
		wg.Go(func() {
			defer close(shipDone)
			if round == 0 {
				<-cancelDone
			}
			f.ship(id)
		})
		wg.Go(func() {
			defer close(cancelDone)
			if round == rounds-1 {
				<-shipDone
			}
			time.Sleep(time.Duration(2*round) * time.Millisecond)
			if cancelled = f.inventory.cancel(o.reservation); cancelled {
				f.see(o, "cancellation_pending", 2)
				f.svc.Pass(context.Background())
			}
		})
		wg.Wait()
		f.tick()
		f.tick()
		parcel, status := f.shipment(id).str("status"), f.orderStatus(fo)
		units := f.inventory.shipped(o.reservation)
		switch {
		case cancelled && (parcel != "voided" || status != "cancelled" || units != 0 || f.orders.units(o.id) != 0):
			t.Errorf("cancelled, yet the parcel is %s, the fulfilment order %s, %d units shipped", parcel, status, units)
		case !cancelled && (parcel != "shipped" || status != "fulfilled" || units != 1 || f.orders.units(o.id) != 1):
			t.Errorf("shipped, yet the parcel is %s, the fulfilment order %s, %d units shipped", parcel, status, units)
		case !cancelled:
			shippedWon++
		}
	}
	t.Logf("the handover won %d of %d", shippedWon, rounds)
	if shippedWon == 0 || shippedWon == rounds {
		t.Error("one side always won: the other's rules were not tested")
	}
}

// A cancellation lands while the label is being made, and the label's answer is lost: the void it asks for
// is due at once, not when the failed attempt would have been repeated.
func TestAFailedAttemptDoesNotPostponeACancellation(t *testing.T) {
	f := setup(t)
	_, fo := f.planned(1)
	f.carrier.fault("label", drop)
	h := f.carrier.hold("label")
	done := make(chan res)
	go func() { done <- f.pack(fo, 1) }()
	<-h.arrived
	f.exec(`UPDATE shipments SET void_requested_at = now(), next_attempt_at = now() WHERE tenant_id = $1`, f.tenant) // what stop writes
	close(h.release)
	id := (<-done).str("id")
	f.svc.Pass(context.Background()) // nothing is made due by hand
	f.want(f.shipment(id), 200, "status", "voided")
}

// The cancellation arrives while inventory's answer to a handover is on its way back.
func TestACancellationWaitsForAHandoverInFlight(t *testing.T) {
	f := setup(t)
	o, fo := f.planned(2)
	leaving, other := f.parcel(fo, 1), f.parcel(fo, 1)
	if !f.inventory.cancel(o.reservation) {
		t.Fatal("the reservation could not be cancelled")
	}
	h := f.inventory.hold("ship") // inventory's no is computed, and waits
	done := make(chan res)
	go func() { done <- f.ship(leaving) }()
	<-h.arrived
	f.see(o, "cancellation_pending", 2)
	f.svc.Pass(context.Background())
	if got := f.orderStatus(fo); got != "in_progress" {
		t.Errorf("the fulfilment order is %s before inventory's answer", got)
	}
	f.want(f.ship(other), 409, "", "")
	f.want(f.pack(fo, 1), 409, "code", "not_open")
	close(h.release)
	<-done
	f.tick()
	if got := f.orderStatus(fo); got != "cancelled" {
		t.Errorf("the fulfilment order is %s after inventory's no", got)
	}
	for _, id := range []string{leaving, other} {
		f.want(f.shipment(id), 200, "status", "voided")
	}
	if len(f.carrier.voided) != 2 {
		t.Errorf("%d labels given back, want 2", len(f.carrier.voided))
	}
	f.see(o, "cancelled", 3) // the end of it changes nothing more
	f.tick()
}

func TestVoiding(t *testing.T) {
	f := setup(t)
	o, fo := f.planned(1)
	id := f.parcel(fo, 1)
	f.want(f.pack(fo, 1), 409, "code", "over_packed")
	f.want(f.void(id), 200, "status", "voided")
	f.want(f.void(id), 200, "status", "voided")
	f.want(f.ship(id), 409, "code", "voided")

	// The label's answer is lost, then staff void: there may be a label, so it is found first.
	f.carrier.fault("label", drop)
	id = f.want(f.pack(fo, 1), 201, "label_status", "pending").str("id")
	f.want(f.void(id), 200, "status", "voided")
	if tracking := f.shipment(id).str("tracking_number"); tracking == "" || !f.carrier.voided[tracking] {
		t.Error("the label nobody knew of was not given back")
	}

	// The same, and the shopper is forgotten meanwhile: without an address the label cannot be asked for again.
	f.carrier.fault("label", drop)
	id = f.want(f.pack(fo, 1), 201, "label_status", "pending").str("id")
	var contact map[string]any
	f.orders.change(o.id, func(o *fakeOrder) { contact, o.contact = o.contact, nil })
	before := len(f.carrier.voided)
	f.want(f.void(id), 202, "problem", "carrier.no_answer") // the carrier may still be making it
	f.exec(`UPDATE shipments SET label_asked_at = now() - interval '1 minute' WHERE id = $1`, id)
	f.tick()
	f.want(f.shipment(id), 200, "status", "voided")
	if len(f.carrier.voided) != before+1 {
		t.Error("the label of a forgotten shopper was not given back")
	}
	f.orders.change(o.id, func(o *fakeOrder) { o.contact = contact })

	// The carrier does not answer a void: it stays asked for. Then it refuses: the parcel is still good.
	id = f.parcel(fo, 1)
	f.carrier.fault("void", drop)
	f.want(f.void(id), 202, "problem", "carrier.no_answer")
	f.want(f.ship(id), 409, "code", "voided")
	f.carrier.refuseVoid = true
	f.tick()
	f.want(f.shipment(id), 200, "problem", "carrier.already_scanned")
	f.want(f.void(id), 409, "code", "refused")
	f.want(f.ship(id), 200, "status", "shipped")
}

func TestLabelsThatCannotBeMade(t *testing.T) {
	f := setup(t)
	o, fo := f.planned(1)
	f.orders.change(o.id, func(o *fakeOrder) { o.contact["address"].(map[string]string)["postal_code"] = "00000" })
	r := f.want(f.pack(fo, 1), 201, "label_status", "refused")
	if r.str("problem") != "carrier.address_not_found" {
		t.Errorf("problem %q", r.str("problem"))
	}
	f.want(f.void(r.str("id")), 200, "status", "voided") // no label, so no call
	if f.carrier.count("void") != 0 {
		t.Error("the carrier was asked to void a label it never made")
	}
	f.orders.change(o.id, func(o *fakeOrder) { o.contact = nil }) // the shopper asked to be forgotten
	f.want(f.pack(fo, 1), 201, "problem", "orders.no_address")
	f.nothingLeaked()
}

func TestTracking(t *testing.T) {
	f := setup(t)
	_, fo := f.planned(1)
	id := f.parcel(fo, 1)
	tracking := f.shipment(id).str("tracking_number")
	at := time.Now().Add(-10 * time.Hour)

	// The carrier scans the parcel before the handover is finished here.
	f.want(f.hook(f.account, "scan-1", tracking, "IN_TRANSIT", at, webhookSecret), 200, "", "")
	f.want(f.shipment(id), 200, "status", "label_created")
	f.want(f.ship(id), 200, "status", "in_transit")
	f.wantEvents(map[string]int64{fulfilment.TypeShipmentShipped: 1})

	// The same delivery, many times at once.
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if r := f.hook(f.account, "exc-1", tracking, "EXCEPTION", at.Add(3*time.Hour), webhookSecret); r.status != 200 {
				t.Errorf("webhook: %d %s", r.status, r.raw)
			}
		})
	}
	wg.Wait()
	f.want(f.shipment(id), 200, "status", "exception")
	f.wantEvents(map[string]int64{fulfilment.TypeShipmentException: 1})

	f.hook(f.account, "scan-0", tracking, "IN_TRANSIT", at.Add(time.Hour), webhookSecret) // late, and older
	f.want(f.shipment(id), 200, "status", "exception")
	f.hook(f.account, "done", tracking, "DELIVERED", at.Add(5*time.Hour), webhookSecret)
	f.hook(f.account, "exc-2", tracking, "EXCEPTION", at.Add(6*time.Hour), webhookSecret)
	f.hook(f.account, "odd", tracking, "LABEL_SCANNED", at.Add(7*time.Hour), webhookSecret) // moves nothing
	r := f.want(f.from("support", "/internal/v1/shipments/"+id, f.merchant), 200, "status", "delivered")
	if n := len(r.body["tracking"].([]any)); n != 6 {
		t.Errorf("%d tracking events, want all 6", n)
	}
	f.wantEvents(map[string]int64{fulfilment.TypeShipmentDelivered: 1, fulfilment.TypeShipmentException: 1})
	f.nothingLeaked()
}

func TestWebhooksThatCannotBeTrustedOrPlaced(t *testing.T) {
	f := setup(t)
	_, fo := f.planned(2)
	id := f.parcel(fo, 1)
	tracking := f.shipment(id).str("tracking_number")
	f.want(f.ship(id), 200, "", "")
	now := time.Now()

	f.want(f.hook(f.account, "ev-1", tracking, "DELIVERED", now, "a-guessed-secret-value"), 400, "code", "invalid_webhook")
	f.want(f.shipment(id), 200, "status", "shipped")
	f.want(f.hook(uuid.NewString(), "ev-1", tracking, "DELIVERED", now, webhookSecret), 404, "code", "not_found")
	f.want(f.hook("nonsense", "ev-1", tracking, "DELIVERED", now, webhookSecret), 404, "code", "not_found")
	if n := value[int64](f, `SELECT count(*) FROM carrier_webhook_inbox WHERE tenant_id = $1 AND NOT signature_verified AND status = 'ignored'`, f.tenant); n != 1 {
		t.Errorf("%d unverified deliveries recorded, want 1", n)
	}
	// The forged one did not use up the event's name.
	f.want(f.hook(f.account, "ev-1", tracking, "DELIVERED", now, webhookSecret), 200, "", "")
	f.want(f.shipment(id), 200, "status", "delivered")

	// A flood of forgeries stays bounded.
	f.exec(`INSERT INTO carrier_webhook_inbox (tenant_id, carrier_account_id, carrier_event_id, event_type, signature_verified, payload_sha256, payload_object_key, status)
		SELECT $1, $2, 'unverified:' || n, 'unverified', false, sha256(n::text::bytea), 'not-kept', 'ignored' FROM generate_series(1, 99) n`, f.tenant, f.account)
	f.hook(f.account, "ev-9", tracking, "DELIVERED", now, "a-guessed-secret-value")
	if n := value[int64](f, `SELECT count(*) FROM carrier_webhook_inbox WHERE tenant_id = $1 AND NOT signature_verified`, f.tenant); n != 100 {
		t.Errorf("%d unverified deliveries kept, want 100", n)
	}

	f.exec(`UPDATE carrier_webhook_inbox SET received_at = now() - interval '31 days' WHERE tenant_id = $1 AND payload_object_key = 'not-kept' AND carrier_event_id LIKE 'unverified:_'`, f.tenant)
	f.svc.Sweep(context.Background())
	if n := value[int64](f, `SELECT count(*) FROM carrier_webhook_inbox WHERE tenant_id = $1 AND NOT signature_verified`, f.tenant); n != 91 {
		t.Errorf("%d unverified deliveries left, want the 91 recent ones", n)
	}

	// The label's answer was lost, and the carrier already reports on the parcel.
	f.carrier.fault("label", drop)
	early := f.want(f.pack(fo, 1), 201, "label_status", "pending").str("id")
	label, _ := f.carrier.Sandbox.CreateLabel(context.Background(), carrier.Account{ID: f.account}, carrier.LabelRequest{ShipmentID: early})
	f.want(f.hook(f.account, "ev-2", label.TrackingNumber, "IN_TRANSIT", now, webhookSecret), 200, "", "")
	f.tick() // finds the label; the webhook may have looked just before
	f.tick()
	f.want(f.ship(early), 200, "status", "in_transit")

	// Nobody ever knows this one: after a week it is let go.
	f.want(f.hook(f.account, "ev-3", "SBXNOBODY", "IN_TRANSIT", now, webhookSecret), 200, "", "")
	f.tick()
	state := func() string {
		return value[string](f, `SELECT status FROM carrier_webhook_inbox WHERE tenant_id = $1 AND carrier_event_id = 'ev-3'`, f.tenant)
	}
	if state() != "received" {
		t.Error("an unknown parcel's webhook was not kept")
	}
	f.exec(`UPDATE carrier_webhook_inbox SET received_at = now() - interval '8 days' WHERE tenant_id = $1 AND carrier_event_id = 'ev-3'`, f.tenant)
	f.tick()
	if state() != "ignored" {
		t.Error("an unknown parcel's webhook is kept forever")
	}
}

// store makes a location where shoppers can collect.
func (f *fixture) store(status string) string {
	id := uuid.NewString()
	f.inventory.mu.Lock()
	defer f.inventory.mu.Unlock()
	f.inventory.stores[id] = status
	return id
}

// The shopper's choice decides, and only where it can be carried out.
func TestTheShoppersChoiceDecides(t *testing.T) {
	const address, none = false, true
	f := setup(t)
	open, closed, warehouse := f.store("active"), f.store("inactive"), uuid.NewString()
	for name, c := range map[string]struct {
		asked        string
		contact      bool
		erased       bool
		places       []stock
		method, held string
	}{
		"shipping":                               {"ship", address, false, []stock{{open, 1}}, "ship", ""},
		"shipping from two places":               {"ship", address, false, []stock{{open, 1}, {warehouse, 1}}, "ship", ""},
		"shipping, but no address":               {"ship", none, false, []stock{{open, 1}}, "", "method.no_address"},
		"collection":                             {"pickup", none, false, []stock{{open, 1}}, "pickup", ""},
		"collection by someone with an address":  {"pickup", address, false, []stock{{open, 1}}, "pickup", ""},
		"collection where nobody can collect":    {"pickup", address, false, []stock{{warehouse, 1}}, "", "method.no_pickup_store"},
		"collection from a closed store":         {"pickup", none, false, []stock{{closed, 1}}, "", "method.no_pickup_store"},
		"collection from two places":             {"pickup", none, false, []stock{{open, 1}, {f.store("active"), 1}}, "", "method.no_pickup_store"},
		"collection by an erased person":         {"pickup", none, true, []stock{{open, 1}}, "", "method.contact_erased"},
		"unsaid, no address, at a pickup store":  {"", none, false, []stock{{open, 1}}, "pickup", ""},
		"unsaid, no address, not a pickup store": {"", none, false, []stock{{warehouse, 1}}, "", "method.no_address"},
		"unsaid, with an address":                {"", address, false, []stock{{open, 1}}, "ship", ""},
	} {
		t.Run(name, func(t *testing.T) {
			f.t = t
			o := f.newOrder(c.contact, c.places)
			if c.erased {
				f.orders.change(o.id, func(o *fakeOrder) { o.contact = nil })
			}
			o.seen.Asked = c.asked
			f.see(o, "placed", 1)
			f.tick()
			got := value[string](f, `SELECT concat_ws(' ', method, last_error_code, method_set_by::text) FROM orders_seen WHERE order_id = $1`, o.id)
			if got != c.method+c.held {
				t.Fatalf("got %q, want %q", got, c.method+c.held)
			}
			if c.held == "" {
				return
			}
			f.want(f.confirm(o), 200, "method", "pickup") // whatever the reason, staff can settle it
		})
	}
	f.t = t

	// Inventory does not say whether the store offers pickup: that is asked again, not decided.
	o := f.newOrder(true, []stock{{open, 1}})
	o.seen.Asked = "pickup"
	f.inventory.fault("location", down)
	f.see(o, "placed", 1)
	f.tick()
	if got := value[string](f, `SELECT last_error_code FROM orders_seen WHERE order_id = $1`, o.id); got != "inventory.no_answer" || len(f.fulfilmentOrders(o)) != 0 {
		t.Fatalf("problem %q with %d fulfilment orders", got, len(f.fulfilmentOrders(o)))
	}
	// An event that leaves the choice out does not take it back.
	o.seen.Asked = ""
	f.see(o, "placed", 2)
	if got := value[string](f, `SELECT asked_method FROM orders_seen WHERE order_id = $1`, o.id); got != "pickup" {
		t.Errorf("the choice became %q", got)
	}
	f.tick()
	if n := len(f.fulfilmentOrders(o)); n != 1 {
		t.Errorf("%d fulfilment orders, want 1", n)
	}
	f.nothingLeaked()
}

func (f *fixture) confirm(o order) res {
	f.t.Helper()
	return f.as(f.staff, "POST", "/v1/orders/"+o.id+"/confirm-pickup", nil)
}

// Only an address decides by itself. What is unknown is asked again; what stays unclear waits for staff.
func TestShipOrCollectIsNeverGuessed(t *testing.T) {
	for name, c := range map[string]struct {
		contact func(*fakeOrder)
		held    string
	}{
		"an erased contact is no pickup": {func(o *fakeOrder) { o.contact = nil }, "method.contact_erased"},
		"no address is no pickup yet":    {func(*fakeOrder) {}, "method.no_address"},
	} {
		t.Run(name, func(t *testing.T) {
			f := setup(t)
			o := f.newOrder(true, []stock{{uuid.NewString(), 1}})
			f.orders.change(o.id, c.contact)
			held := func(want string, waits bool) {
				t.Helper()
				if n := len(f.fulfilmentOrders(o)); n != 0 {
					t.Fatalf("%d fulfilment orders before anybody decided", n)
				}
				if got := value[string](f, `SELECT last_error_code FROM orders_seen WHERE order_id = $1`, o.id); got != want {
					t.Errorf("problem %q, want %q", got, want)
				}
				if got := value[bool](f, `SELECT next_attempt_at IS NULL FROM orders_seen WHERE order_id = $1`, o.id); got != waits {
					t.Errorf("waits for staff: %v, want %v", got, waits)
				}
			}
			f.see(o, "placed", 1)
			f.orders.fault("contact", down) // unknown: tried again, and staff cannot decide yet
			f.tick()
			held("orders.no_answer", false)
			f.want(f.confirm(o), 409, "code", "not_held")
			f.tick()
			held(c.held, true)
			asked := f.orders.count("contact")
			f.tick()
			if f.orders.count("contact") != asked {
				t.Error("a held order is still being asked about")
			}
			if r := f.as(f.staff, "GET", "/v1/merchants/"+f.merchant+"/fulfilment-problems", nil); !strings.Contains(r.raw, c.held) {
				t.Errorf("staff are not told: %s", r.raw)
			}
			f.see(o, "placed", 2) // an unrelated change does not decide it
			f.tick()
			held(c.held, true)

			asked = f.orders.count("contact")
			f.inventory.fault("read", down) // decided, and planning has to wait
			r := f.want(f.confirm(o), 202, "method", "pickup")
			if r.body["planned"] != false {
				t.Errorf("got %s", r.raw)
			}
			f.tick()
			f.want(f.confirm(o), 200, "method", "pickup") // a repeat
			if n := len(f.fulfilmentOrders(o)); n != 1 || f.orders.count("contact") != asked {
				t.Errorf("%d fulfilment orders, contact asked %d more times; the decision is stored once", n, f.orders.count("contact")-asked)
			}
			if by := value[string](f, `SELECT method_set_by::text FROM orders_seen WHERE order_id = $1`, o.id); by != f.staff.id {
				t.Errorf("decided by %s", by)
			}
		})
	}
	f := setup(t)
	shipping, _ := f.planned(1)
	f.want(f.confirm(shipping), 409, "code", "not_held")
	if got := value[string](f, `SELECT method FROM orders_seen WHERE order_id = $1`, shipping.id); got != "ship" {
		t.Errorf("method %q", got)
	}
	// Confirmed, and then something happens before it is planned.
	for status, version := range map[string]int64{"placed": 2, "cancelled": 3} {
		o := f.newOrder(true, []stock{{uuid.NewString(), 1}})
		f.see(o, "placed", 1)
		f.tick()
		f.inventory.fault("read", down)
		f.want(f.confirm(o), 202, "method", "pickup")
		if status == "placed" { // the goods left some other way: that is shown, not retried in silence
			f.inventory.ship(o.reservation, o.id, "shipment:other", []shipLine{{f.inventory.reservations[o.reservation].Lines[0].StockItemID, 1}})
			f.tick()
			f.want(f.confirm(o), 202, "problem", "inventory.already_shipped")
			continue
		}
		f.see(o, status, version)
		f.tick()
		f.want(f.confirm(o), 409, "code", "not_held")
	}
	gone := f.newOrder(true, []stock{{uuid.NewString(), 1}})
	f.see(gone, "placed", 1)
	f.tick()
	f.see(gone, "cancelled", 2)
	f.want(f.confirm(gone), 409, "code", "not_held")
}

// waiting makes a click-and-collect order that is ready, and returns the pickup.
func (f *fixture) waiting() (o order, fo, id string) {
	f.t.Helper()
	o = f.newOrder(true, []stock{{uuid.NewString(), 1}})
	f.see(o, "placed", 1)
	f.tick()
	f.want(f.confirm(o), 200, "method", "pickup")
	fo = f.fulfilmentOrders(o)[0]
	v := f.want(f.as(f.staff, "GET", "/v1/fulfilment-orders/"+fo, nil), 200, "method", "pickup")
	id = v.body["pickup"].(map[string]any)["id"].(string)
	f.want(f.as(f.staff, "POST", "/v1/pickups/"+id+"/ready", map[string]any{}), 200, "status", "ready")
	return o, fo, id
}

func (f *fixture) code(id string) string {
	f.t.Helper()
	return f.want(f.from("dispatcher", "/internal/v1/pickups/"+id+"/code", ""), 200, "", "").str("code")
}

func (f *fixture) collect(id, by, code string) res {
	f.t.Helper()
	b := map[string]string{"verified_by": by}
	if code != "" {
		b["code"] = code
	}
	return f.as(f.staff, "POST", "/v1/pickups/"+id+"/collect", b)
}

func wrong(code string) string {
	if code[0] == '9' {
		return "0" + code[1:]
	}
	return "9" + code[1:]
}

func TestClickAndCollect(t *testing.T) {
	f := setup(t)
	o, fo, id := f.waiting()
	code := f.code(id)
	if len(code) != 8 {
		t.Fatalf("code %q", code)
	}
	f.want(f.pack(fo, 1), 409, "code", "wrong_method")
	f.want(f.collect(id, "code", wrong(code)), 422, "code", "wrong_code")
	f.inventory.fault("ship", drop)
	f.want(f.collect(id, "code", code), 202, "status", "ready")           // inventory first (INV-F-2)
	f.want(f.collect(id, "code", wrong(code)), 422, "code", "wrong_code") // somebody else's code is still wrong
	f.wantEvents(map[string]int64{fulfilment.TypePickupReady: 1, fulfilment.TypePickupCollected: 0})
	f.exec(`UPDATE pickups SET next_attempt_at = now() WHERE id = $1`, id)
	f.svc.Pass(context.Background())
	f.want(f.collect(id, "code", code), 200, "status", "collected")
	f.want(f.collect(id, "code", wrong(code)), 422, "code", "wrong_code")
	if f.orderStatus(fo) != "fulfilled" || f.inventory.shipped(o.reservation) != 1 || f.orders.units(o.id) != 1 {
		t.Errorf("fulfilment order %s, inventory %d, orders %d", f.orderStatus(fo), f.inventory.shipped(o.reservation), f.orders.units(o.id))
	}
	f.wantEvents(map[string]int64{fulfilment.TypePickupCollected: 1})
	f.want(f.from("dispatcher", "/internal/v1/pickups/"+id+"/code", ""), 409, "code", "wrong_status")

	// The code is seen by nobody but dispatcher.
	all := f.as(f.staff, "GET", "/v1/fulfilment-orders/"+fo, nil).raw + f.from("support", "/internal/v1/orders/"+o.id+"/shipments", f.merchant).raw + f.log.all.String() +
		value[string](f, `SELECT string_agg(to_jsonb(p)::text, '') FROM pickups p WHERE tenant_id = $1`, f.tenant) +
		value[string](f, `SELECT string_agg(encode(payload, 'escape'), '') FROM outbox_events WHERE tenant_id = $1`, f.tenant)
	if strings.Contains(all, code) {
		t.Error("the collection code leaked")
	}
	f.nothingLeaked()
}

func TestGuessingACodeIsLimited(t *testing.T) {
	f := setup(t)
	_, _, id := f.waiting()
	code := f.code(id)
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() { f.collect(id, "code", wrong(code)) })
	}
	wg.Wait()
	if n := value[int](f, `SELECT code_failures FROM pickups WHERE id = $1`, id); n != 5 {
		t.Errorf("%d guesses, want 5", n)
	}
	f.want(f.collect(id, "code", code), 409, "code", "code_locked")
	f.want(f.collect(id, "id_check", code), 422, "code", "invalid_request")
	f.want(f.collect(id, "id_check", ""), 200, "status", "collected")
}

func TestPickupsEnd(t *testing.T) {
	f := setup(t)
	due := func(id string) {
		f.exec(`UPDATE pickups SET ready_at = now() - interval '3 days', collect_by = now() - interval '1 minute', next_attempt_at = now() WHERE id = $1`, id)
	}
	_, fo, id := f.waiting()
	due(id)
	f.want(f.collect(id, "id_check", ""), 409, "code", "wrong_status") // past its deadline, swept or not
	f.svc.Pass(context.Background())
	f.want(f.collect(id, "id_check", ""), 409, "code", "wrong_status")
	f.wantEvents(map[string]int64{fulfilment.TypePickupExpired: 1})
	if got := f.orderStatus(fo); got != "in_progress" {
		t.Errorf("expired: the fulfilment order is %s; staff cancel the order", got)
	}

	// The deadline passes while inventory's answer is on its way: the shopper has the goods.
	_, _, id = f.waiting()
	h := f.inventory.hold("ship")
	done := make(chan res)
	go func() { done <- f.collect(id, "id_check", "") }()
	<-h.arrived
	due(id)
	f.svc.Pass(context.Background())
	close(h.release)
	f.want(<-done, 200, "status", "collected")
	f.wantEvents(map[string]int64{fulfilment.TypePickupExpired: 1, fulfilment.TypePickupCollected: 1})

	// The order is cancelled while it waits.
	o, fo, id := f.waiting()
	f.inventory.cancel(o.reservation)
	f.see(o, "cancellation_pending", 2)
	f.tick()
	f.want(f.collect(id, "id_check", ""), 409, "code", "wrong_status")
	if got := f.orderStatus(fo); got != "cancelled" {
		t.Errorf("the fulfilment order is %s", got)
	}

	// Inventory refuses the collection: the goods stay, and the pickup can still be collected.
	o, _, id = f.waiting()
	f.inventory.set(o.reservation, "held")
	f.want(f.collect(id, "id_check", ""), 409, "code", "refused")
	f.inventory.set(o.reservation, "confirmed")
	f.want(f.collect(id, "id_check", ""), 200, "status", "collected")
}

func TestAccess(t *testing.T) {
	f := setup(t)
	o, fo := f.planned(1)
	id := f.parcel(fo, 1)
	_, _, pickup := f.waiting()
	viewer, bot, stranger, elsewhere := who{"user", uuid.NewString()}, who{"api_key", uuid.NewString()}, who{"user", uuid.NewString()}, who{"user", uuid.NewString()}
	other := uuid.NewString()
	f.merchantReplica(other)
	f.grant(viewer, "viewer", f.merchant)
	f.grant(bot, "admin", f.merchant)
	f.grant(elsewhere, "admin", other)
	m := "/v1/merchants/" + f.merchant
	type call struct {
		method, path string
		body         any
		act          bool
	}
	calls := []call{
		{"GET", m + "/fulfilment-orders", nil, false}, {"GET", m + "/fulfilment-problems", nil, false}, {"GET", m + "/carrier-accounts", nil, false},
		{"GET", "/v1/fulfilment-orders/" + fo, nil, false}, {"GET", "/v1/shipments/" + id, nil, false},
		{"GET", "/v1/shipments/" + id + "/label", nil, true}, {"POST", "/v1/fulfilment-orders/" + fo + "/shipments", f.packing(1), true},
		{"POST", "/v1/orders/" + o.id + "/confirm-pickup", nil, true},
		{"POST", "/v1/shipments/" + id + "/void", nil, true}, {"POST", "/v1/shipments/" + id + "/ship", nil, true},
		{"POST", "/v1/pickups/" + pickup + "/ready", map[string]any{}, true}, {"POST", "/v1/pickups/" + pickup + "/collect", map[string]string{"verified_by": "id_check"}, true},
		{"POST", m + "/carrier-accounts", map[string]string{"carrier": "sandbox", "mode": "sandbox", "credentials_ref": credentialsRef}, true},
		{"PATCH", "/v1/carrier-accounts/" + f.account, map[string]string{"status": "disabled"}, true},
	}
	for _, c := range calls {
		for p, want := range map[who][2]int{viewer: {200, 403}, bot: {200, 403}, stranger: {404, 404}, elsewhere: {404, 404}} {
			if r := f.as(p, c.method, c.path, c.body); r.status != want[map[bool]int{false: 0, true: 1}[c.act]] {
				t.Errorf("%s %s as %s: %d %s", c.method, c.path, p.typ, r.status, r.raw)
			}
		}
		// Another tenant, even with the same person in it.
		if r := f.as(f.boss, c.method, c.path, c.body, "X-Tenant-Id", uuid.NewString()); r.status != 404 {
			t.Errorf("%s %s from another tenant: %d %s", c.method, c.path, r.status, r.raw)
		}
		if r := f.as(f.boss, c.method, c.path, c.body, "X-Gateway-Token", "wrong"); r.status != 401 {
			t.Errorf("%s %s without the gateway: %d", c.method, c.path, r.status)
		}
	}
	f.want(f.as(f.staff, "PATCH", "/v1/carrier-accounts/"+f.account, map[string]string{"status": "disabled"}), 403, "code", "forbidden")
	everywhere := who{"user", uuid.NewString()}
	f.exec(`INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id)
		VALUES ($1, uuidv7(), 'user', $2, 'admin', NULL, 1, uuidv7())`, f.tenant, everywhere.id)
	for _, list := range []string{"/fulfilment-orders", "/fulfilment-problems", "/carrier-accounts"} {
		f.want(f.as(everywhere, "GET", m+list, nil), 200, "", "")
		f.want(f.as(everywhere, "GET", "/v1/merchants/"+uuid.NewString()+list, nil), 404, "code", "not_found") // not this tenant's
	}

	for _, c := range []struct {
		service, path, merchant string
		want                    int
	}{
		{"support", "/internal/v1/orders/" + o.id + "/shipments", f.merchant, 200},
		{"support", "/internal/v1/orders/" + o.id + "/shipments", "", 400},
		{"support", "/internal/v1/orders/" + o.id + "/shipments", other, 404},
		{"support", "/internal/v1/shipments/" + id, other, 404},
		{"support", "/internal/v1/pickups/" + pickup + "/code", f.merchant, 403},
		{"dispatcher", "/internal/v1/orders/" + o.id + "/shipments", "", 200},
		{"dispatcher", "/internal/v1/shipments/" + id, other, 404},
		{"dispatcher", "/internal/v1/pickups/" + pickup + "/code", other, 404},
		{"dispatcher", "/internal/v1/orders/" + uuid.NewString() + "/shipments", "", 404},
		{"checkout", "/internal/v1/shipments/" + id, f.merchant, 403},
	} {
		if r := f.from(c.service, c.path, c.merchant); r.status != c.want {
			t.Errorf("%s %s for %q: %d %s", c.service, c.path, c.merchant, r.status, r.raw)
		}
	}
	if r := f.send(f.request("GET", f.srv.URL+"/internal/v1/shipments/"+id, nil, map[string]string{"X-Caller-Service": "dispatcher"})); r.status != 401 {
		t.Errorf("without the service token: %d", r.status)
	}
}

// A sender who never finishes its bodies holds up its own account, and at most its own tenant.
func TestSlowWebhooksHoldUpOnlyTheirOwn(t *testing.T) {
	f := setup(t)
	other := uuid.NewString()
	f.exec(`INSERT INTO carrier_accounts (tenant_id, id, merchant_id, carrier, mode, credentials_ref, webhook_secret_ref)
		VALUES ($1, $2, $3, 'sandbox', 'sandbox', $4, $5)`, f.tenant, other, f.merchant, credentialsRef, webhookRef)
	slow := func(account string, n int) {
		for range n {
			body, w := io.Pipe()
			t.Cleanup(func() { _ = w.Close() })
			req, _ := http.NewRequest("POST", f.hooks.URL+"/webhooks/carriers/"+account, body)
			go func() { _, _ = w.Write([]byte("{")) }() // the client sends nothing before the first byte
			go func() {
				if r, err := http.DefaultClient.Do(req); err == nil {
					_ = r.Body.Close()
				}
			}()
		}
	}
	slow(f.account, 50)
	slow(strings.ToUpper(f.account), 50) // the same account
	busy := false
	for range 100 {
		slow(f.account, 1) // the probe itself may have taken the last slot while the others were turned away
		if busy = f.hook(f.account, "mine", "SBXNOBODY", "IN_TRANSIT", time.Now(), webhookSecret).status == 503; busy {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !busy {
		t.Error("one account may hold every slot")
	}
	f.want(f.hook(other, "theirs", "SBXNOBODY", "IN_TRANSIT", time.Now(), webhookSecret), 200, "", "")
	stranger := &fixture{t: t, admin: f.admin, hooks: f.hooks, tenant: uuid.NewString(), merchant: uuid.NewString()}
	stranger.merchantReplica(stranger.merchant)
	theirs := uuid.NewString()
	f.exec(`INSERT INTO carrier_accounts (tenant_id, id, merchant_id, carrier, mode, credentials_ref, webhook_secret_ref)
		VALUES ($1, $2, $3, 'sandbox', 'sandbox', $4, $5)`, stranger.tenant, theirs, stranger.merchant, credentialsRef, webhookRef)
	for range 9 { // one tenant with many accounts
		more := uuid.NewString()
		f.exec(`INSERT INTO carrier_accounts (tenant_id, id, merchant_id, carrier, mode, credentials_ref, webhook_secret_ref)
			VALUES ($1, $2, $3, 'sandbox', 'sandbox', $4, $5)`, f.tenant, more, f.merchant, credentialsRef, webhookRef)
		slow(more, 8)
	}
	time.Sleep(200 * time.Millisecond) // let them take what they can
	if r := f.hook(theirs, "theirs", "SBXNOBODY", "IN_TRANSIT", time.Now(), webhookSecret); r.status == 503 && strings.Contains(r.raw, "busy") {
		t.Error("one tenant may hold every slot")
	}
}

func TestCarrierAccounts(t *testing.T) {
	f := setup(t)
	path := "/v1/merchants/" + f.merchant + "/carrier-accounts"
	body := map[string]string{"carrier": "sandbox", "mode": "sandbox", "credentials_ref": credentialsRef, "webhook_secret_ref": webhookRef}
	with := func(k, v string) map[string]string {
		c := map[string]string{}
		for a, b := range body {
			c[a] = b
		}
		c[k] = v
		return c
	}
	k := uuid.NewString()
	id := f.want(f.as(f.boss, "POST", path, body, "Idempotency-Key", k), 201, "status", "active").str("id")
	f.want(f.as(f.boss, "POST", path, body, "Idempotency-Key", k), 200, "id", id)
	for _, bad := range []map[string]string{with("carrier", "pigeon"), with("mode", "live"), with("credentials_ref", "sk_pasted_secret"), with("credentials_ref", ""),
		with("credentials_ref", "vault://somebody/else"), with("webhook_secret_ref", "vault://somebody/else")} {
		r := f.want(f.as(f.boss, "POST", path, bad), 422, "code", "invalid_request")
		if strings.Contains(r.raw, "sk_pasted") {
			t.Error("the answer quotes a pasted secret")
		}
	}
	_, fo := f.planned(2)
	parcel := f.parcel(fo, 1)
	f.want(f.as(f.boss, "PATCH", "/v1/carrier-accounts/"+f.account, map[string]string{"status": "disabled"}), 200, "status", "disabled")
	f.want(f.pack(fo, 1), 409, "code", "carrier_unavailable")
	f.want(f.ship(parcel), 200, "status", "shipped") // a labelled parcel still goes
}

func TestPickingQueuePages(t *testing.T) {
	f := setup(t)
	want := map[string]bool{}
	for range 5 {
		_, fo := f.planned(1)
		want[fo] = true
	}
	after := ""
	for page := 0; page < 4; page++ {
		r := f.want(f.as(f.staff, "GET", "/v1/merchants/"+f.merchant+"/fulfilment-orders?status=open&limit=2&after="+after, nil), 200, "", "")
		for _, i := range r.body["items"].([]any) {
			id := i.(map[string]any)["id"].(string)
			if !want[id] {
				t.Errorf("%s is listed twice or is not ours", id)
			}
			delete(want, id)
		}
		if after = r.str("next_after"); after == "" {
			break
		}
	}
	if len(want) != 0 {
		t.Errorf("%d fulfilment orders were never listed", len(want))
	}
	f.want(f.as(f.staff, "GET", "/v1/merchants/"+f.merchant+"/fulfilment-orders?status=lost", nil), 422, "", "")
}
