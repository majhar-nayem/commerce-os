//go:build integration

// Package integration runs the inventory service against a real PostgreSQL with its migrations
// applied, as the runtime roles under forced row-level security, through the HTTP API. Run it with
// scripts/integration.sh, which starts the database and sets:
//
//	INVENTORY_TEST_APP_URL    a login in app_rw
//	INVENTORY_TEST_MAINT_URL  a login in svc_maintenance (sweeper)
//	INVENTORY_TEST_ADMIN_URL  the superuser, used only to seed replicas and to inspect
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
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/services/inventory/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/inventory"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/replica"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

const (
	gatewayToken = "integration-gateway-token-0123456789"
	serviceToken = "integration-service-token-ABCDEFGHIJ"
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

// testLog sends the service's log to the test's output, shown when a test fails.
type testLog struct{ t *testing.T }

func (w testLog) Write(b []byte) (int, error) {
	w.t.Log(strings.TrimSpace(string(b)))
	return len(b), nil
}

type principal struct{ typ, id string }

type fixture struct {
	t                         *testing.T
	admin                     *pgxpool.Pool
	st                        *store.Store
	svc                       *inventory.Service
	srv                       *httptest.Server
	tenant, merchant, other   string
	mgr, reader, stranger, om principal // manager, read-only support agent, nobody, the other merchant's manager
}

func setup(t *testing.T) *fixture {
	t.Helper()
	admin := pool(t, "INVENTORY_TEST_ADMIN_URL", "")
	app := pool(t, "INVENTORY_TEST_APP_URL", "app_rw")
	maint := pool(t, "INVENTORY_TEST_MAINT_URL", "svc_maintenance")
	log := slog.New(slog.NewTextHandler(testLog{t}, nil))
	st := store.New(app, maint)
	if _, err := st.EnsurePartitions(context.Background()); err != nil {
		t.Fatal(err)
	}
	f := &fixture{t: t, admin: admin, st: st, tenant: uuid.NewString(), merchant: uuid.NewString(), other: uuid.NewString(),
		mgr: principal{"user", uuid.NewString()}, reader: principal{"user", uuid.NewString()},
		stranger: principal{"user", uuid.NewString()}, om: principal{"api_key", uuid.NewString()}}
	f.svc = &inventory.Service{Store: st, Log: log}
	api := &httpapi.API{Service: f.svc, Store: st, GatewayToken: gatewayToken, ServiceToken: serviceToken, Ready: st.Ping, Log: log}
	f.srv = httptest.NewServer(api.Handler())
	t.Cleanup(f.srv.Close)
	f.addMerchant(f.merchant, "active")
	f.addMerchant(f.other, "active")
	f.bind(f.mgr, "inventory_manager", f.merchant)
	f.bind(f.reader, "support_agent", f.merchant)
	f.bind(f.om, "inventory_manager", f.other)
	f.bind(f.stranger, "viewer", uuid.NewString()) // a role in the tenant, on some other merchant
	return f
}

func (f *fixture) addMerchant(id, status string) {
	f.exec(`INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor,
		review_variance_threshold_minor, status, source_version, source_event_id)
		VALUES ($1, $2, 'Asia/Dhaka', 'BDT', 0, 0, $3, 1, uuidv7())`, f.tenant, id, status)
}

func (f *fixture) bind(p principal, role, merchant string) {
	f.exec(`INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id,
		source_version, source_event_id) VALUES ($1, uuidv7(), $2, $3, $4, $5, 1, uuidv7())`, f.tenant, p.typ, p.id, role, merchant)
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.admin.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("%s: %v", strings.Fields(sql)[0], err)
	}
}

func (f *fixture) count(sql string, args ...any) int64 {
	f.t.Helper()
	var n int64
	if err := f.admin.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatalf("count: %v", err)
	}
	return n
}

// events counts this tenant's outbox events of one type.
func (f *fixture) events(typ string) int64 {
	return f.count(`SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`, f.tenant, typ)
}

// product puts a product with its variants into the catalog replica, as the consumer would.
func (f *fixture) product(merchant, status string, version int64, variants ...replica.Variant) string {
	f.t.Helper()
	id := uuid.NewString()
	f.apply(replica.Snapshot{EventID: uuid.NewString(), TenantID: f.tenant, ProductID: id, MerchantID: merchant,
		Status: status, Version: version, Variants: variants})
	return id
}

func (f *fixture) apply(s replica.Snapshot) bool {
	f.t.Helper()
	res, err := replica.Apply(context.Background(), f.st, s)
	if err != nil {
		f.t.Fatal(err)
	}
	return res.Applied
}

type res struct {
	status int
	body   map[string]any
	header http.Header
}

func (f *fixture) do(method, path string, body any, h map[string]string) res {
	f.t.Helper()
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case string:
		rd = strings.NewReader(b)
	default:
		raw, err := json.Marshal(b)
		if err != nil {
			f.t.Fatal(err)
		}
		rd = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, f.srv.URL+path, rd)
	if err != nil {
		f.t.Fatal(err)
	}
	for k, v := range h {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer resp.Body.Close()
	out := res{status: resp.StatusCode, header: resp.Header}
	raw, _ := io.ReadAll(resp.Body)
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &out.body); err != nil {
			f.t.Fatalf("%s %s: %s", method, path, raw)
		}
	}
	return out
}

