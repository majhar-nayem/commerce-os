//go:build integration

// Package integration runs the catalog service against a real PostgreSQL with its migrations applied,
// as the runtime roles under forced row-level security, and a real OpenSearch. Run it with
// scripts/integration.sh, which starts both and sets:
//
//	CATALOG_TEST_APP_URL         a login in app_rw
//	CATALOG_TEST_MAINT_URL       a login in svc_maintenance (schedule)
//	CATALOG_TEST_ADMIN_URL       the superuser, used only to seed replicas and to inspect
//	CATALOG_TEST_OPENSEARCH_URL  the cluster (the search tests skip without it)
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
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/services/catalog/internal/catalog"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/indexer"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/search"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

const gatewayToken = "integration-gateway-token-0123456789"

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
	t                   *testing.T
	admin               *pgxpool.Pool
	svc                 *catalog.Service
	api                 *httpapi.API
	srv                 *httptest.Server
	tenant, merchant    string
	merch, reader, boss principal // merchandiser, support agent (read only), tenant-wide admin
	stranger            principal
}

func setup(t *testing.T, searcher httpapi.Searcher) *fixture {
	t.Helper()
	admin := pool(t, "CATALOG_TEST_ADMIN_URL", "")
	app := pool(t, "CATALOG_TEST_APP_URL", "app_rw")
	maint := pool(t, "CATALOG_TEST_MAINT_URL", "svc_maintenance")
	log := slog.New(slog.NewTextHandler(testLog{t}, nil))
	st := store.New(app, maint)
	f := &fixture{t: t, admin: admin, tenant: uuid.NewString(), merchant: uuid.NewString(),
		merch: principal{"user", uuid.NewString()}, reader: principal{"user", uuid.NewString()},
		boss: principal{"api_key", uuid.NewString()}, stranger: principal{"user", uuid.NewString()}}
	f.svc = &catalog.Service{Store: st, Log: log}
	f.api = &httpapi.API{Service: f.svc, Store: st, Search: searcher, GatewayToken: gatewayToken, Ready: st.Ping, Log: log}
	f.srv = httptest.NewServer(f.api.Handler())
	t.Cleanup(f.srv.Close)
	f.addMerchant(f.merchant, "active")
	f.bind(f.merch, "merchandiser", f.merchant)
	f.bind(f.reader, "support_agent", f.merchant)
	f.bind(f.boss, "admin", "")
	return f
}

func (f *fixture) addMerchant(id, status string) {
	f.exec(`INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor,
		review_variance_threshold_minor, status, source_version, source_event_id)
		VALUES ($1, $2, 'Asia/Dhaka', 'BDT', 0, 0, $3, 1, uuidv7())`, f.tenant, id, status)
}

func (f *fixture) bind(p principal, role, merchant string) {
	var m *string
	if merchant != "" {
		m = &merchant
	}
	f.exec(`INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id,
		source_version, source_event_id) VALUES ($1, uuidv7(), $2, $3, $4, $5, 1, uuidv7())`, f.tenant, p.typ, p.id, role, m)
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.admin.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("%s: %v", strings.Fields(sql)[0], err)
	}
}

func (f *fixture) count(sql string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.admin.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatalf("count: %v", err)
	}
	return n
}

// events counts the outbox events of one type for a product, from the envelope's partition and payload.
func (f *fixture) events(typ string) int {
	return f.count(`SELECT count(*) FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`, f.tenant, typ)
}

type response struct {
	status int
	header http.Header
	body   map[string]any
	raw    []byte
}

func (r response) str(key string) string { s, _ := r.body[key].(string); return s }
func (r response) num(key string) int64  { n, _ := r.body[key].(float64); return int64(n) }

