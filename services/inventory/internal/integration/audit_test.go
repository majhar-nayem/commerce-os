//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/httpapi"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/replica"
)

// typed is in everything this test writes where a person would type.
const typed = "TYPEDBYHAND"

// entry is one audit request as the outbox holds it.
type entry struct {
	Action, Actor, Subject, IP, Request, Merchant, Details string
}

// audited reads the tenant's audit requests after the first skip ones.
func (f *fixture) audited(skip int) []entry {
	f.t.Helper()
	rows, err := f.admin.Query(context.Background(), `SELECT payload FROM outbox_events
		WHERE tenant_id = $1 AND topic = 'platform.audit.v1' AND partition_key = $1::text ORDER BY id OFFSET $2`, f.tenant, skip)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	var out []entry
	for rows.Next() {
		var raw []byte
		var env eventsv1.Envelope
		var rec platformv1.AuditRecorded
		if err := errors.Join(rows.Scan(&raw), proto.Unmarshal(raw, &env), proto.Unmarshal(env.Data, &rec)); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, entry{Action: rec.Action, Actor: rec.ActorType + ":" + rec.ActorId, Subject: rec.SubjectType + ":" + rec.SubjectId,
			IP: rec.ClientIp, Request: rec.RequestId, Merchant: env.MerchantId, Details: rec.DetailsJson})
	}
	if rows.Err() != nil {
		f.t.Fatal(rows.Err())
	}
	return out
}

// auditSwitch returns a switch that makes the database refuse this tenant's audit entries.
func (f *fixture) auditSwitch() func(refuse bool) {
	f.t.Helper()
	name := "refuse_" + strings.ReplaceAll(f.tenant, "-", "")
	f.exec(`CREATE FUNCTION ` + name + `() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$`)
	f.exec(`CREATE TRIGGER ` + name + ` BEFORE INSERT ON outbox_events FOR EACH ROW
		WHEN (NEW.topic = 'platform.audit.v1' AND NEW.tenant_id = '` + f.tenant + `') EXECUTE FUNCTION ` + name + `()`)
	f.t.Cleanup(func() { f.exec(`DROP FUNCTION ` + name + `() CASCADE`) })
	return func(refuse bool) {
		state := "DISABLE"
		if refuse {
			state = "ENABLE"
		}
		f.exec(`ALTER TABLE outbox_events ` + state + ` TRIGGER ` + name)
	}
}

