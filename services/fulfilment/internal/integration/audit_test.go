//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
)

// entry is one audit request as the outbox holds it.
type entry struct {
	Action, Actor, Subject, IP, Request, Merchant, Raw string
	Details                                            map[string]any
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
		e := entry{Action: rec.Action, Actor: rec.ActorType + ":" + rec.ActorId, Subject: rec.SubjectType + ":" + rec.SubjectId,
			IP: rec.ClientIp, Request: rec.RequestId, Merchant: env.MerchantId, Raw: rec.DetailsJson}
		if err := json.Unmarshal([]byte(rec.DetailsJson), &e.Details); err != nil {
			f.t.Fatal(err)
		}
		out = append(out, e)
	}
	if rows.Err() != nil {
		f.t.Fatal(rows.Err())
	}
	return out
}

// refuseAudit makes the database refuse this tenant's audit entries.
func (f *fixture) refuseAudit() {
	f.t.Helper()
	name := "refuse_" + strings.ReplaceAll(f.tenant, "-", "")
	f.exec(`CREATE FUNCTION ` + name + `() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$`)
	f.exec(`CREATE TRIGGER ` + name + ` BEFORE INSERT ON outbox_events FOR EACH ROW
		WHEN (NEW.topic = 'platform.audit.v1' AND NEW.tenant_id = '` + f.tenant + `') EXECUTE FUNCTION ` + name + `()`)
	f.t.Cleanup(func() { f.exec(`DROP FUNCTION ` + name + `() CASCADE`) })
}

var (
	writeRoute = regexp.MustCompile(`mux\.Handle\("((?:POST|PUT|PATCH|DELETE) [^"]+)", a\.console`)
	pathID     = regexp.MustCompile(`\{\w+\}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}`)
)