func (f *fixture) call(p *principal, method, path string, body any, headers ...string) response {
	f.t.Helper()
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case string:
		rd = strings.NewReader(b)
	default:
		buf, err := json.Marshal(b)
		if err != nil {
			f.t.Fatal(err)
		}
		rd = bytes.NewReader(buf)
	}
	req, err := http.NewRequest(method, f.srv.URL+path, rd)
	if err != nil {
		f.t.Fatal(err)
	}
	req.Header.Set("X-Gateway-Token", gatewayToken)
	req.Header.Set("X-Tenant-Id", f.tenant)
	if p != nil {
		req.Header.Set("X-Principal-Type", p.typ)
		req.Header.Set("X-Principal-Id", p.id)
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := response{status: res.StatusCode, header: res.Header, raw: raw}
	_ = json.Unmarshal(raw, &out.body)
	return out
}

func (f *fixture) want(r response, status int, code string) {
	f.t.Helper()
	if r.status != status || (code != "" && r.str("code") != code) {
		f.t.Fatalf("want %d %s, got %d %s", status, code, r.status, r.raw)
	}
}

func (f *fixture) category(path, name string) string {
	f.t.Helper()
	r := f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/categories", map[string]any{"path": path, "name": name},
		"Idempotency-Key", uuid.NewString())
	f.want(r, 201, "")
	return r.str("id")
}

func (f *fixture) product(handle string, body map[string]any) response {
	f.t.Helper()
	if body == nil {
		body = map[string]any{}
	}
	body["handle"] = handle
	if body["title"] == nil {
		body["title"] = "Product " + handle
	}
	r := f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/products", body, "Idempotency-Key", uuid.NewString())
	f.want(r, 201, "")
	return r
}

func (f *fixture) shirt(categories ...string) map[string]any {
	return map[string]any{
		"title": "Linen shirt", "description": "Breathable linen for hot days", "attributes": map[string]any{"brand": "Acme"},
		"options": []string{"Colour", "Size"},
		"variants": []map[string]any{
			{"sku": "LS-RED-M", "option_values": []string{"Red", "M"}},
			{"sku": "LS-BLUE-M", "option_values": []string{"Blue", "M"}, "weight_grams": 210},
		},
		"category_ids": categories,
		"media": []map[string]any{{"object_key": f.tenant + "/" + f.merchant + "/ls/red.jpg", "content_type": "image/jpeg", "variant_sku": "ls-red-m",
			"alt_text": "Red linen shirt"}},
	}
}

func variants(r response) []map[string]any {
	var out []map[string]any
	for _, v := range r.body["variants"].([]any) {
		out = append(out, v.(map[string]any))
	}
	return out
}