func (f *fixture) console(p principal, method, path string, body any, key string) res {
	h := map[string]string{"X-Gateway-Token": gatewayToken, "X-Tenant-Id": f.tenant, "X-Principal-Type": p.typ,
		"X-Principal-Id": p.id}
	if key != "" {
		h["Idempotency-Key"] = key
	}
	return f.do(method, path, body, h)
}

func (f *fixture) internal(service, method, path string, body any) res {
	return f.do(method, path, body, map[string]string{"Authorization": "Bearer " + serviceToken,
		"X-Tenant-Id": f.tenant, "X-Caller-Service": service})
}

func (f *fixture) shop(path string) res {
	return f.do(http.MethodGet, path, nil, map[string]string{"X-Gateway-Token": gatewayToken, "X-Tenant-Id": f.tenant})
}

func want(t *testing.T, r res, status int, code string) {
	t.Helper()
	if r.status != status || (code != "" && r.body["code"] != code) {
		t.Fatalf("got %d %v, want %d %s", r.status, r.body, status, code)
	}
}

func str(m map[string]any, k string) string { s, _ := m[k].(string); return s }
func num(m map[string]any, k string) int64  { n, _ := m[k].(float64); return int64(n) }

func key() string { return "k-" + uuid.NewString() }

// location creates a location and returns its id.
func (f *fixture) location(p principal, merchant, code, kind string, pickup bool) string {
	f.t.Helper()
	r := f.console(p, "POST", "/v1/merchants/"+merchant+"/locations",
		map[string]any{"code": code, "name": code + " site", "kind": kind, "country": "BD", "pickup_enabled": pickup}, key())
	want(f.t, r, 201, "")
	return str(r.body, "id")
}

// stock creates a stock item and receives units into it.
func (f *fixture) stock(p principal, merchant, variant, location string, units int64, extra map[string]any) string {
	f.t.Helper()
	body := map[string]any{"variant_id": variant, "location_id": location}
	for k, v := range extra {
		body[k] = v
	}
	r := f.console(p, "POST", "/v1/merchants/"+merchant+"/stock-items", body, "")
	want(f.t, r, 201, "")
	id := str(r.body, "id")
	if units > 0 {
		want(f.t, f.console(p, "POST", "/v1/stock-items/"+id+"/movements",
			map[string]any{"kind": "receive", "quantity": units, "reference": "PO-1"}, key()), 201, "")
	}
	return id
}

func (f *fixture) item(id string) map[string]any {
	f.t.Helper()
	r := f.console(f.mgr, "GET", "/v1/stock-items/"+id, nil, "")
	if r.status == 404 {
		r = f.console(f.om, "GET", "/v1/stock-items/"+id, nil, "")
	}
	want(f.t, r, 200, "")
	return r.body
}

// ledgerBalances checks INV-STK-2 for the tenant: Σ movement deltas = the cached quantities, per item.
func (f *fixture) ledgerBalances() {
	f.t.Helper()
	if n := f.count(`
		SELECT count(*) FROM stock_items s
		 WHERE s.tenant_id = $1 AND (s.on_hand, s.reserved) IS DISTINCT FROM (
		   SELECT (coalesce(sum(delta_on_hand), 0)::bigint, coalesce(sum(delta_reserved), 0)::bigint) FROM stock_movements m
		    WHERE m.tenant_id = s.tenant_id AND m.stock_item_id = s.id)`, f.tenant); n != 0 {
		f.t.Fatalf("INV-STK-2: %d stock items disagree with their ledger", n)
	}
}