// Every write of the console leaves exactly one entry, and a refused or repeated one leaves none (WF-15).
func TestEveryWriteLeavesOneAuditEntry(t *testing.T) {
	f := setup(t)
	correlation, seen := uuid.NewString(), 0
	recorded := map[string]bool{}
	do := func(p who, method, path string, body any, want int, action, subject string, extra ...string) entry {
		t.Helper()
		r := f.as(p, method, path, body, append([]string{"X-Correlation-Id", correlation, "X-Client-Ip", "203.0.113.9"}, extra...)...)
		if r.status != want {
			t.Fatalf("%s %s: %d %s, want %d", method, path, r.status, r.raw, want)
		}
		got := f.audited(seen)
		if action == "" {
			if len(got) != 0 {
				t.Fatalf("%s: a refused or repeated request was recorded: %+v", path, got)
			}
			return entry{}
		}
		if len(got) != 1 {
			t.Fatalf("%s: %d entries, want 1", path, len(got))
		}
		seen++
		e := got[0]
		if kind, id, _ := strings.Cut(subject, ":"); id == "" {
			subject = kind + ":" + r.str("id")
		}
		if e.Action != "fulfilment."+action || e.Actor != p.typ+":"+p.id || e.Subject != subject || e.IP != "203.0.113.9" || e.Request != correlation ||
			e.Merchant != f.merchant {
			t.Fatalf("%s: %+v", path, e)
		}
		if method != "GET" {
			recorded[method+" "+pathID.ReplaceAllString(path, "{}")] = true
		}
		return e
	}
	has := func(e entry, want map[string]any) {
		t.Helper()
		for k, v := range want {
			if e.Details[k] != v {
				t.Errorf("%s: %s is %v, want %v", e.Action, k, e.Details[k], v)
			}
		}
	}
	bot := who{"api_key", uuid.NewString()}
	f.grant(bot, "admin", f.merchant)

	// Carrier accounts.
	accounts := "/v1/merchants/" + f.merchant + "/carrier-accounts"
	account := map[string]string{"carrier": "sandbox", "mode": "sandbox", "credentials_ref": credentialsRef, "webhook_secret_ref": webhookRef}
	once := []string{"Idempotency-Key", uuid.NewString()}
	do(f.staff, "POST", accounts, account, 403, "", "")
	do(f.boss, "POST", accounts, map[string]string{"carrier": "pigeon", "mode": "sandbox", "credentials_ref": credentialsRef}, 422, "", "")
	has(do(f.boss, "POST", accounts, account, 201, "carrier_account.connected", "carrier_account", once...), map[string]any{"carrier": "sandbox", "webhooks": true})
	do(f.boss, "POST", accounts, account, 200, "", "", once...)
	one := "/v1/carrier-accounts/" + f.account
	do(f.staff, "PATCH", one, map[string]string{"status": "disabled"}, 403, "", "")
	do(f.boss, "PATCH", one, map[string]string{"status": "active"}, 200, "", "") // it was
	has(do(f.boss, "PATCH", one, map[string]string{"status": "disabled"}, 200, "carrier_account.status_changed", "carrier_account:"+f.account),
		map[string]any{"status": "disabled", "previous_status": "active"})
	do(f.boss, "PATCH", one, map[string]string{"status": "active"}, 200, "carrier_account.status_changed", "carrier_account:"+f.account)

	// Parcels.
	o, fo := f.planned(3)
	packs := "/v1/fulfilment-orders/" + fo + "/shipments"
	once = []string{"Idempotency-Key", uuid.NewString()}
	do(bot, "POST", packs, f.packing(1), 403, "", "")
	do(f.staff, "POST", packs, f.packing(9), 409, "", "")
	e := do(f.staff, "POST", packs, f.packing(1), 201, "shipment.packed", "shipment", once...)
	has(e, map[string]any{"order_id": o.id, "fulfilment_order_id": fo, "carrier_account_id": f.account})
	do(f.staff, "POST", packs, f.packing(1), 200, "", "", once...)
	first := "/v1/shipments/" + strings.TrimPrefix(e.Subject, "shipment:")
	do(bot, "POST", first+"/void", nil, 403, "", "")
	has(do(f.staff, "POST", first+"/void", nil, 200, "shipment.void_requested", e.Subject), map[string]any{"order_id": o.id})
	do(f.staff, "POST", first+"/void", nil, 200, "", "")
	do(f.staff, "POST", first+"/ship", nil, 409, "", "")
	e = do(f.staff, "POST", packs, f.packing(2), 201, "shipment.packed", "shipment")
	second := "/v1/shipments/" + strings.TrimPrefix(e.Subject, "shipment:")
	f.inventory.fault("ship", drop)
	has(do(f.staff, "POST", second+"/ship", nil, 202, "shipment.ship_requested", e.Subject), map[string]any{"order_id": o.id})
	f.tick() // the worker goes on, in nobody's name
	do(f.staff, "POST", second+"/ship", nil, 200, "", "")
	do(f.staff, "POST", second+"/void", nil, 409, "", "")
	do(f.staff, "GET", second+"/label", nil, 200, "shipment.label_opened", e.Subject)
	f.want(f.hook(f.account, "evt", value[string](f, `SELECT tracking_number FROM shipments WHERE id = $1`, strings.TrimPrefix(e.Subject, "shipment:")),
		"IN_TRANSIT", time.Now(), webhookSecret), 200, "", "")

	// Click and collect.
	o = f.newOrder(true, []stock{{uuid.NewString(), 1}})
	f.see(o, "placed", 1)
	f.tick()
	confirm := "/v1/orders/" + o.id + "/confirm-pickup"
	do(bot, "POST", confirm, nil, 403, "", "")
	has(do(f.staff, "POST", confirm, nil, 200, "order.pickup_confirmed", "order:"+o.id), map[string]any{"held_for": "method.no_address"})
	do(f.staff, "POST", confirm, nil, 200, "", "")
	pickup := value[string](f, `SELECT p.id::text FROM pickups p JOIN fulfilment_orders o ON o.tenant_id = p.tenant_id AND o.id = p.fulfilment_order_id
		WHERE o.order_id = $1`, o.id)
	at := "/v1/pickups/" + pickup
	do(f.staff, "POST", at+"/collect", map[string]string{"verified_by": "id_check"}, 409, "", "")
	if e := do(f.staff, "POST", at+"/ready", map[string]any{}, 200, "pickup.made_ready", "pickup:"+pickup); e.Details["collect_by"] == nil || e.Details["order_id"] != o.id {
		t.Errorf("%+v", e)
	}
	do(f.staff, "POST", at+"/ready", map[string]any{}, 200, "", "")
	code := f.code(pickup)
	do(f.staff, "POST", at+"/collect", map[string]string{"verified_by": "code", "code": wrong(code)}, 422, "", "")
	shown := map[string]string{"verified_by": "code", "code": code}
	has(do(f.staff, "POST", at+"/collect", shown, 200, "pickup.collect_requested", "pickup:"+pickup), map[string]any{"verified_by": "code"})
	do(f.staff, "POST", at+"/collect", shown, 200, "", "")

	for _, e := range f.audited(0) {
		for _, private := range []string{personName, personLine, personMail, "Dhaka", carrierKey, webhookSecret, "vault://", code, "shirt"} {
			if strings.Contains(e.Raw, private) {
				t.Errorf("%s holds %q: %s", e.Action, private, e.Raw)
			}
		}
	}
	src, err := os.ReadFile("../httpapi/httpapi.go")
	if err != nil {
		t.Fatal(err)
	}
	routes := writeRoute.FindAllStringSubmatch(string(src), -1)
	if len(routes) != len(recorded) {
		t.Errorf("%d write routes, %d recorded", len(routes), len(recorded))
	}
	for _, r := range routes {
		if !recorded[pathID.ReplaceAllString(r[1], "{}")] {
			t.Errorf("%s: no audit entry was seen for this route", r[1])
		}
	}
}