func TestProductLifecycle(t *testing.T) {
	f := setup(t, nil)
	shirts := f.category("apparel", "Apparel")
	_ = shirts
	shirtsID := f.category("apparel.shirts", "Shirts")

	key := uuid.NewString()
	body := f.shirt(shirtsID)
	body["handle"] = "linen-shirt"
	created := f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/products", body, "Idempotency-Key", key)
	f.want(created, 201, "")
	id := created.str("id")
	if created.str("status") != "draft" || created.num("version") != 1 || len(variants(created)) != 2 {
		t.Fatalf("created: %s", created.raw)
	}
	media := created.body["media"].([]any)[0].(map[string]any)
	if media["variant_id"] != variants(created)[0]["id"] {
		t.Fatalf("media attached by SKU, case-insensitively: %s", created.raw)
	}
	if f.events(catalog.TypeProductUpdated) != 1 || f.events(catalog.TypeVariantCreated) != 2 {
		t.Fatal("create announces the product and each variant")
	}

	// A retry replays the first answer and changes nothing; the same key with another body is refused.
	again := f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/products", body, "Idempotency-Key", key)
	if again.status != 201 || again.header.Get("Idempotent-Replayed") != "true" || again.str("id") != id {
		t.Fatalf("replay: %d %s", again.status, again.raw)
	}
	body["title"] = "Other"
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/products", body, "Idempotency-Key", key), 422, "idempotency_key_reused")
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/products", body), 400, "idempotency_key_required")
	// A caller who lost every role does not get the stored answer back.
	body["title"] = "Linen shirt"
	f.exec(`UPDATE replica_role_bindings SET revoked = true WHERE tenant_id = $1 AND principal_id = $2`, f.tenant, f.merch.id)
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/products", body, "Idempotency-Key", key), 403, "forbidden")
	f.exec(`UPDATE replica_role_bindings SET revoked = false WHERE tenant_id = $1 AND principal_id = $2`, f.tenant, f.merch.id)
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/products", body, "Idempotency-Key", "short"), 400, "invalid_idempotency_key")
	foreign := f.shirt()
	foreign["handle"], foreign["variants"], foreign["media"] = "foreign", nil, []map[string]any{{"object_key": uuid.NewString() + "/" + f.merchant + "/x.jpg", "content_type": "image/jpeg"}}
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/products", foreign, "Idempotency-Key", uuid.NewString()), 422, "invalid_request")
	if f.count(`SELECT count(*) FROM products WHERE tenant_id = $1`, f.tenant) != 1 {
		t.Fatal("retries created products")
	}

	// INV-CAT-1 (SKU per merchant, any case) and INV-CAT-2 (one variant per option combination).
	f.want(f.call(&f.merch, "POST", "/v1/products/"+id+"/variants", map[string]any{"version": 1, "sku": "ls-red-m",
		"option_values": []string{"Green", "M"}}), 409, "sku_taken")
	f.want(f.call(&f.merch, "POST", "/v1/products/"+id+"/variants", map[string]any{"version": 1, "sku": "LS-RED-M2",
		"option_values": []string{"Red", "M"}}), 409, "duplicate_options")
	f.want(f.call(&f.merch, "POST", "/v1/products/"+id+"/variants", map[string]any{"version": 1, "sku": "LS-X",
		"option_values": []string{"Red"}}), 422, "invalid_request")
	other := f.product("other-shirt", map[string]any{"options": []string{"Size"},
		"variants": []map[string]any{{"sku": "OS-1", "option_values": []string{"S"}}}})
	f.want(f.call(&f.merch, "PATCH", "/v1/variants/"+variants(other)[0]["id"].(string), map[string]any{"version": 1, "sku": "LS-BLUE-M"}),
		409, "sku_taken")
	f.want(f.call(&f.merch, "PATCH", "/v1/products/"+other.str("id"), map[string]any{"version": 1, "handle": "Linen-Shirt"}),
		409, "handle_taken")

	// Optimistic concurrency: a stale version is refused with the current one.
	published := f.call(&f.merch, "POST", "/v1/products/"+id+"/publish", map[string]any{"version": 1})
	f.want(published, 200, "")
	if published.str("status") != "published" || published.num("version") != 2 || f.events(catalog.TypeProductPublish) != 1 {
		t.Fatalf("publish: %s", published.raw)
	}
	stale := f.call(&f.merch, "PATCH", "/v1/products/"+id, map[string]any{"version": 1, "title": "Late"})
	f.want(stale, 409, "version_conflict")
	if stale.num("current_version") != 2 {
		t.Fatalf("conflict must say the current version: %s", stale.raw)
	}
	f.want(f.call(&f.merch, "POST", "/v1/products/"+id+"/publish", map[string]any{"version": 2}), 409, "invalid_transition")

	// INV-CAT-3 at commit: the last active variant of a published product cannot be archived.
	vs := variants(published)
	r := f.call(&f.merch, "POST", "/v1/variants/"+vs[0]["id"].(string)+"/archive", map[string]any{"version": 2})
	f.want(r, 200, "")
	f.want(f.call(&f.merch, "POST", "/v1/variants/"+vs[1]["id"].(string)+"/archive", map[string]any{"version": 3}), 409, "no_active_variant")
	if f.count(`SELECT count(*) FROM variants WHERE tenant_id = $1 AND product_id = $2 AND status = 'active'`, f.tenant, id) != 1 ||
		f.count(`SELECT version FROM products WHERE tenant_id = $1 AND id = $2`, f.tenant, id) != 3 {
		t.Fatal("a refused change must leave nothing behind")
	}

	// The storefront sees published products only, active variants only, and no archived variant's media.
	page := f.call(nil, "GET", "/v1/storefront/products/LINEN-SHIRT?merchant_id="+f.merchant, nil)
	f.want(page, 200, "")
	if len(variants(page)) != 1 || variants(page)[0]["sku"] != "LS-BLUE-M" || len(page.body["media"].([]any)) != 0 {
		t.Fatalf("storefront page: %s", page.raw)
	}
	for _, internal := range []string{"version", "merchant_id", "status"} {
		if _, ok := page.body[internal]; ok {
			t.Errorf("storefront page shows %s", internal)
		}
	}
	if _, ok := variants(page)[0]["tax_class"]; ok {
		t.Error("storefront page shows the tax class")
	}
	f.want(f.call(nil, "GET", "/v1/storefront/products/other-shirt?merchant_id="+f.merchant, nil), 404, "not_found")
	f.want(f.call(&f.merch, "POST", "/v1/products/"+id+"/unpublish", map[string]any{"version": 3}), 200, "")
	f.want(f.call(nil, "GET", "/v1/storefront/products/linen-shirt?merchant_id="+f.merchant, nil), 404, "not_found")

	// Archived variants are kept (INV-CAT-4) and can come back.
	f.want(f.call(&f.merch, "POST", "/v1/variants/"+vs[0]["id"].(string)+"/activate", map[string]any{"version": 4}), 200, "")
	list := f.call(&f.reader, "GET", "/v1/merchants/"+f.merchant+"/products?status=draft&limit=1", nil)
	f.want(list, 200, "")
	if len(list.body["products"].([]any)) != 1 || list.str("next_after") == "" {
		t.Fatalf("list: %s", list.raw)
	}

	// The list finds by a part of a title, a handle or a SKU, and reads from either end.
	mug := f.product("cup", map[string]any{"title": "Enamel mug", "variants": []map[string]any{{"sku": "CUP_100%"}}}).str("id")
	for query, ids := range map[string][]string{
		"":                                   {id, other.str("id"), mug},
		"?order=newest":                      {mug, other.str("id"), id},
		"?order=newest&limit=1&after=" + mug: {other.str("id")},
		"?q=SHIRT":                           {id, other.str("id")},
		"?q=enamel":                          {mug},
		"?q=blue-m":                          {id},
		"?q=_100%25":                         {mug}, // taken as it is written
		"?q=%25":                             {mug},
		"?q=shirt&status=published":          {},
	} {
		r := f.call(&f.reader, "GET", "/v1/merchants/"+f.merchant+"/products"+query, nil)
		f.want(r, 200, "")
		got := []string{}
		for _, p := range r.body["products"].([]any) {
			got = append(got, p.(map[string]any)["id"].(string))
		}
		if !slices.Equal(got, ids) {
			t.Errorf("%q: got %v, want %v", query, got, ids)
		}
	}
	f.want(f.call(&f.reader, "GET", "/v1/merchants/"+f.merchant+"/products?order=title", nil), 422, "invalid_request")
}