func TestStockItemsAndMovements(t *testing.T) {
	f := setup(t)
	v1, v2 := uuid.NewString(), uuid.NewString()
	f.product(f.merchant, "published", 1, replica.Variant{ID: v1, SKU: "TEE-S", Status: "active"},
		replica.Variant{ID: v2, SKU: "TEE-M", Status: "archived"})
	loc := f.location(f.mgr, f.merchant, "DHK-1", "warehouse", false)

	want(t, f.console(f.mgr, "POST", "/v1/merchants/"+f.merchant+"/locations",
		map[string]any{"code": "DHK-1", "name": "again", "kind": "warehouse", "country": "BD"}, key()), 409, "location_code_taken")
	want(t, f.console(f.mgr, "POST", "/v1/merchants/"+f.merchant+"/locations",
		map[string]any{"code": "W-2", "name": "x", "kind": "warehouse", "country": "BD", "pickup_enabled": true}, key()), 422, "invalid_request")
	want(t, f.console(f.reader, "POST", "/v1/merchants/"+f.merchant+"/locations",
		map[string]any{"code": "W-3", "name": "x", "kind": "warehouse", "country": "BD"}, key()), 403, "forbidden")
	want(t, f.console(f.stranger, "GET", "/v1/merchants/"+f.merchant+"/locations", nil, ""), 404, "not_found")

	// Fulfilment asks whether goods can be collected at a location.
	shop := f.location(f.mgr, f.merchant, "SHOP-1", "store", true)
	for id, pickup := range map[string]bool{shop: true, loc: false} {
		r := f.internal("fulfilment", "GET", "/internal/v1/locations/"+id, nil)
		want(t, r, 200, "")
		if r.body["id"] != id || r.body["merchant_id"] != f.merchant || r.body["pickup_enabled"] != pickup || r.body["status"] != "active" {
			t.Fatalf("location: %v", r.body)
		}
	}
	want(t, f.internal("fulfilment", "GET", "/internal/v1/locations/"+uuid.NewString(), nil), 404, "not_found")
	want(t, f.internal("fulfilment", "GET", "/internal/v1/locations/nonsense", nil), 404, "not_found")
	want(t, f.internal("checkout", "GET", "/internal/v1/locations/"+shop, nil), 403, "forbidden")

	// Stock items only for variants the replica knows, active, of this merchant.
	want(t, f.console(f.mgr, "POST", "/v1/merchants/"+f.merchant+"/stock-items",
		map[string]any{"variant_id": uuid.NewString(), "location_id": loc}, ""), 409, "variant_unknown")
	want(t, f.console(f.mgr, "POST", "/v1/merchants/"+f.merchant+"/stock-items",
		map[string]any{"variant_id": v2, "location_id": loc}, ""), 409, "variant_archived")
	item := f.stock(f.mgr, f.merchant, v1, loc, 10, map[string]any{"low_stock_threshold": 3})
	want(t, f.console(f.mgr, "POST", "/v1/merchants/"+f.merchant+"/stock-items",
		map[string]any{"variant_id": v1, "location_id": loc}, ""), 409, "stock_item_exists")
	if it := f.item(item); num(it, "on_hand") != 10 || num(it, "available") != 10 {
		t.Fatalf("after receiving: %v", it)
	}
	if f.events(inventory.TypeStockAdjusted) != 1 || f.events(inventory.TypeAvailabilityChanged) != 1 {
		t.Fatal("receiving into an empty item announces the movement and that it is now in stock")
	}

	// Adjustments are signed and need a reason; on hand never goes below zero.
	mv := "/v1/stock-items/" + item + "/movements"
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "adjust", "quantity": -2}, key()), 422, "invalid_request")
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "adjust", "quantity": -8, "reason": "cycle count"}, key()), 201, "")
	if f.events(inventory.TypeStockLow) != 1 {
		t.Fatal("falling to 2 with a threshold of 3 announces low stock once")
	}
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "adjust", "quantity": -3, "reason": "damaged in transit"}, key()), 409, "insufficient_stock")
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "reserve", "quantity": 1}, key()), 422, "invalid_request")
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "receive", "quantity": 1}, ""), 400, "idempotency_key_required")

	// An idempotent retry replays and does not receive twice.
	k := key()
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "receive", "quantity": 5, "reference": "PO-2"}, k), 201, "")
	again := f.console(f.mgr, "POST", mv, map[string]any{"kind": "receive", "quantity": 5, "reference": "PO-2"}, k)
	want(t, again, 201, "")
	if again.header.Get("Idempotent-Replayed") != "true" || num(f.item(item), "on_hand") != 7 {
		t.Fatalf("replay: %v %v", again.body, f.item(item))
	}
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "receive", "quantity": 6}, k), 422, "idempotency_key_reused")

	// A return restocked from the console counts once per reference, whatever the idempotency key.
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "return_restock", "quantity": 1}, key()), 422, "invalid_request")
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "return_restock", "quantity": 1, "reference": "RMA-7"}, key()), 201, "")
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "return_restock", "quantity": 1, "reference": "RMA-7"}, key()), 201, "")
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "return_restock", "quantity": 2, "reference": "RMA-7"}, key()), 409, "reference_reused")
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "adjust", "quantity": -1, "reason": "restock test undone"}, key()), 201, "")

	// The reader sees stock but cannot change it; the stranger learns nothing.
	want(t, f.console(f.reader, "GET", "/v1/stock-items/"+item, nil, ""), 200, "")
	want(t, f.console(f.reader, "POST", mv, map[string]any{"kind": "receive", "quantity": 1}, key()), 403, "forbidden")
	want(t, f.console(f.stranger, "GET", "/v1/stock-items/"+item, nil, ""), 404, "not_found")
	want(t, f.console(f.om, "GET", "/v1/stock-items/"+item, nil, ""), 404, "not_found")

	list := f.console(f.mgr, "GET", mv+"?limit=2", nil, "")
	want(t, list, 200, "")
	if ms, _ := list.body["movements"].([]any); len(ms) != 2 || str(list.body, "next_after") == "" {
		t.Fatalf("movement page: %v", list.body)
	}
	all := f.console(f.mgr, "GET", mv, nil, "").body["movements"].([]any)
	newest := f.console(f.mgr, "GET", mv+"?limit=2&order=newest", nil, "")
	want(t, newest, 200, "")
	older := f.console(f.mgr, "GET", mv+"?order=newest&after="+str(newest.body, "next_after"), nil, "").body["movements"].([]any)
	back := append(newest.body["movements"].([]any), older...)
	slices.Reverse(back)
	if len(all) < 3 || !reflect.DeepEqual(all, back) {
		t.Fatalf("the ledger from its end is not the ledger turned round: %v, %v", all, back)
	}
	want(t, f.console(f.mgr, "GET", mv+"?order=oldest", nil, ""), 422, "invalid_request")

	// Settings move from the settings version read, and stock moving meanwhile is no conflict; the
	// backorder limit extends what can be reserved.
	v := num(f.item(item), "settings_version")
	want(t, f.console(f.mgr, "POST", mv, map[string]any{"kind": "receive", "quantity": 1, "reference": "PO-3"}, key()), 201, "")
	want(t, f.console(f.mgr, "PATCH", "/v1/stock-items/"+item, map[string]any{"settings_version": v + 1, "backorder_limit": 5}, ""), 409, "version_conflict")
	r := f.console(f.mgr, "PATCH", "/v1/stock-items/"+item, map[string]any{"settings_version": v, "backorder_limit": 5}, "")
	want(t, r, 200, "")
	if num(r.body, "available") != 13 || num(r.body, "settings_version") != v+1 {
		t.Fatalf("backorder: %v", r.body)
	}
	f.ledgerBalances()
}