// What cannot be recorded does not happen.
func TestAWriteWithoutItsAuditEntryIsUndone(t *testing.T) {
	f := setup(t)
	_, fo := f.planned(3)
	toVoid, toShip := f.parcel(fo, 1), f.parcel(fo, 1)
	_, _, waiting := f.waiting()
	held := f.newOrder(true, []stock{{uuid.NewString(), 1}})
	f.see(held, "placed", 1)
	f.tick()
	other := f.newOrder(true, []stock{{uuid.NewString(), 1}})
	f.see(other, "placed", 1)
	f.tick()
	f.want(f.confirm(other), 200, "method", "pickup")
	preparing := value[string](f, `SELECT id::text FROM pickups WHERE tenant_id = $1 AND status = 'preparing'`, f.tenant)
	// What each write would change, apart from when somebody looks at it again.
	state := func() (all string) {
		for _, table := range []string{"orders_seen", "fulfilment_orders", "shipments", "shipment_lines", "pickups", "carrier_accounts", "idempotency_records", "outbox_events"} {
			all += value[string](f, `SELECT coalesce(string_agg((to_jsonb(x) - 'next_attempt_at')::text, E'\n' ORDER BY to_jsonb(x)::text), '') FROM `+table+` x WHERE tenant_id = $1`, f.tenant)
		}
		return all
	}
	f.refuseAudit()
	before := state()
	for _, c := range []struct {
		p            who
		method, path string
		body         any
	}{
		{f.staff, "POST", "/v1/fulfilment-orders/" + fo + "/shipments", f.packing(1)},
		{f.staff, "POST", "/v1/shipments/" + toVoid + "/void", nil},
		{f.staff, "POST", "/v1/shipments/" + toShip + "/ship", nil},
		{f.staff, "POST", "/v1/orders/" + held.id + "/confirm-pickup", nil},
		{f.staff, "POST", "/v1/pickups/" + preparing + "/ready", map[string]any{}},
		{f.staff, "POST", "/v1/pickups/" + waiting + "/collect", map[string]string{"verified_by": "id_check"}},
		{f.boss, "POST", "/v1/merchants/" + f.merchant + "/carrier-accounts", map[string]string{"carrier": "sandbox", "mode": "sandbox", "credentials_ref": credentialsRef}},
		{f.boss, "PATCH", "/v1/carrier-accounts/" + f.account, map[string]string{"status": "disabled"}},
	} {
		f.want(f.as(c.p, c.method, c.path, c.body), 503, "code", "unavailable")
		if state() != before {
			t.Errorf("%s %s left something without its audit entry", c.method, c.path)
		}
	}
}