func TestAccess(t *testing.T) {
	f := setup(t, nil)
	p := f.product("tee", nil)
	id := p.str("id")
	f.want(f.call(&f.reader, "GET", "/v1/products/"+id, nil), 200, "")
	f.want(f.call(&f.reader, "PATCH", "/v1/products/"+id, map[string]any{"version": 1, "title": "x"}), 403, "forbidden")
	f.want(f.call(&f.stranger, "GET", "/v1/products/"+id, nil), 404, "not_found")
	f.want(f.call(&f.stranger, "GET", "/v1/merchants/"+f.merchant+"/products", nil), 404, "not_found")
	f.want(f.call(&f.boss, "PATCH", "/v1/products/"+id, map[string]any{"version": 1, "title": "Tee"}), 200, "")

	// Another tenant's catalog does not exist for this one, whatever its roles there.
	other := &fixture{t: t, admin: f.admin, srv: f.srv, tenant: uuid.NewString(), merchant: f.merchant}
	other.addMerchant(f.merchant, "active")
	other.bind(f.merch, "merchandiser", f.merchant)
	f.want(other.call(&f.merch, "GET", "/v1/products/"+id, nil), 404, "not_found")
	f.want(other.call(nil, "GET", "/v1/storefront/products/tee?merchant_id="+f.merchant, nil), 404, "not_found")

	// A suspended merchant's catalog is frozen and its storefront closed.
	suspended := uuid.NewString()
	f.addMerchant(suspended, "suspended")
	f.bind(f.merch, "merchandiser", suspended)
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+suspended+"/products", map[string]any{"handle": "x", "title": "X"},
		"Idempotency-Key", uuid.NewString()), 409, "merchant_inactive")
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+uuid.NewString()+"/categories", map[string]any{"path": "a", "name": "A"},
		"Idempotency-Key", uuid.NewString()), 404, "not_found")

	f.want(f.call(&f.merch, "PATCH", "/v1/products/"+id, `{"version": 2, "title": "x", "price": 10}`), 400, "invalid_json")
	f.want(f.call(&f.merch, "GET", "/v1/products/not-a-uuid", nil), 404, "not_found")
}