// The console's stock list: what an item is called comes from the catalog replica, and the filters
// narrow a merchant's own items only.
func TestStockListFilters(t *testing.T) {
	f := setup(t)
	tee, big, mug, foreign := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	tees := f.product(f.merchant, "published", 1, replica.Variant{ID: tee, SKU: "TEE_S", Status: "active"},
		replica.Variant{ID: big, SKU: "TEE-XL", Status: "active"})
	mugs := f.product(f.merchant, "draft", 1, replica.Variant{ID: mug, SKU: "Mug", Status: "active"})
	f.product(f.other, "published", 1, replica.Variant{ID: foreign, SKU: "TEE-OTHER", Status: "active"})
	loc := f.location(f.mgr, f.merchant, "DHK-1", "warehouse", false)
	low := f.stock(f.mgr, f.merchant, tee, loc, 3, map[string]any{"low_stock_threshold": 3})
	out := f.stock(f.mgr, f.merchant, big, loc, 0, nil)
	fine := f.stock(f.mgr, f.merchant, mug, loc, 9, map[string]any{"low_stock_threshold": 3})
	f.stock(f.om, f.other, foreign, f.location(f.om, f.other, "DHK-1", "warehouse", false), 0, nil)

	for query, ids := range map[string][]string{
		"":                                {low, out, fine},
		"?product_id=" + tees:             {low, out},
		"?product_id=" + mugs:             {fine},
		"?sku=tee":                        {low, out},
		"?sku=E_S":                        {low}, // an underscore is itself, not any letter
		"?sku=%25":                        {},
		"?level=low":                      {low},
		"?level=out":                      {out},
		"?level=out&product_id=" + mugs:   {},
		"?sku=tee&limit=1":                {low},
		"?sku=tee&limit=1&after=" + low:   {out},
		"?product_id=" + uuid.NewString(): {},
	} {
		r := f.console(f.reader, "GET", "/v1/merchants/"+f.merchant+"/stock-items"+query, nil, "")
		want(t, r, 200, "")
		got := []string{}
		for _, x := range r.body["stock_items"].([]any) {
			got = append(got, str(x.(map[string]any), "id"))
		}
		if !slices.Equal(got, ids) {
			t.Errorf("%q: got %v, want %v", query, got, ids)
		}
	}
	if it := f.item(low); str(it, "sku") != "TEE_S" || str(it, "product_id") != tees || str(it, "variant_status") != "active" {
		t.Fatalf("an item is named: %v", it)
	}
	want(t, f.console(f.reader, "GET", "/v1/merchants/"+f.merchant+"/stock-items?level=high", nil, ""), 422, "invalid_request")
	want(t, f.console(f.reader, "GET", "/v1/merchants/"+f.merchant+"/stock-items?product_id=x", nil, ""), 422, "invalid_request")
	want(t, f.console(f.stranger, "GET", "/v1/merchants/"+f.merchant+"/stock-items?sku=tee", nil, ""), 404, "not_found")
}