// Every write of the console API leaves exactly one entry, and a refused, repeated or empty one leaves none (WF-15).
func TestEveryWriteLeavesOneAuditEntry(t *testing.T) {
	f := setup(t)
	refuseAudit := f.auditSwitch()
	api := (&httpapi.API{Service: f.svc, Store: f.st, GatewayToken: gatewayToken, ServiceToken: serviceToken, Log: f.svc.Log}).Handler()
	correlation := uuid.NewString()
	seen := 0
	recorded := map[string]bool{}
	send := func(h http.Handler, p principal, route, id string, body any, key string) res {
		t.Helper()
		method, path, _ := strings.Cut(route, " ")
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, strings.NewReplacer("{id}", id, "{merchant}", id).Replace(path), strings.NewReader(string(raw)))
		for k, v := range map[string]string{"X-Gateway-Token": gatewayToken, "X-Tenant-Id": f.tenant, "X-Principal-Type": p.typ,
			"X-Principal-Id": p.id, "X-Correlation-Id": correlation, "X-Client-Ip": "203.0.113.9", "Idempotency-Key": key} {
			req.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		out := res{status: w.Code, header: w.Header()}
		_ = json.Unmarshal(w.Body.Bytes(), &out.body)
		return out
	}
	none := func(why string) {
		t.Helper()
		if got := f.audited(seen); len(got) != 0 {
			t.Fatalf("%s was recorded: %+v", why, got)
		}
	}
	// accept sends a write three times: while its entry is refused, when it works, and as a repeat. The first
	// must leave nothing behind: the second would find a conflict, nothing to change or other quantities.
	accept := func(p principal, merchant, route, id string, body any, status int, action, subject string, details func(r res) map[string]any) res {
		t.Helper()
		k := key()
		refuseAudit(true)
		want(t, send(api, p, route, id, body, k), 500, "internal")
		refuseAudit(false)
		none(route + " without its entry")
		r := send(api, p, route, id, body, k)
		want(t, r, status, "")
		got := f.audited(seen)
		if len(got) != 1 {
			t.Fatalf("%s: %d entries, want 1", route, len(got))
		}
		seen++
		e := got[0]
		kind, _, _ := strings.Cut(strings.TrimPrefix(action, "inventory."), ".")
		if subject == "" {
			subject = str(r.body, "id")
		}
		if e.Action != action || e.Actor != p.typ+":"+p.id || e.Subject != kind+":"+subject || e.IP != "203.0.113.9" ||
			e.Request != correlation || e.Merchant != merchant {
			t.Fatalf("%s: %+v", route, e)
		}
		if strings.Contains(strings.ToUpper(e.Details), typed) {
			t.Fatalf("what a person typed went into the log: %s", e.Details)
		}
		var have map[string]any
		_ = json.Unmarshal([]byte(e.Details), &have)
		a, _ := json.Marshal(have)
		if b, _ := json.Marshal(details(r)); string(a) != string(b) {
			t.Fatalf("%s: details %s, want %s", route, a, b)
		}
		if again := send(api, p, route, id, body, k); again.status != status || again.header.Get("Idempotent-Replayed") != "true" {
			t.Fatalf("%s: repeat: %d %v", route, again.status, again.body)
		}
		none("a repeat of " + route)
		recorded[route] = true
		return r
	}
	are := func(m map[string]any) func(res) map[string]any { return func(res) map[string]any { return m } }
	refused := func(p principal, route, id string, body any, status int, code string) {
		t.Helper()
		want(t, send(api, p, route, id, body, key()), status, code)
		none("a refused " + route)
	}
	unchanged := func(route, id string, body any, status int) {
		t.Helper()
		want(t, send(api, f.mgr, route, id, body, key()), status, "")
		none(route + " that changed nothing")
	}

	const createLocation, updateLocation = "POST /v1/merchants/{merchant}/locations", "PATCH /v1/locations/{id}"
	place := func(code, kind string, pickup bool) map[string]any {
		return map[string]any{"code": typed + code, "name": "Name " + typed, "kind": kind, "country": "BD", "pickup_enabled": pickup}
	}
	refused(f.reader, createLocation, f.merchant, place("-1", "warehouse", false), 403, "forbidden")
	warehouse := str(accept(f.mgr, f.merchant, createLocation, f.merchant, place("-1", "warehouse", false), 201, "inventory.location.created", "",
		are(map[string]any{"kind": "warehouse", "country": "BD", "pickup_enabled": false})).body, "id")
	refused(f.mgr, createLocation, f.merchant, place("-1", "store", false), 409, "location_code_taken")
	shop := str(accept(f.mgr, f.merchant, createLocation, f.merchant, place("-2", "store", true), 201, "inventory.location.created", "",
		are(map[string]any{"kind": "store", "country": "BD", "pickup_enabled": true})).body, "id")
	accept(f.om, f.other, createLocation, f.other, place("-1", "warehouse", false), 201, "inventory.location.created", "",
		are(map[string]any{"kind": "warehouse", "country": "BD", "pickup_enabled": false})) // by an API key
	accept(f.mgr, f.merchant, updateLocation, shop, map[string]any{"name": "New " + typed, "status": "inactive"}, 200, "inventory.location.updated", shop,
		are(map[string]any{"changed": []string{"name", "status"}, "pickup_enabled": true, "previous_pickup_enabled": true, "status": "inactive", "previous_status": "active"}))
	unchanged(updateLocation, shop, map[string]any{"name": "New " + typed, "pickup_enabled": true}, 200)
	accept(f.mgr, f.merchant, updateLocation, shop, map[string]any{"pickup_enabled": false, "status": "active"}, 200, "inventory.location.updated", shop,
		are(map[string]any{"changed": []string{"pickup_enabled", "status"}, "pickup_enabled": false, "previous_pickup_enabled": true, "status": "active", "previous_status": "inactive"}))
	refused(f.mgr, updateLocation, warehouse, map[string]any{"pickup_enabled": true}, 422, "invalid_request")

	const createItem, updateItem = "POST /v1/merchants/{merchant}/stock-items", "PATCH /v1/stock-items/{id}"
	v := uuid.NewString()
	f.product(f.merchant, "published", 1, replica.Variant{ID: v, SKU: typed, Status: "active"})
	refused(f.mgr, createItem, f.merchant, map[string]any{"variant_id": uuid.NewString(), "location_id": warehouse}, 409, "variant_unknown")
	item := str(accept(f.mgr, f.merchant, createItem, f.merchant, map[string]any{"variant_id": v, "location_id": warehouse, "low_stock_threshold": 3}, 201,
		"inventory.stock_item.created", "", are(map[string]any{"variant_id": v, "location_id": warehouse, "backorder_limit": 0, "low_stock_threshold": 3})).body, "id")
	there := str(accept(f.mgr, f.merchant, createItem, f.merchant, map[string]any{"variant_id": v, "location_id": shop}, 201,
		"inventory.stock_item.created", "", are(map[string]any{"variant_id": v, "location_id": shop, "backorder_limit": 0, "low_stock_threshold": nil})).body, "id")
	accept(f.mgr, f.merchant, updateItem, item, map[string]any{"settings_version": 1, "backorder_limit": 5, "clear_low_stock_threshold": true}, 200,
		"inventory.stock_item.updated", item, are(map[string]any{"changed": []string{"backorder_limit", "low_stock_threshold"},
			"backorder_limit": 5, "previous_backorder_limit": 0, "low_stock_threshold": nil, "previous_low_stock_threshold": 3}))
	refused(f.mgr, updateItem, item, map[string]any{"settings_version": 1, "backorder_limit": 6}, 409, "version_conflict")
	unchanged(updateItem, item, map[string]any{"settings_version": 2, "backorder_limit": 5}, 200)

	const move, transfer = "POST /v1/stock-items/{id}/movements", "POST /v1/merchants/{merchant}/transfers"
	moved := func(quantity, onHand int64) func(res) map[string]any {
		return func(r res) map[string]any {
			return map[string]any{"movement_id": r.body["movements"].([]any)[0].(map[string]any)["id"], "variant_id": v, "location_id": warehouse,
				"quantity": quantity, "on_hand": onHand, "previous_on_hand": onHand - quantity}
		}
	}
	accept(f.mgr, f.merchant, move, item, map[string]any{"kind": "receive", "quantity": 10, "reference": "PO-" + typed, "reason": typed}, 201,
		"inventory.stock_item.received", item, moved(10, 10))
	accept(f.mgr, f.merchant, move, item, map[string]any{"kind": "adjust", "quantity": -4, "reason": "broken, says " + typed}, 201,
		"inventory.stock_item.adjusted", item, moved(-4, 6))
	refused(f.mgr, move, item, map[string]any{"kind": "adjust", "quantity": -40, "reason": typed}, 409, "insufficient_stock")
	restock := map[string]any{"kind": "return_restock", "quantity": 1, "reference": "RMA-" + typed}
	accept(f.mgr, f.merchant, move, item, restock, 201, "inventory.stock_item.restocked", item, moved(1, 7))
	unchanged(move, item, restock, 201) // the reference was restocked already, whatever the key
	order := map[string]any{"from_stock_item_id": item, "to_stock_item_id": there, "quantity": 2, "reference": "TR-" + typed}
	accept(f.mgr, f.merchant, transfer, f.merchant, order, 201, "inventory.stock_item.transferred", item, func(r res) map[string]any {
		ids := map[string]any{}
		for _, m := range r.body["movements"].([]any) {
			ids[str(m.(map[string]any), "kind")] = m.(map[string]any)["id"]
		}
		return map[string]any{"variant_id": v, "quantity": 2, "to_stock_item_id": there, "from_location_id": warehouse, "to_location_id": shop,
			"out_movement_id": ids["transfer_out"], "in_movement_id": ids["transfer_in"]}
	})
	order["quantity"] = 50
	refused(f.mgr, transfer, f.merchant, order, 409, "")
	if a, b := num(f.item(item), "on_hand"), num(f.item(there), "on_hand"); a != 5 || b != 2 {
		t.Fatalf("on hand %d and %d, want 5 and 2", a, b)
	}

	// What other services ask for is in the ledger, not in the audit log.
	r := f.internal("checkout", "POST", "/internal/v1/reservations", map[string]any{"merchant_id": f.merchant,
		"owner": "checkout:" + uuid.NewString(), "lines": []map[string]any{{"stock_item_id": item, "quantity": 1}}})
	want(t, r, 201, "")
	want(t, f.internal("checkout", "POST", "/internal/v1/reservations/"+str(r.body, "id")+"/release", nil), 200, "")
	want(t, f.internal("orders", "POST", "/internal/v1/stock-items/"+item+"/restock", map[string]any{"quantity": 1, "reference": "return:R1"}), 201, "")
	none("what another service asked for")

	// Without a gateway to vouch for it, the address a caller claims is not recorded.
	open := (&httpapi.API{Service: f.svc, Store: f.st, Log: f.svc.Log}).Handler()
	want(t, send(open, f.mgr, createLocation, f.merchant, place("-3", "warehouse", false), key()), 201, "")
	if got := f.audited(seen); len(got) != 1 || got[0].IP != "" {
		t.Fatalf("%+v, want one entry with no address", got)
	}

	// A new write route for people must come with its entry.
	src, err := os.ReadFile("../httpapi/httpapi.go")
	if err != nil {
		t.Fatal(err)
	}
	routes := regexp.MustCompile(`mux\.Handle\("((?:POST|PUT|PATCH|DELETE) [^"]+)", a\.console\(`).FindAllStringSubmatch(string(src), -1)
	if len(routes) == 0 {
		t.Fatal("no routes found")
	}
	for _, m := range routes {
		if !recorded[m[1]] {
			t.Errorf("%s has no audit entry in this test", m[1])
		}
	}
	f.ledgerBalances()
}