func TestScheduledPublishing(t *testing.T) {
	f := setup(t, nil)
	ready := f.product("ready", map[string]any{"variants": []map[string]any{{"sku": "R-1"}}}) // no options: none sent
	empty := f.product("empty", nil)
	at := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	f.want(f.call(&f.merch, "POST", "/v1/products/"+ready.str("id")+"/schedule", map[string]any{"version": 1, "publish_at": at}), 200, "")
	f.want(f.call(&f.merch, "POST", "/v1/products/"+empty.str("id")+"/schedule", map[string]any{"version": 1, "publish_at": at}), 200, "")
	f.want(f.call(&f.merch, "POST", "/v1/products/"+ready.str("id")+"/schedule", map[string]any{"version": 2,
		"publish_at": time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)}), 422, "invalid_request")

	// A product of a merchant suspended after scheduling waits; it must not block the others.
	paused := uuid.NewString()
	f.addMerchant(paused, "active")
	f.bind(f.merch, "merchandiser", paused)
	held := f.call(&f.merch, "POST", "/v1/merchants/"+paused+"/products", map[string]any{"handle": "held", "title": "Held",
		"variants": []map[string]any{{"sku": "H-1"}}}, "Idempotency-Key", uuid.NewString())
	f.want(held, 201, "")
	f.want(f.call(&f.merch, "POST", "/v1/products/"+held.str("id")+"/schedule", map[string]any{"version": 1, "publish_at": at}), 200, "")
	f.exec(`UPDATE replica_merchants SET status = 'suspended' WHERE tenant_id = $1 AND id = $2`, f.tenant, paused)

	if _, err := f.svc.PublishDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.count(`SELECT count(*) FROM products WHERE tenant_id = $1 AND status = 'scheduled'`, f.tenant) != 3 {
		t.Fatal("nothing is due yet")
	}
	f.exec(`UPDATE products SET publish_at = now() - interval '1 second' WHERE tenant_id = $1`, f.tenant)
	if _, err := f.svc.PublishDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	var status string
	var version int
	_ = f.admin.QueryRow(context.Background(), `SELECT status, version FROM products WHERE tenant_id = $1 AND id = $2`,
		f.tenant, ready.str("id")).Scan(&status, &version)
	if status != "published" || version != 3 || f.events(catalog.TypeProductPublish) != 1 {
		t.Fatalf("due product: %s v%d", status, version)
	}
	// Without an active variant it cannot be published (INV-CAT-3): it goes back to draft, announced.
	if f.count(`SELECT count(*) FROM products WHERE tenant_id = $1 AND id = $2 AND status = 'scheduled'`, f.tenant, held.str("id")) != 1 {
		t.Fatal("a suspended merchant's product must wait")
	}
	_ = f.admin.QueryRow(context.Background(), `SELECT status, version FROM products WHERE tenant_id = $1 AND id = $2`,
		f.tenant, empty.str("id")).Scan(&status, &version)
	if status != "draft" || version != 3 {
		t.Fatalf("unpublishable product: %s v%d", status, version)
	}
	// A second pass finds nothing left to do.
	before := f.count(`SELECT count(*) FROM outbox_events WHERE tenant_id = $1`, f.tenant)
	if _, err := f.svc.PublishDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.count(`SELECT count(*) FROM outbox_events WHERE tenant_id = $1`, f.tenant) != before {
		t.Fatal("the schedule must not announce a product twice")
	}
}