func TestReservationLifecycle(t *testing.T) {
	f := setup(t)
	v1, v2 := uuid.NewString(), uuid.NewString()
	f.product(f.merchant, "published", 1, replica.Variant{ID: v1, SKU: "MUG", Status: "active"},
		replica.Variant{ID: v2, SKU: "CAP", Status: "active"})
	a := f.location(f.mgr, f.merchant, "A-1", "warehouse", false)
	b := f.location(f.mgr, f.merchant, "B-1", "warehouse", false)
	itemA := f.stock(f.mgr, f.merchant, v1, a, 2, nil)
	itemB := f.stock(f.mgr, f.merchant, v1, b, 5, nil)
	capItem := f.stock(f.mgr, f.merchant, v2, a, 1, nil)

	// The merchant's stock filters by location and by variant, and pages by id.
	list := func(q string) []any {
		r := f.console(f.mgr, "GET", "/v1/merchants/"+f.merchant+"/stock-items"+q, nil, "")
		want(t, r, 200, "")
		items, _ := r.body["stock_items"].([]any)
		return items
	}
	if n := len(list("?location_id=" + a)); n != 2 {
		t.Fatalf("location A holds 2 items, listed %d", n)
	}
	if got := list("?variant_id=" + v1 + "&location_id=" + b); len(got) != 1 || str(got[0].(map[string]any), "id") != itemB {
		t.Fatalf("variant at B: %v", got)
	}
	if first := list("?limit=1"); len(first) != 1 || len(list("?after="+str(first[0].(map[string]any), "id"))) != 2 {
		t.Fatal("paging by id")
	}

	checkout := "checkout:" + uuid.NewString()
	body := map[string]any{"merchant_id": f.merchant, "owner": checkout,
		"lines": []map[string]any{{"variant_id": v1, "quantity": 3}, {"variant_id": v2, "quantity": 1}}}
	r := f.internal("checkout", "POST", "/internal/v1/reservations", body)
	want(t, r, 201, "")
	res := str(r.body, "id")
	if r.body["status"] != "held" || r.body["expires_at"] == nil {
		t.Fatalf("reserve: %v", r.body)
	}
	// A variant alone goes to the location that can cover it: B has 5, A only 2.
	if num(f.item(itemB), "reserved") != 3 || num(f.item(itemA), "reserved") != 0 || num(f.item(capItem), "available") != 0 {
		t.Fatal("the 3 mugs should be held at B and the cap at A")
	}
	// Three receipts made three items sellable; the reservation sold the cap out.
	if f.events(inventory.TypeStockReserved) != 1 || f.events(inventory.TypeAvailabilityChanged) != 4 {
		t.Fatalf("events: reserved %d availability %d", f.events(inventory.TypeStockReserved), f.events(inventory.TypeAvailabilityChanged))
	}

	// INV-STK-3: the same owner and lines replay; other lines are refused.
	again := f.internal("checkout", "POST", "/internal/v1/reservations", body)
	want(t, again, 200, "")
	if again.header.Get("Idempotent-Replayed") != "true" || str(again.body, "id") != res || num(f.item(itemB), "reserved") != 3 {
		t.Fatalf("replay: %v", again.body)
	}
	body2 := map[string]any{"merchant_id": f.merchant, "owner": checkout, "lines": []map[string]any{{"variant_id": v1, "quantity": 1}}}
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", body2), 409, "owner_reused")

	// STK-1: a shortage reserves nothing and names the variant.
	short := f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": "checkout:" + uuid.NewString(), "lines": []map[string]any{{"variant_id": v1, "quantity": 1}, {"variant_id": v2, "quantity": 1}}})
	want(t, short, 409, "out_of_stock")
	if vs, _ := short.body["variants"].([]any); len(vs) != 1 || vs[0] != v2 {
		t.Fatalf("out of stock: %v", short.body)
	}
	if num(f.item(itemA), "reserved") != 0 {
		t.Fatal("the failed reservation must leave no hold")
	}
	// Two lines that land on one stock item are refused: a retry could not be recognised.
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": "checkout:" + uuid.NewString(), "lines": []map[string]any{{"stock_item_id": itemA, "quantity": 1},
			{"variant_id": v1, "location_id": a, "quantity": 1}}}), 422, "invalid_request")
	// A named stock item is taken from there or not at all.
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": "checkout:" + uuid.NewString(), "lines": []map[string]any{{"stock_item_id": itemA, "quantity": 3}}}), 409, "out_of_stock")

	// Confirm at the pivot; retries replay; another order is refused.
	order := uuid.NewString()
	path := "/internal/v1/reservations/" + res
	want(t, f.internal("checkout", "POST", path+"/confirm", map[string]any{"order_id": order}), 200, "")
	rc := f.internal("checkout", "POST", path+"/confirm", map[string]any{"order_id": order})
	want(t, rc, 200, "")
	if rc.header.Get("Idempotent-Replayed") != "true" || rc.body["status"] != "confirmed" || rc.body["expires_at"] != nil {
		t.Fatalf("confirm replay: %v", rc.body)
	}
	want(t, f.internal("checkout", "POST", path+"/confirm", map[string]any{"order_id": uuid.NewString()}), 409, "cannot_confirm")
	want(t, f.internal("checkout", "POST", path+"/release", nil), 409, "reservation_confirmed")
	if f.events(inventory.TypeReservationConfirmed) != 1 {
		t.Fatal("one confirmation, announced once")
	}

	// Ship part of it; a shipment applies once per reference and quantity.
	ship := map[string]any{"order_id": order, "shipment_ref": "SHP-1", "lines": []map[string]any{{"stock_item_id": itemB, "quantity": 2}}}
	want(t, f.internal("checkout", "POST", path+"/ship", ship), 403, "forbidden")
	want(t, f.internal("fulfilment", "POST", path+"/ship", map[string]any{"order_id": uuid.NewString(), "shipment_ref": "SHP-1",
		"lines": []map[string]any{{"stock_item_id": itemB, "quantity": 2}}}), 409, "order_mismatch")
	want(t, f.internal("fulfilment", "POST", path+"/ship", ship), 200, "")
	rs := f.internal("fulfilment", "POST", path+"/ship", ship)
	want(t, rs, 200, "")
	if rs.header.Get("Idempotent-Replayed") != "true" {
		t.Fatal("the same shipment again changes nothing")
	}
	want(t, f.internal("fulfilment", "POST", path+"/ship", map[string]any{"order_id": order, "shipment_ref": "SHP-1",
		"lines": []map[string]any{{"stock_item_id": itemB, "quantity": 1}}}), 409, "shipment_reused")
	want(t, f.internal("fulfilment", "POST", path+"/ship", map[string]any{"order_id": order, "shipment_ref": "SHP-2",
		"lines": []map[string]any{{"stock_item_id": itemB, "quantity": 2}}}), 409, "exceeds_reserved")
	if it := f.item(itemB); num(it, "on_hand") != 3 || num(it, "reserved") != 1 {
		t.Fatalf("after shipping 2: %v", it)
	}
	// INV-O-4: once anything shipped, the order cannot be cancelled here.
	want(t, f.internal("orders", "POST", path+"/cancel", map[string]any{"order_id": order}), 409, "already_shipped")

	// Shipping the rest fulfils it.
	want(t, f.internal("fulfilment", "POST", path+"/ship", map[string]any{"order_id": order, "shipment_ref": "SHP-3",
		"lines": []map[string]any{{"stock_item_id": itemB, "quantity": 1}, {"stock_item_id": capItem, "quantity": 1}}}), 200, "")
	done := f.internal("orders", "GET", path, nil)
	want(t, done, 200, "")
	if done.body["status"] != "fulfilled" || f.events(inventory.TypeStockShipped) != 2 {
		t.Fatalf("fulfilled: %v, shipped events %d", done.body["status"], f.events(inventory.TypeStockShipped))
	}
	byOwner := f.internal("support", "GET", "/internal/v1/reservations?owner="+checkout, nil)
	want(t, byOwner, 200, "")
	if str(byOwner.body, "id") != res {
		t.Fatal("lookup by owner")
	}
	f.ledgerBalances()
}

