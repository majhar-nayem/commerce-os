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
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/httpapi"
)

// typed is in everything this test writes where a person would type.
const typed = "typedbyhand"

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

// Every write of the API leaves exactly one entry, and a refused, repeated or empty one leaves none (WF-15).
func TestEveryWriteLeavesOneAuditEntry(t *testing.T) {
	f := setup(t, nil)
	refuseAudit := f.auditSwitch()
	api := f.api.Handler()
	correlation := uuid.NewString()
	seen := 0
	recorded := map[string]bool{}
	send := func(h http.Handler, p principal, route, id string, body any, key string) response {
		t.Helper()
		method, path, _ := strings.Cut(route, " ")
		raw := []byte{}
		if body != nil {
			var err error
			if raw, err = json.Marshal(body); err != nil {
				t.Fatal(err)
			}
		}
		req := httptest.NewRequest(method, strings.NewReplacer("{id}", id, "{merchant}", id).Replace(path), strings.NewReader(string(raw)))
		for k, v := range map[string]string{"X-Gateway-Token": gatewayToken, "X-Tenant-Id": f.tenant, "X-Principal-Type": p.typ,
			"X-Principal-Id": p.id, "X-Correlation-Id": correlation, "X-Client-Ip": "203.0.113.9", "Idempotency-Key": key} {
			req.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		out := response{status: w.Code, header: w.Header(), raw: w.Body.Bytes()}
		_ = json.Unmarshal(out.raw, &out.body)
		return out
	}
	none := func(why string) {
		t.Helper()
		if got := f.audited(seen); len(got) != 0 {
			t.Fatalf("%s was recorded: %+v", why, got)
		}
	}
	// accept sends a write three times: while its entry is refused, when it works, and as a repeat. The first
	// must leave nothing behind, or the second would find a conflict or nothing to change.
	accept := func(p principal, route, id string, body any, status int, action, subject string, details map[string]any) response {
		t.Helper()
		key := uuid.NewString()
		refuseAudit(true)
		f.want(send(api, p, route, id, body, key), 500, "internal")
		refuseAudit(false)
		none(route + " without its entry")
		r := send(api, p, route, id, body, key)
		f.want(r, status, "")
		got := f.audited(seen)
		if len(got) != 1 {
			t.Fatalf("%s: %d entries, want 1", route, len(got))
		}
		seen++
		e := got[0]
		kind, _, _ := strings.Cut(strings.TrimPrefix(action, "catalog."), ".")
		if subject == "" {
			subject = r.str("id")
		}
		if e.Action != action || e.Actor != p.typ+":"+p.id || (subject != "*" && e.Subject != kind+":"+subject) || e.IP != "203.0.113.9" ||
			e.Request != correlation || e.Merchant != f.merchant {
			t.Fatalf("%s: %+v", route, e)
		}
		if strings.Contains(strings.ToLower(e.Details), typed) {
			t.Fatalf("what a person typed went into the log: %s", e.Details)
		}
		if details != nil {
			var have map[string]any
			_ = json.Unmarshal([]byte(e.Details), &have)
			a, _ := json.Marshal(have)
			if b, _ := json.Marshal(details); string(a) != string(b) {
				t.Fatalf("%s: details %s, want %s", route, a, b)
			}
		}
		if again := send(api, p, route, id, body, key); again.status != status || again.header.Get("Idempotent-Replayed") != "true" {
			t.Fatalf("%s: repeat: %d %s", route, again.status, again.raw)
		}
		none("a repeat of " + route)
		recorded[route] = true
		return r
	}
	refused := func(p principal, route, id string, body any, status int, code string) {
		t.Helper()
		f.want(send(api, p, route, id, body, uuid.NewString()), status, code)
		none("a refused " + route)
	}
	unchanged := func(route, id string, body any) response {
		t.Helper()
		r := send(api, f.merch, route, id, body, uuid.NewString())
		f.want(r, 200, "")
		none(route + " that changed nothing")
		return r
	}

	const createCategory, updateCategory, deleteCategory = "POST /v1/merchants/{merchant}/categories", "PATCH /v1/categories/{id}", "DELETE /v1/categories/{id}"
	body := map[string]any{"path": typed, "name": "Name " + typed}
	refused(f.reader, createCategory, f.merchant, body, 403, "forbidden")
	parent := accept(f.merch, createCategory, f.merchant, body, 201, "catalog.category.created", "", map[string]any{}).str("id")
	child := accept(f.boss, createCategory, f.merchant, map[string]any{"path": typed + ".child", "name": "Child"}, 201, "catalog.category.created", "", nil).str("id")
	refused(f.merch, createCategory, f.merchant, map[string]any{"path": "no." + typed, "name": "x"}, 422, "invalid_request") // refused at commit

	const createProduct = "POST /v1/merchants/{merchant}/products"
	object := f.tenant + "/" + f.merchant + "/" + typed
	body = map[string]any{"handle": typed, "title": "Title " + typed, "description": "About " + typed,
		"attributes": map[string]any{"brand": typed}, "seo": map[string]any{"title": typed}, "options": []string{"Size " + typed},
		"variants":     []map[string]any{{"sku": "SKU-" + typed, "option_values": []string{"S " + typed}, "barcode": "B" + typed}},
		"category_ids": []string{child}, "media": []map[string]any{{"object_key": object + "1.jpg", "content_type": "image/jpeg", "alt_text": typed}}}
	refused(f.reader, createProduct, f.merchant, body, 403, "forbidden")
	r := accept(f.merch, createProduct, f.merchant, body, 201, "catalog.product.created", "", nil)
	id, variant := r.str("id"), variants(r)[0]["id"].(string)
	if e := f.audited(seen - 1)[0]; e.Details != `{"category_ids":["`+child+`"],"media_count":1,"variant_ids":["`+variant+`"]}` {
		t.Fatalf("%+v", e)
	}

	const updateProduct = "PATCH /v1/products/{id}"
	refused(f.merch, updateProduct, id, map[string]any{"version": 9, "title": "x"}, 409, "version_conflict")
	accept(f.merch, updateProduct, id, map[string]any{"version": 1, "title": "New " + typed, "description": "About " + typed, "attributes": map[string]any{"brand": "x"}}, 200,
		"catalog.product.updated", id, map[string]any{"changed": []string{"title", "attributes"}})
	unchanged(updateProduct, id, map[string]any{"version": 2, "title": "New " + typed, "attributes": map[string]any{"brand": "x"}})

	const addVariant, updateVariant = "POST /v1/products/{id}/variants", "PATCH /v1/variants/{id}"
	refused(f.merch, addVariant, id, map[string]any{"version": 3, "sku": "sku-" + typed, "option_values": []string{"M"}}, 409, "sku_taken")
	r = accept(f.merch, addVariant, id, map[string]any{"version": 3, "sku": "SKU2-" + typed, "option_values": []string{"M " + typed}}, 201,
		"catalog.variant.created", "*", map[string]any{"product_id": id})
	second := variants(r)[1]["id"].(string)
	if e := f.audited(seen - 1)[0]; e.Subject != "variant:"+second {
		t.Fatalf("%+v, want the new variant", e)
	}
	accept(f.merch, updateVariant, second, map[string]any{"version": 4, "sku": "sku2-" + typed, "tax_class": typed, "weight_grams": 200}, 200,
		"catalog.variant.updated", second, map[string]any{"product_id": id, "changed": []string{"sku", "tax_class", "weight_grams"}})
	unchanged(updateVariant, second, map[string]any{"version": 5, "weight_grams": 200})

	const archiveVariant, activateVariant = "POST /v1/variants/{id}/archive", "POST /v1/variants/{id}/activate"
	accept(f.merch, archiveVariant, second, map[string]any{"version": 6}, 200, "catalog.variant.archived", second, map[string]any{"product_id": id})
	refused(f.merch, archiveVariant, second, map[string]any{"version": 7}, 409, "invalid_transition")
	accept(f.merch, activateVariant, second, map[string]any{"version": 7}, 200, "catalog.variant.activated", second, map[string]any{"product_id": id})

	const setCategories, setMedia = "PUT /v1/products/{id}/categories", "PUT /v1/products/{id}/media"
	accept(f.merch, setCategories, id, map[string]any{"version": 8, "category_ids": []string{parent}}, 200, "catalog.product.categories_replaced", id,
		map[string]any{"category_ids": []string{parent}, "previous_category_ids": []string{child}})
	unchanged(setCategories, id, map[string]any{"version": 9, "category_ids": []string{parent}})
	media := []map[string]any{{"object_key": object + "2.jpg", "content_type": "image/jpeg", "alt_text": typed, "variant_sku": "SKU-" + typed},
		{"object_key": object + "1.jpg", "content_type": "image/jpeg"}}
	accept(f.merch, setMedia, id, map[string]any{"version": 10, "media": media}, 200, "catalog.product.media_replaced", id,
		map[string]any{"media_count": 2, "previous_media_count": 1})
	unchanged(setMedia, id, map[string]any{"version": 11, "media": media})

	const publish, schedule, unpublish, archive = "POST /v1/products/{id}/publish", "POST /v1/products/{id}/schedule", "POST /v1/products/{id}/unpublish", "POST /v1/products/{id}/archive"
	at := time.Now().Add(time.Hour).UTC().Truncate(time.Second)
	later := at.Add(time.Hour)
	accept(f.merch, schedule, id, map[string]any{"version": 12, "publish_at": at}, 200, "catalog.product.scheduled", id,
		map[string]any{"previous_status": "draft", "publish_at": at})
	unchanged(schedule, id, map[string]any{"version": 13, "publish_at": at})
	accept(f.merch, schedule, id, map[string]any{"version": 14, "publish_at": later}, 200, "catalog.product.scheduled", id,
		map[string]any{"previous_status": "scheduled", "publish_at": later, "previous_publish_at": at})
	accept(f.merch, unpublish, id, map[string]any{"version": 15}, 200, "catalog.product.unpublished", id,
		map[string]any{"previous_status": "scheduled", "previous_publish_at": later})
	accept(f.merch, publish, id, map[string]any{"version": 16}, 200, "catalog.product.published", id, map[string]any{"previous_status": "draft"})
	refused(f.merch, publish, id, map[string]any{"version": 17}, 409, "invalid_transition")
	accept(f.merch, archive, id, map[string]any{"version": 17}, 200, "catalog.product.archived", id, map[string]any{"previous_status": "published"})

	// The schedule publishes by itself: an event, not an entry.
	accept(f.merch, schedule, id, map[string]any{"version": 18, "publish_at": at}, 200, "catalog.product.scheduled", id, nil)
	f.exec(`UPDATE products SET publish_at = now() - interval '1 second' WHERE tenant_id = $1 AND id = $2`, f.tenant, id)
	if _, err := f.svc.PublishDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM products WHERE tenant_id = $1 AND id = $2 AND status = 'published'`, f.tenant, id); n != 1 {
		t.Fatal("the schedule did not publish the product")
	}
	none("what the schedule did")

	accept(f.merch, updateCategory, parent, map[string]any{"path": typed + "2", "name": "Other " + typed}, 200, "catalog.category.updated", parent,
		map[string]any{"changed": []string{"name", "path"}, "product_count": 1})
	unchanged(updateCategory, parent, map[string]any{"path": typed + "2"})
	refused(f.merch, deleteCategory, parent, nil, 409, "category_has_children")
	accept(f.merch, deleteCategory, child, nil, 204, "catalog.category.deleted", child, map[string]any{"product_count": 0})
	accept(f.merch, deleteCategory, parent, nil, 204, "catalog.category.deleted", parent, map[string]any{"product_count": 1})

	// Without a gateway to vouch for it, the address a caller claims is not recorded.
	open := (&httpapi.API{Service: f.svc, Store: f.svc.Store, Log: f.api.Log}).Handler()
	f.want(send(open, f.merch, createCategory, f.merchant, map[string]any{"path": "open", "name": "Open"}, uuid.NewString()), 201, "")
	if got := f.audited(seen); len(got) != 1 || got[0].IP != "" {
		t.Fatalf("%+v, want one entry with no address", got)
	}

	// A new write route must come with its entry.
	src, err := os.ReadFile("../httpapi/httpapi.go")
	if err != nil {
		t.Fatal(err)
	}
	routes := regexp.MustCompile(`mux\.Handle\("((?:POST|PUT|PATCH|DELETE) [^"]+)"`).FindAllStringSubmatch(string(src), -1)
	if len(routes) == 0 {
		t.Fatal("no routes found")
	}
	for _, m := range routes {
		if !recorded[m[1]] {
			t.Errorf("%s has no audit entry in this test", m[1])
		}
	}
}