func TestCategoryTree(t *testing.T) {
	f := setup(t, nil)
	f.category("apparel", "Apparel")
	shirts := f.category("apparel.shirts", "Shirts")
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/categories", map[string]any{"path": "nowhere.child", "name": "X"},
		"Idempotency-Key", uuid.NewString()), 422, "invalid_request")
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/categories", map[string]any{"path": "Apparel", "name": "X"},
		"Idempotency-Key", uuid.NewString()), 422, "invalid_request")
	f.want(f.call(&f.merch, "POST", "/v1/merchants/"+f.merchant+"/categories", map[string]any{"path": "apparel", "name": "X"},
		"Idempotency-Key", uuid.NewString()), 409, "category_path_taken")
	p := f.product("tee", map[string]any{"category_ids": []string{shirts}})
	f.category("clothing", "Clothing")

	// Moving a subtree moves its children and re-announces every product filed in it.
	apparel := ""
	list := f.call(&f.reader, "GET", "/v1/merchants/"+f.merchant+"/categories", nil)
	for _, c := range list.body["categories"].([]any) {
		if c.(map[string]any)["path"] == "apparel" {
			apparel = c.(map[string]any)["id"].(string)
		}
	}
	updates := f.events(catalog.TypeProductUpdated)
	moved := f.call(&f.merch, "PATCH", "/v1/categories/"+apparel, map[string]any{"path": "clothing.apparel"})
	f.want(moved, 200, "")
	got := f.call(&f.reader, "GET", "/v1/products/"+p.str("id"), nil)
	cat := got.body["categories"].([]any)[0].(map[string]any)
	if cat["path"] != "clothing.apparel.shirts" || got.num("version") != 2 || f.events(catalog.TypeProductUpdated) != updates+1 {
		t.Fatalf("after move: %s", got.raw)
	}
	f.want(f.call(&f.merch, "PATCH", "/v1/categories/"+apparel, map[string]any{"path": "clothing.apparel.shirts.x"}), 422, "invalid_request")
	f.want(f.call(&f.merch, "PATCH", "/v1/categories/"+apparel, map[string]any{"path": "a.b.c.d.e.f.g"}), 422, "invalid_request") // 9 levels
	f.want(f.call(&f.merch, "PATCH", "/v1/categories/"+apparel, map[string]any{"name": "Apparel"}), 200, "")
	if got = f.call(&f.reader, "GET", "/v1/products/"+p.str("id"), nil); got.num("version") != 2 {
		t.Fatalf("a change that changes nothing must not touch products: %s", got.raw)
	}

	f.want(f.call(&f.merch, "DELETE", "/v1/categories/"+apparel, nil), 409, "category_has_children")
	f.want(f.call(&f.merch, "DELETE", "/v1/categories/"+shirts, nil), 204, "")
	got = f.call(&f.reader, "GET", "/v1/products/"+p.str("id"), nil)
	if len(got.body["categories"].([]any)) != 0 || got.num("version") != 3 {
		t.Fatalf("after delete: %s", got.raw)
	}
}