func TestReleaseExpiryAndCancel(t *testing.T) {
	f := setup(t)
	v := uuid.NewString()
	f.product(f.merchant, "published", 1, replica.Variant{ID: v, SKU: "PEN", Status: "active"})
	loc := f.location(f.mgr, f.merchant, "W-1", "warehouse", false)
	item := f.stock(f.mgr, f.merchant, v, loc, 4, nil)
	reserve := func(owner string, q int) string {
		r := f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
			"owner": owner, "lines": []map[string]any{{"stock_item_id": item, "quantity": q}}})
		want(t, r, 201, "")
		return str(r.body, "id")
	}

	// Release returns exactly the reserved quantity, once.
	r1 := reserve("checkout:"+uuid.NewString(), 3)
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations/"+r1+"/release", nil), 200, "")
	rr := f.internal("checkout", "POST", "/internal/v1/reservations/"+r1+"/release", nil)
	if rr.header.Get("Idempotent-Replayed") != "true" || num(f.item(item), "reserved") != 0 {
		t.Fatalf("release replay: %v", rr.body)
	}
	if f.events(inventory.TypeReservationReleased) != 1 {
		t.Fatal("one release, announced once")
	}

	// Expiry: the sweeper gives back holds past their time, once, and never confirmed ones.
	owner := "checkout:" + uuid.NewString()
	r2 := reserve(owner, 2)
	r3 := reserve("checkout:"+uuid.NewString(), 1)
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations/"+r3+"/confirm", map[string]any{"order_id": uuid.NewString()}), 200, "")
	f.exec(`UPDATE reservations SET expires_at = now() - interval '1 second' WHERE id = $1`, r2)
	// Past its time, a hold is over even before the sweeper gets to it.
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": owner, "lines": []map[string]any{{"stock_item_id": item, "quantity": 2}}}), 409, "reservation_ended")
	if n, _, err := f.svc.ExpireDue(context.Background(), 100); err != nil || n < 1 {
		t.Fatalf("sweep: %d %v", n, err)
	}
	if st := f.internal("checkout", "GET", "/internal/v1/reservations/"+r2, nil).body["status"]; st != "expired" {
		t.Fatalf("status %v", st)
	}
	if num(f.item(item), "reserved") != 1 || f.events(inventory.TypeReservationExpired) != 1 {
		t.Fatal("expiry returned the 2 held units; the confirmed unit stays reserved")
	}
	if _, _, err := f.svc.ExpireDue(context.Background(), 100); err != nil || f.events(inventory.TypeReservationExpired) != 1 {
		t.Fatal("a second sweep expires nothing more of this tenant")
	}
	// The ended owner cannot hold again: the next attempt needs a new owner id.
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": owner, "lines": []map[string]any{{"stock_item_id": item, "quantity": 2}}}), 409, "reservation_ended")

	// Cancel: only for the order it was confirmed for; then once.
	order := uuid.NewString()
	r4 := reserve("checkout:"+uuid.NewString(), 2)
	want(t, f.internal("orders", "POST", "/internal/v1/reservations/"+r4+"/cancel", map[string]any{"order_id": order}), 409, "not_confirmed")
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations/"+r4+"/confirm", map[string]any{"order_id": order}), 200, "")
	want(t, f.internal("orders", "POST", "/internal/v1/reservations/"+r4+"/cancel", map[string]any{"order_id": uuid.NewString()}), 409, "order_mismatch")
	want(t, f.internal("orders", "POST", "/internal/v1/reservations/"+r4+"/cancel", map[string]any{"order_id": order}), 200, "")
	rc := f.internal("orders", "POST", "/internal/v1/reservations/"+r4+"/cancel", map[string]any{"order_id": order})
	if rc.header.Get("Idempotent-Replayed") != "true" || num(f.item(item), "reserved") != 1 {
		t.Fatalf("cancel replay: %v %v", rc.body, f.item(item))
	}
	f.ledgerBalances()
}

