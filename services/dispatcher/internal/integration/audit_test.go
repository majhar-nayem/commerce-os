//go:build integration

package integration

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
)

// entry is one audit request as the outbox holds it.
type entry struct {
	Action, Actor, Subject, IP, Request, Merchant, Raw string
	Details                                            map[string]any
}

// audited reads the tenant's audit requests after the first skip ones.
func (f *fixture) audited(skip int) []entry {
	f.t.Helper()
	rows, err := f.admin.Query(f.ctx, `SELECT payload FROM outbox_events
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
	writeRoute = regexp.MustCompile(`mux\.Handle\("((?:POST|PUT|PATCH|DELETE) )([^"]*)"(?:\+of\+"([^"]+)")?, a\.console`)
	pathID     = regexp.MustCompile(`\{\w+\}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}`)
)

// writeRoutes lists the API's writes as its source names them, with {} for every ID.
func writeRoutes(t *testing.T) (out []string) {
	t.Helper()
	src, err := os.ReadFile("../httpapi/httpapi.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range writeRoute.FindAllStringSubmatch(string(src), -1) {
		if r[3] == "" {
			out = append(out, r[1]+pathID.ReplaceAllString(r[2], "{}"))
			continue
		}
		out = append(out, r[1]+"/v1/merchants/{}"+r[3], r[1]+"/v1"+r[3])
	}
	return out
}

// send makes a console request as the gateway passes it on.
func (f *fixture) send(p principal, method, path, key string, body any, correlation string) answer {
	f.t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		f.t.Fatal(err)
	}
	if body == nil {
		raw = nil
	}
	req, err := http.NewRequest(method, f.srv.URL+path, strings.NewReader(string(raw)))
	if err != nil {
		f.t.Fatal(err)
	}
	for k, v := range map[string]string{"X-Gateway-Token": gatewayToken, "X-Tenant-Id": f.tenant, "X-Principal-Type": p.typ, "X-Principal-Id": p.id,
		"Idempotency-Key": key, "X-Correlation-Id": correlation, "X-Client-Ip": "203.0.113.9"} {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	a := answer{status: res.StatusCode, header: res.Header}
	if err := json.NewDecoder(res.Body).Decode(&a.body); err != nil {
		f.t.Fatal(err)
	}
	return a
}

// lost makes a message nobody knows the outcome of, and returns it.
func (f *fixture) lost() (p placed, id string) {
	f.t.Helper()
	p = f.place(nil)
	f.apply(p)
	f.carrier.answers = []error{errors.New("no answer")}
	f.mails.Pass(f.ctx)
	f.expect(p, "outcome_unknown 1 no_answer -")
	return p, scan[string](f, `SELECT id::text FROM customer_messages WHERE order_id = $1`, p.order)
}

// Every write of the API leaves exactly one entry; one that is refused, repeated or changes nothing leaves
// none (WF-15).
func TestEveryWriteLeavesOneAuditEntry(t *testing.T) {
	const typed = "hollyhock" // in everything a person writes here
	f := setup(t)
	correlation, seen := uuid.NewString(), 0
	recorded := map[string]bool{}
	var secrets []string
	do := func(p principal, method, path, key string, body any, want int, action, subject string) (answer, entry) {
		t.Helper()
		a := f.send(p, method, path, key, body, correlation)
		if a.status != want {
			t.Fatalf("%s %s: %d %v, want %d", method, path, a.status, a.body, want)
		}
		if s := a.str("secret"); s != "" {
			secrets = append(secrets, s)
		}
		got := f.audited(seen)
		if action == "" {
			if len(got) != 0 {
				t.Fatalf("%s: a request that changed nothing was recorded: %+v", path, got)
			}
			return a, entry{}
		}
		if len(got) != 1 {
			t.Fatalf("%s: %d entries, want 1", path, len(got))
		}
		seen++
		e := got[0]
		if kind, id, _ := strings.Cut(subject, ":"); id == "" {
			subject = kind + ":" + a.str("id")
		}
		merchant := f.merchant
		if p == f.owner { // who acts on what belongs to the whole tenant
			merchant = ""
		}
		if e.Action != "dispatcher."+action || e.Actor != p.typ+":"+p.id || e.Subject != subject || e.IP != "203.0.113.9" || e.Request != correlation ||
			e.Merchant != merchant {
			t.Fatalf("%s: %+v", path, e)
		}
		recorded[method+" "+pathID.ReplaceAllString(path, "{}")] = true
		return a, e
	}
	has := func(e entry, want map[string]any) {
		t.Helper()
		for k, v := range want {
			got, _ := json.Marshal(e.Details[k])
			if should, _ := json.Marshal(v); string(got) != string(should) {
				t.Errorf("%s: %s is %s, want %s", e.Action, k, got, should)
			}
		}
	}

	// Endpoints.
	hooks := "/v1/merchants/" + f.merchant + "/webhook-endpoints"
	in := map[string]any{"url": f.hook.srv.URL + "/" + typed, "description": typed, "event_types": []string{placedType}}
	key := uuid.NewString()
	do(f.apiKey, "POST", hooks, key, in, 403, "", "")
	a, e := do(f.boss, "POST", hooks, key, in, 201, "webhook_endpoint.created", "webhook_endpoint")
	has(e, map[string]any{"event_types": []string{placedType}})
	do(f.boss, "POST", hooks, key, in, 201, "", "") // a replay
	do(f.owner, "POST", "/v1/webhook-endpoints", uuid.NewString(), in, 201, "webhook_endpoint.created", "webhook_endpoint")
	subject := "webhook_endpoint:" + a.str("id")
	one := "/v1/webhook-endpoints/" + a.str("id")
	version := func() int64 {
		return scan[int64](f, `SELECT version FROM webhook_endpoints WHERE id = $1`, a.str("id"))
	}
	do(f.boss, "PATCH", one, "", map[string]any{"version": 99, "status": "paused"}, 409, "", "")
	do(f.boss, "PATCH", one, "", map[string]any{"version": version(), "status": "active", "description": typed}, 200, "", "") // as it was
	_, e = do(f.boss, "PATCH", one, "", map[string]any{"version": version(), "url": f.hook.srv.URL + "/new-" + typed, "description": "a new " + typed,
		"event_types": []string{placedType, "commerceos.orders.order.cancelled.v1"}, "status": "paused"}, 200, "webhook_endpoint.updated", subject)
	has(e, map[string]any{"changed": []string{"url", "description", "event_types", "status"}, "status": "paused", "previous_status": "active",
		"previous_event_types": []string{placedType}})
	do(f.boss, "POST", one+"/test", "", nil, 409, "", "") // paused
	_, e = do(f.boss, "PATCH", one, "", map[string]any{"version": version(), "status": "active"}, 200, "webhook_endpoint.updated", subject)
	has(e, map[string]any{"changed": []string{"status"}, "event_types": nil})
	f.replica(`UPDATE webhook_endpoints SET failure_streak = 3, failing_since = now() WHERE id = $1`, a.str("id"))
	_, e = do(f.boss, "PATCH", one, "", map[string]any{"version": version(), "status": "active"}, 200, "webhook_endpoint.updated", subject)
	has(e, map[string]any{"changed": []string{"failure_streak"}})
	key = uuid.NewString()
	do(f.boss, "POST", one+"/rotate-secret", key, map[string]any{"overlap_hours": 999}, 422, "", "")
	_, e = do(f.boss, "POST", one+"/rotate-secret", key, map[string]any{"overlap_hours": 2}, 200, "webhook_endpoint.secret_rotated", subject)
	has(e, map[string]any{"overlap_hours": 2})
	do(f.boss, "POST", one+"/rotate-secret", key, map[string]any{"overlap_hours": 2}, 200, "", "")

	// Deliveries.
	ping, e := do(f.boss, "POST", one+"/test", "", nil, 202, "webhook_endpoint.test_requested", subject)
	has(e, map[string]any{"delivery_id": ping.str("id")})
	again := "/v1/webhook-deliveries/" + ping.str("id") + "/redeliver"
	do(f.boss, "POST", again, "", nil, 409, "", "") // it is on its way
	f.hooks.Drain(f.ctx)
	_, e = do(f.boss, "POST", again, "", nil, 202, "webhook_delivery.redelivery_requested", "webhook_delivery:"+ping.str("id"))
	has(e, map[string]any{"endpoint_id": a.str("id"), "event_id": ping.str("event_id"), "previous_status": "succeeded", "attempt_count": 1})
	do(f.boss, "POST", again, "", nil, 409, "", "")
	f.hook.answer("/new-"+typed, 410)
	f.hooks.Drain(f.ctx) // 410: the service disables the endpoint, in nobody's name
	_, e = do(f.boss, "PATCH", one, "", map[string]any{"version": version(), "status": "disabled"}, 200, "webhook_endpoint.updated", subject)
	has(e, map[string]any{"changed": []string{"disabled_reason"}})

	// Templates.
	_, e = do(f.owner, "POST", "/v1/message-templates/install-defaults", "", nil, 200, "message_template.defaults_installed", "tenant:"+f.tenant)
	has(e, map[string]any{"count": len(messages.Catalogue), "locale": "en"})
	if ids, keys := e.Details["template_ids"].([]any), e.Details["keys"].([]any); len(ids) != len(messages.Catalogue) || len(keys) != len(ids) {
		t.Errorf("%+v", e)
	}
	do(f.owner, "POST", "/v1/message-templates/install-defaults", "", nil, 200, "", "") // nothing left to add
	text := map[string]any{"key": "order.confirmation", "locale": "en", "channel": "email", "subject": typed, "body": typed}
	templates := "/v1/merchants/" + f.merchant + "/message-templates"
	do(f.viewer, "POST", templates, "", text, 403, "", "")
	tpl, e := do(f.boss, "POST", templates, "", text, 201, "message_template.created", "message_template")
	has(e, map[string]any{"key": "order.confirmation", "locale": "en", "channel": "email", "version": 1})
	do(f.boss, "POST", templates, "", text, 409, "", "")
	text["locale"] = "bn"
	do(f.owner, "POST", "/v1/message-templates", "", text, 201, "message_template.created", "message_template")
	mine, about := "/v1/message-templates/"+tpl.str("id"), "message_template:"+tpl.str("id")
	next := map[string]any{"subject": typed, "body": "a second " + typed}
	do(f.boss, "POST", mine+"/versions", "", map[string]any{"subject": typed, "body": "{{ " + typed + " }}"}, 422, "", "")
	_, e = do(f.boss, "POST", mine+"/versions", "", next, 201, "message_template.version_added", about)
	has(e, map[string]any{"version": 2})
	do(f.boss, "POST", mine+"/preview", "", map[string]any{"content": next}, 200, "", "")
	do(f.boss, "POST", mine+"/activate", "", map[string]any{"version": 7}, 422, "", "")
	_, e = do(f.boss, "POST", mine+"/activate", "", map[string]any{"version": 1}, 200, "message_template.activated", about)
	has(e, map[string]any{"version": 1, "previous_version": nil})
	do(f.boss, "POST", mine+"/activate", "", map[string]any{"version": 1}, 200, "", "")
	_, e = do(f.boss, "POST", mine+"/activate", "", map[string]any{"version": 2}, 200, "message_template.activated", about)
	has(e, map[string]any{"version": 2, "previous_version": 1})
	_, e = do(f.boss, "POST", mine+"/retire", "", nil, 200, "message_template.retired", about)
	has(e, map[string]any{"version": 2})
	do(f.boss, "POST", mine+"/retire", "", nil, 409, "", "")

	// Messages.
	p, id := f.lost()
	do(f.apiKey, "POST", "/v1/messages/"+id+"/retry", "", nil, 403, "", "")
	_, e = do(f.boss, "POST", "/v1/messages/"+id+"/retry", "", nil, 202, "message.retry_requested", "message:"+id)
	has(e, map[string]any{"order_id": p.order, "key": "order.confirmation", "channel": "email", "previous_status": "outcome_unknown", "attempt_count": 1})
	do(f.boss, "POST", "/v1/messages/"+id+"/retry", "", nil, 409, "", "")

	if len(secrets) != 3 {
		t.Fatalf("%d secrets shown", len(secrets))
	}
	for _, e := range f.audited(0) {
		for _, private := range append(secrets, typed, "https://", "example.test", "Synthetic Shopper", "SYN-1001") {
			if strings.Contains(e.Raw, private) {
				t.Errorf("%s holds %q: %s", e.Action, private, e.Raw)
			}
		}
	}
	routes := writeRoutes(t)
	if len(routes) != len(recorded)+1 {
		t.Errorf("%d write routes, %d recorded", len(routes), len(recorded))
	}
	for _, r := range routes {
		if preview := strings.HasSuffix(r, "/preview"); recorded[r] == preview { // the one that writes nothing
			t.Errorf("%s: recorded is %v", r, recorded[r])
		}
	}
}

// What cannot be recorded does not happen.
func TestAWriteWithoutItsAuditEntryIsUndone(t *testing.T) {
	f := setup(t)
	id, _ := f.endpoint("/kept")
	done := f.want(f.call(f.boss, "POST", "/v1/webhook-endpoints/"+id+"/test", "", nil), 202).str("id")
	f.hooks.Drain(f.ctx)
	in := map[string]any{"key": "order.confirmation", "locale": "en", "channel": "email", "subject": "x", "body": "y"}
	templates := "/v1/merchants/" + f.merchant + "/message-templates"
	active := f.want(f.call(f.boss, "POST", templates, "", in), 201).str("id")
	f.want(f.call(f.boss, "POST", "/v1/message-templates/"+active+"/activate", "", map[string]any{"version": 1}), 200)
	f.want(f.call(f.boss, "POST", "/v1/message-templates/"+active+"/versions", "", map[string]any{"subject": "x", "body": "z"}), 201)
	_, message := f.lost()
	state := func() (all string) {
		for _, table := range []string{"webhook_endpoints", "webhook_deliveries", "message_templates", "message_template_versions", "customer_messages",
			"idempotency_records", "outbox_events"} {
			all += scan[string](f, `SELECT coalesce(string_agg(to_jsonb(x)::text, E'\n' ORDER BY to_jsonb(x)::text), '') FROM `+table+` x WHERE tenant_id = $1`, f.tenant)
		}
		return all
	}
	f.refuseAudit()
	before := state()
	hook := map[string]any{"url": f.hook.srv.URL + "/new", "event_types": []string{placedType}}
	in["locale"] = "bn"
	tried := map[string]bool{}
	for _, c := range []struct {
		p            principal
		method, path string
		body         any
	}{
		{f.boss, "POST", "/v1/merchants/" + f.merchant + "/webhook-endpoints", hook},
		{f.owner, "POST", "/v1/webhook-endpoints", hook},
		{f.boss, "PATCH", "/v1/webhook-endpoints/" + id, map[string]any{"version": 1, "status": "paused"}},
		{f.boss, "POST", "/v1/webhook-endpoints/" + id + "/rotate-secret", map[string]any{}},
		{f.boss, "POST", "/v1/webhook-endpoints/" + id + "/test", nil},
		{f.boss, "POST", "/v1/webhook-deliveries/" + done + "/redeliver", nil},
		{f.boss, "POST", templates, in},
		{f.owner, "POST", "/v1/message-templates", in},
		{f.owner, "POST", "/v1/message-templates/install-defaults", nil},
		{f.boss, "POST", "/v1/message-templates/" + active + "/versions", map[string]any{"subject": "x", "body": "w"}},
		{f.boss, "POST", "/v1/message-templates/" + active + "/activate", map[string]any{"version": 2}},
		{f.boss, "POST", "/v1/message-templates/" + active + "/retire", nil},
		{f.boss, "POST", "/v1/messages/" + message + "/retry", nil},
	} {
		f.want(f.call(c.p, c.method, c.path, uuid.NewString(), c.body), 500)
		if state() != before {
			t.Fatalf("%s %s left something without its audit entry", c.method, c.path)
		}
		tried[c.method+" "+pathID.ReplaceAllString(c.path, "{}")] = true
	}
	for _, r := range writeRoutes(t) {
		if !tried[r] && !strings.HasSuffix(r, "/preview") {
			t.Errorf("%s was not tried", r)
		}
	}
}

// topic stands in for the broker and keeps what the relay sends.
type topic chan *kgo.Record

func (c topic) ProduceSync(_ context.Context, rs ...*kgo.Record) (out kgo.ProduceResults) {
	for _, r := range rs {
		c <- r
		out = append(out, kgo.ProduceResult{Record: r})
	}
	return out
}

// The relay, as the workers' login, takes the entries of every tenant to platform.
func TestEntriesLeaveTheOutbox(t *testing.T) {
	f := setup(t)
	f.endpoint("/relayed")
	sent := make(topic, 1000)
	ctx, stop := context.WithCancel(f.ctx)
	relay := &outbox.Relay{Pool: pool(t, "DISPATCHER_TEST_MAINT_URL", "svc_maintenance"), Producer: sent, Idle: 20 * time.Millisecond, Log: f.log}
	stopped := make(chan struct{})
	go func() { relay.Run(ctx); close(stopped) }()
	defer func() { stop(); <-stopped }()
	for late := time.After(20 * time.Second); ; {
		select {
		case r := <-sent:
			if string(r.Key) == f.tenant && r.Topic == outbox.TopicAudit {
				return
			}
		case <-late:
			t.Fatal("the entry was not sent")
		}
	}
}