// TestSearchProjection drives the projection end to end: the outbox rows the API wrote are decoded
// and applied by the indexer, then the storefront searches through the tenant's alias.
func TestSearchProjection(t *testing.T) {
	url := os.Getenv("CATALOG_TEST_OPENSEARCH_URL")
	if url == "" {
		t.Skip("CATALOG_TEST_OPENSEARCH_URL is not set; run scripts/integration.sh")
	}
	ctx := context.Background()
	client := search.New(url)
	if err := client.EnsureSetup(ctx); err != nil {
		t.Fatal(err)
	}
	if err := client.EnsureSetup(ctx); err != nil {
		t.Fatalf("setup must be repeatable: %v", err)
	}
	f := setup(t, client)
	f.category("apparel", "Apparel")
	shirts := f.category("apparel.shirts", "Shirts")
	shirt := f.product("linen-shirt", f.shirt(shirts))
	f.want(f.call(&f.merch, "POST", "/v1/products/"+shirt.str("id")+"/publish", map[string]any{"version": 1}), 200, "")
	draft := f.product("linen-trousers", map[string]any{"title": "Linen trousers"})
	_ = draft

	x := &indexer.Indexer{Index: client, Facts: f.svc.Store, Log: slog.Default()}
	drain := func(tenant string) {
		t.Helper()
		rows, err := f.admin.Query(ctx, `SELECT payload FROM outbox_events WHERE tenant_id = $1 AND topic = $2 ORDER BY id`, tenant, catalog.Topic)
		if err != nil {
			t.Fatal(err)
		}
		payloads, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range payloads {
			u, ok, err := indexer.Decode(p)
			if err != nil || !ok {
				t.Fatalf("decode: %v %v", ok, err)
			}
			if err := x.Apply(ctx, u); err != nil {
				t.Fatal(err)
			}
		}
		res, err := http.Post(url+"/"+search.Alias+"/_refresh", "application/json", nil)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
	}
	drain(f.tenant)
	// Redelivery changes nothing: every event is at or below the version already applied.
	drain(f.tenant)

	find := func(f *fixture, query string) response {
		t.Helper()
		r := f.call(nil, "GET", "/v1/storefront/search?merchant_id="+f.merchant+"&"+query, nil)
		f.want(r, 200, "")
		return r
	}
	ids := func(r response) []string {
		var out []string
		for _, p := range r.body["products"].([]any) {
			out = append(out, p.(map[string]any)["product_id"].(string))
		}
		return out
	}
	one := func(r response) {
		t.Helper()
		if got := ids(r); len(got) != 1 || got[0] != shirt.str("id") || r.num("total") != 1 {
			t.Fatalf("want only the published shirt: %s", r.raw)
		}
	}
	one(find(f, "q=linen"))          // the draft trousers match the words but are not published
	one(find(f, "category=apparel")) // a parent category finds its subtree
	one(find(f, "option=red"))       // option values are matched case-insensitively
	if got := ids(find(f, "option=green")); len(got) != 0 {
		t.Fatalf("no green variant: %v", got)
	}
	facets := find(f, "").body["facets"].(map[string]any)
	if b := facets["brands"].([]any); len(b) != 1 || b[0].(map[string]any)["key"] != "acme" { // the mapping normalises brands
		t.Fatalf("brand facet: %v", facets)
	}

	// Another tenant searching the same merchant id sees nothing (filtered, routed alias).
	other := &fixture{t: t, admin: f.admin, srv: f.srv, tenant: uuid.NewString(), merchant: f.merchant}
	other.addMerchant(f.merchant, "active")
	if got := ids(find(other, "q=linen")); len(got) != 0 {
		t.Fatalf("tenant isolation: %v", got)
	}

	// Unpublishing removes it from search once the event is applied.
	f.want(f.call(&f.merch, "POST", "/v1/products/"+shirt.str("id")+"/unpublish", map[string]any{"version": 2}), 200, "")
	drain(f.tenant)
	if got := ids(find(f, "q=linen")); len(got) != 0 {
		t.Fatalf("unpublished product still found: %v", got)
	}

	// A cluster that cannot be reached is a visible 503, never an empty result.
	down := setup(t, search.New("http://127.0.0.1:1"))
	r := down.call(nil, "GET", "/v1/storefront/search?merchant_id="+down.merchant, nil)
	down.want(r, 503, "search_unavailable")
}