func TestTransfersRestockAndMerchantIsolation(t *testing.T) {
	f := setup(t)
	v, ov := uuid.NewString(), uuid.NewString()
	f.product(f.merchant, "published", 1, replica.Variant{ID: v, SKU: "LAMP", Status: "active"})
	f.product(f.other, "published", 1, replica.Variant{ID: ov, SKU: "LAMP", Status: "active"})
	a := f.location(f.mgr, f.merchant, "A-1", "warehouse", false)
	b := f.location(f.mgr, f.merchant, "B-1", "store", true)
	from := f.stock(f.mgr, f.merchant, v, a, 5, nil)
	to := f.stock(f.mgr, f.merchant, v, b, 0, nil)
	otherLoc := f.location(f.om, f.other, "A-1", "warehouse", false)
	theirs := f.stock(f.om, f.other, ov, otherLoc, 5, nil)

	// A hold at the source cannot leave with a transfer.
	r := f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": "checkout:" + uuid.NewString(), "lines": []map[string]any{{"stock_item_id": from, "quantity": 4}}})
	want(t, r, 201, "")
	tr := "/v1/merchants/" + f.merchant + "/transfers"
	want(t, f.console(f.mgr, "POST", tr, map[string]any{"from_stock_item_id": from, "to_stock_item_id": to, "quantity": 2,
		"reference": "TR-1"}, key()), 409, "stock_reserved")
	want(t, f.console(f.mgr, "POST", tr, map[string]any{"from_stock_item_id": from, "to_stock_item_id": to, "quantity": 1,
		"reference": "TR-2"}, key()), 201, "")
	if num(f.item(from), "on_hand") != 4 || num(f.item(to), "on_hand") != 1 {
		t.Fatal("one unit moved")
	}
	want(t, f.console(f.mgr, "POST", tr, map[string]any{"from_stock_item_id": from, "to_stock_item_id": theirs, "quantity": 1,
		"reference": "TR-3"}, key()), 422, "invalid_request")

	// A merchant's checkout cannot hold another merchant's stock in the same tenant.
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": "checkout:" + uuid.NewString(), "lines": []map[string]any{{"stock_item_id": theirs, "quantity": 1}}}), 422, "invalid_request")
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": "checkout:" + uuid.NewString(), "lines": []map[string]any{{"variant_id": ov, "quantity": 1}}}), 409, "out_of_stock")

	// A return restocks once per reference.
	rs := "/internal/v1/stock-items/" + to + "/restock"
	want(t, f.internal("checkout", "POST", rs, map[string]any{"quantity": 2, "reference": "return:R1"}), 403, "forbidden")
	want(t, f.internal("orders", "POST", rs, map[string]any{"quantity": 2, "reference": "return:R1"}), 201, "")
	again := f.internal("orders", "POST", rs, map[string]any{"quantity": 2, "reference": "return:R1"})
	want(t, again, 200, "")
	if again.header.Get("Idempotent-Replayed") != "true" || num(f.item(to), "on_hand") != 3 {
		t.Fatalf("restock replay: %v", again.body)
	}
	want(t, f.internal("orders", "POST", rs, map[string]any{"quantity": 3, "reference": "return:R1"}), 409, "reference_reused")

	// Suspended merchants cannot reserve or change stock.
	f.exec(`UPDATE replica_merchants SET status = 'suspended' WHERE tenant_id = $1 AND id = $2`, f.tenant, f.other)
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.other,
		"owner": "checkout:" + uuid.NewString(), "lines": []map[string]any{{"variant_id": ov, "quantity": 1}}}), 409, "merchant_inactive")
	want(t, f.console(f.om, "POST", "/v1/stock-items/"+theirs+"/movements",
		map[string]any{"kind": "receive", "quantity": 1}, key()), 409, "merchant_inactive")
	f.ledgerBalances()
}

func TestStorefrontAvailability(t *testing.T) {
	f := setup(t)
	sold, draft, back, none := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	f.product(f.merchant, "published", 1, replica.Variant{ID: sold, SKU: "A", Status: "active"},
		replica.Variant{ID: back, SKU: "B", Status: "active"})
	f.product(f.merchant, "draft", 1, replica.Variant{ID: draft, SKU: "C", Status: "active"})
	wh := f.location(f.mgr, f.merchant, "WH", "warehouse", false)
	store1 := f.location(f.mgr, f.merchant, "ST-1", "store", true)
	f.stock(f.mgr, f.merchant, sold, wh, 3, nil)
	f.stock(f.mgr, f.merchant, sold, store1, 1, nil)
	f.stock(f.mgr, f.merchant, draft, wh, 3, nil)
	f.stock(f.mgr, f.merchant, back, store1, 0, map[string]any{"backorder_limit": 10})

	r := f.shop("/v1/storefront/availability?merchant_id=" + f.merchant + "&variant_id=" + sold + "&variant_id=" + draft + "&variant_id=" + back + "&variant_id=" + none)
	want(t, r, 200, "")
	got := map[string]map[string]any{}
	for _, v := range r.body["variants"].([]any) {
		m := v.(map[string]any)
		got[str(m, "variant_id")] = m
		for k := range m {
			if k != "variant_id" && k != "in_stock" && k != "pickup" {
				t.Fatalf("availability leaks %q", k)
			}
		}
	}
	if got[sold]["in_stock"] != true || len(got[sold]["pickup"].([]any)) != 1 {
		t.Fatalf("sold: %v", got[sold])
	}
	if got[draft]["in_stock"] != false || got[none]["in_stock"] != false {
		t.Fatal("an unpublished or unknown variant is not for sale")
	}
	if got[back]["in_stock"] != true || len(got[back]["pickup"].([]any)) != 0 {
		t.Fatalf("a backorder is buyable but cannot be collected: %v", got[back])
	}
	want(t, f.shop("/v1/storefront/availability?merchant_id="+f.merchant), 422, "invalid_request")
	want(t, f.shop("/v1/storefront/availability?variant_id="+sold), 422, "invalid_request")

	// Another merchant's shop in the tenant does not see this merchant's stock or stores.
	other := f.shop("/v1/storefront/availability?merchant_id=" + f.other + "&variant_id=" + sold)
	want(t, other, 200, "")
	if v := other.body["variants"].([]any)[0].(map[string]any); v["in_stock"] != false || len(v["pickup"].([]any)) != 0 {
		t.Fatalf("cross-merchant availability: %v", v)
	}
	// A suspended merchant's shop is closed.
	f.exec(`UPDATE replica_merchants SET status = 'suspended' WHERE tenant_id = $1 AND id = $2`, f.tenant, f.merchant)
	want(t, f.shop("/v1/storefront/availability?merchant_id="+f.merchant+"&variant_id="+sold), 404, "not_found")
}

func TestAccessChecks(t *testing.T) {
	f := setup(t)
	want(t, f.do("GET", "/internal/v1/reservations/"+uuid.NewString(), nil,
		map[string]string{"X-Tenant-Id": f.tenant, "X-Caller-Service": "checkout"}), 401, "unauthenticated")
	want(t, f.do("GET", "/internal/v1/reservations/"+uuid.NewString(), nil,
		map[string]string{"Authorization": "Bearer " + gatewayToken, "X-Tenant-Id": f.tenant, "X-Caller-Service": "checkout"}), 401, "unauthenticated")
	want(t, f.do("GET", "/internal/v1/reservations/"+uuid.NewString(), nil,
		map[string]string{"Authorization": "Bearer " + serviceToken, "X-Tenant-Id": f.tenant}), 401, "unauthenticated")
	want(t, f.internal("fulfilment", "POST", "/internal/v1/reservations", map[string]any{}), 403, "forbidden")
	want(t, f.do("GET", "/v1/stock-items/"+uuid.NewString(), nil,
		map[string]string{"X-Tenant-Id": f.tenant, "X-Principal-Type": "user", "X-Principal-Id": f.mgr.id}), 401, "unauthenticated")
	want(t, f.do("GET", "/v1/storefront/availability", nil, map[string]string{"X-Tenant-Id": f.tenant}), 401, "unauthenticated")
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", `{"merchant_id": "x", "extra": 1}`), 400, "invalid_json")
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": "order:" + uuid.NewString(), "hold_seconds": 120, "lines": []map[string]any{{"variant_id": uuid.NewString(), "quantity": 1}}}), 422, "invalid_request")

	// A replica event never moves backwards, and a variant dropped from a product stops being sellable.
	v1, v2 := uuid.NewString(), uuid.NewString()
	p := uuid.NewString()
	snap := func(version int64, status string, vs ...replica.Variant) replica.Snapshot {
		return replica.Snapshot{EventID: uuid.NewString(), TenantID: f.tenant, ProductID: p, MerchantID: f.merchant,
			Status: status, Version: version, Variants: vs}
	}
	if !f.apply(snap(2, "published", replica.Variant{ID: v1, SKU: "A", Status: "active"}, replica.Variant{ID: v2, SKU: "B", Status: "active"})) {
		t.Fatal("first version applies")
	}
	if f.apply(snap(1, "archived")) {
		t.Fatal("an older version must not apply")
	}
	f.apply(snap(3, "published", replica.Variant{ID: v1, SKU: "A", Status: "active"}))
	if n := f.count(`SELECT count(*) FROM catalog_variants WHERE tenant_id = $1 AND id = $2 AND status = 'archived'`, f.tenant, v2); n != 1 {
		t.Fatal("a variant missing from the newer snapshot is archived")
	}
}
