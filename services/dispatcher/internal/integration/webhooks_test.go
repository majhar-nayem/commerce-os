//go:build integration

package integration

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/twmb/franz-go/pkg/kgo"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/events"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/webhooks"
)

// verify checks a request as a receiver would, and returns how many signatures it carried.
func verify(t *testing.T, h hit, secret string) int {
	t.Helper()
	at, err := strconv.ParseInt(h.timestamp, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	want, err := webhooks.Sign(h.id, time.Unix(at, 0), h.body, secret)
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(h.signature, " ")
	for _, p := range parts {
		if p == want {
			return len(parts)
		}
	}
	t.Errorf("no signature fits the secret")
	return 0
}

func TestWebhookDelivery(t *testing.T) {
	f := setup(t)
	id, secret := f.endpoint("/a")
	if n := scan[int](f, `SELECT count(*)::int FROM webhook_endpoints WHERE id = $1 AND position($2::bytea IN secret_ciphertext) > 0`, id, []byte(secret)); n != 0 {
		t.Error("the secret is stored readable")
	}
	if a := f.want(f.call(f.boss, "GET", "/v1/webhook-endpoints/"+id, "", nil), 200); strings.Contains(a.raw, "whsec_") || strings.Contains(a.raw, `"secret"`) {
		t.Error("the secret is shown again")
	}
	p := f.place(nil)
	f.apply(p)
	f.apply(p) // a replay
	f.hooks.Drain(f.ctx)
	got := f.hook.got("/a")
	if len(got) != 1 || got[0].id != p.event {
		t.Fatalf("want one delivery of the event, got %d", len(got))
	}
	verify(t, got[0], secret)
	var body struct {
		ID, Type   string
		MerchantID string `json:"merchant_id"`
		Data       struct {
			Order struct {
				OrderID    string `json:"order_id"`
				TotalMinor string `json:"total_minor"`
			} `json:"order"`
		} `json:"data"`
	}
	if err := json.Unmarshal(got[0].body, &body); err != nil || body.ID != p.event || body.Type != placedType || body.MerchantID != f.merchant ||
		body.Data.Order.OrderID != p.order || body.Data.Order.TotalMinor != "12000" {
		t.Errorf("%v %s", err, got[0].body)
	}
	list := f.want(f.call(f.boss, "GET", "/v1/webhook-endpoints/"+id+"/deliveries?status=succeeded", "", nil), 200)
	d := list.body["webhook_deliveries"].([]any)
	if len(d) != 1 {
		t.Fatal(list.raw)
	}
	one := f.want(f.call(f.boss, "GET", "/v1/webhook-deliveries/"+d[0].(map[string]any)["id"].(string), "", nil), 200)
	if a := one.body["attempts"].([]any); len(a) != 1 || a[0].(map[string]any)["status_code"].(float64) != 200 || one.body["payload"] == nil {
		t.Error(one.raw)
	}
}

func TestEndpointAccess(t *testing.T) {
	f := setup(t)
	path := "/v1/merchants/" + f.merchant + "/webhook-endpoints"
	in := map[string]any{"url": f.hook.srv.URL + "/a", "event_types": []string{placedType}}
	key := uuid.NewString()
	first := f.want(f.call(f.boss, "POST", path, key, in), 201)
	again := f.want(f.call(f.boss, "POST", path, key, in), 201)
	if again.str("id") != first.str("id") || again.header.Get("Idempotent-Replayed") != "true" || strings.Contains(again.raw, "whsec_") {
		t.Errorf("a repeat gets the same endpoint without the secret: %s", again.raw)
	}
	if n := scan[int](f, `SELECT count(*)::int FROM idempotency_records WHERE tenant_id = $1 AND position('whsec_'::bytea IN response_body) > 0`, f.tenant); n != 0 {
		t.Error("a secret is in the idempotency records")
	}
	f.want(f.call(f.boss, "POST", path, key, map[string]any{"url": "https://hooks.shop.com/b", "event_types": []string{placedType}}), 422)
	f.want(f.call(f.boss, "POST", path, "", in), 400)
	for p, status := range map[principal]int{f.viewer: 403, f.apiKey: 403, f.stranger: 404, f.rival: 404, {"user", uuid.NewString()}: 404} {
		f.want(f.call(p, "POST", path, uuid.NewString(), in), status)
	}
	f.want(f.call(f.boss, "POST", "/v1/webhook-endpoints", uuid.NewString(), in), 404) // tenant-wide takes a tenant-wide role
	wide := f.want(f.call(f.owner, "POST", "/v1/webhook-endpoints", uuid.NewString(), in), 201).str("id")
	f.want(f.call(f.boss, "GET", "/v1/webhook-endpoints/"+wide, "", nil), 404)
	id := first.str("id")
	f.want(f.call(f.apiKey, "GET", "/v1/webhook-endpoints/"+id, "", nil), 200)
	f.want(f.call(f.viewer, "GET", "/v1/webhook-endpoints/"+id, "", nil), 403)
	f.want(f.call(f.rival, "GET", "/v1/webhook-endpoints/"+id, "", nil), 404)
	f.want(f.callAs(uuid.NewString(), f.boss, "GET", "/v1/webhook-endpoints/"+id, "", nil), 404)
	f.want(f.call(f.rival, "POST", "/v1/webhook-endpoints/"+id+"/rotate-secret", uuid.NewString(), map[string]any{}), 404)
	f.want(f.call(f.apiKey, "POST", "/v1/webhook-endpoints/"+id+"/test", "", nil), 403)
	for name, bad := range map[string]map[string]any{
		"http":         {"url": "http://hooks.shop.com/", "event_types": []string{placedType}},
		"unknown type": {"url": "https://hooks.shop.com/", "event_types": []string{"commerceos.orders.command.refused.v1"}},
		"wildcard":     {"url": "https://hooks.shop.com/", "event_types": []string{"*"}},
		"no types":     {"url": "https://hooks.shop.com/", "event_types": []string{}},
	} {
		if a := f.call(f.boss, "POST", path, uuid.NewString(), bad); a.status != 422 {
			t.Errorf("%s: %d %s", name, a.status, a.raw)
		}
	}
	f.want(f.call(f.boss, "PATCH", "/v1/webhook-endpoints/"+id, "", map[string]any{"version": 99, "status": "paused"}), 409)
	f.exec(`UPDATE replica_merchants SET status = 'suspended', source_version = 2 WHERE tenant_id = $1 AND id = $2`, f.tenant, f.merchant)
	f.want(f.call(f.boss, "POST", path, uuid.NewString(), in), 409)
}

func TestTenantWideAndOtherMerchants(t *testing.T) {
	f := setup(t)
	f.endpoint("/mine")
	f.want(f.call(f.owner, "POST", "/v1/webhook-endpoints", uuid.NewString(), map[string]any{"url": f.hook.srv.URL + "/wide", "event_types": []string{placedType}}), 201)
	f.want(f.call(f.rival, "POST", "/v1/merchants/"+f.other+"/webhook-endpoints", uuid.NewString(),
		map[string]any{"url": f.hook.srv.URL + "/theirs", "event_types": []string{placedType}}), 201)
	f.apply(f.place(nil))
	f.hooks.Drain(f.ctx)
	if a, b, c := len(f.hook.got("/mine")), len(f.hook.got("/wide")), len(f.hook.got("/theirs")); a != 1 || b != 1 || c != 0 {
		t.Errorf("mine %d, wide %d, theirs %d", a, b, c)
	}
}

func TestRetriesDeadAndRedelivery(t *testing.T) {
	f := setup(t)
	id, _ := f.endpoint("/down")
	f.hook.answer("/down", 500)
	p := f.place(nil)
	f.apply(p)
	for i := 1; i <= 12; i++ {
		f.due(id)
		f.hooks.Drain(f.ctx)
		if n := len(f.hook.got("/down")); n != i {
			t.Fatalf("after %d turns: %d attempts", i, n)
		}
	}
	state := `SELECT status || ' ' || attempt_count || ' ' || coalesce(last_error, '-') FROM webhook_deliveries WHERE endpoint_id = $1`
	if s := scan[string](f, state, id); s != "dead 12 http_500" {
		t.Fatal(s)
	}
	f.due(id)
	f.hooks.Drain(f.ctx)
	if len(f.hook.got("/down")) != 12 {
		t.Error("a dead delivery was tried again")
	}
	did := scan[string](f, `SELECT id::text FROM webhook_deliveries WHERE endpoint_id = $1`, id)
	again := "/v1/webhook-deliveries/" + did + "/redeliver"
	f.want(f.call(f.viewer, "POST", again, "", nil), 403)
	f.want(f.call(f.rival, "POST", again, "", nil), 404)
	f.hook.answer("/down", 0)
	f.want(f.call(f.boss, "POST", again, "", nil), 202)
	f.want(f.call(f.boss, "POST", again, "", nil), 409) // it is on its way
	f.hooks.Drain(f.ctx)
	got := f.hook.got("/down")
	if len(got) != 13 || got[12].id != p.event || string(got[12].body) != string(got[0].body) {
		t.Error("a redelivery carries the same event under the same ID")
	}
	if s := scan[string](f, state, id); s != "succeeded 13 -" {
		t.Error(s)
	}
	if n := scan[int](f, `SELECT failure_streak FROM webhook_endpoints WHERE id = $1`, id); n != 0 {
		t.Errorf("streak %d after a success", n)
	}
	for i := 14; i <= 20; i++ {
		f.want(f.call(f.boss, "POST", again, "", nil), 202)
		f.hooks.Drain(f.ctx)
	}
	if a := f.want(f.call(f.boss, "POST", again, "", nil), 409); a.str("code") != "attempts_exhausted" {
		t.Error(a.raw)
	}
}

func TestRotation(t *testing.T) {
	f := setup(t)
	id, first := f.endpoint("/r")
	path := "/v1/webhook-endpoints/" + id + "/rotate-secret"
	second := f.want(f.call(f.boss, "POST", path, uuid.NewString(), map[string]any{}), 200).str("secret")
	if second == "" || second == first {
		t.Fatal("no new secret")
	}
	send := func() hit {
		f.apply(f.place(nil))
		f.hooks.Drain(f.ctx)
		got := f.hook.got("/r")
		return got[len(got)-1]
	}
	h := send()
	if verify(t, h, first) != 2 || verify(t, h, second) != 2 {
		t.Error("during the overlap both secrets sign")
	}
	f.replica(`UPDATE webhook_endpoints SET previous_secret_expires_at = now() - interval '1 second' WHERE id = $1`, id)
	if verify(t, send(), second) != 1 {
		t.Error("after the overlap only the new one signs")
	}
	// Rotated again before the overlap ends: the receiver may have any of the three.
	third := f.want(f.call(f.boss, "POST", path, uuid.NewString(), map[string]any{}), 200).str("secret")
	fourth := f.want(f.call(f.boss, "POST", path, uuid.NewString(), map[string]any{}), 200).str("secret")
	h = send()
	for _, s := range []string{second, third, fourth} {
		if verify(t, h, s) != 3 {
			t.Error("every secret inside its overlap signs")
		}
	}
	if a := f.want(f.call(f.boss, "POST", path, uuid.NewString(), map[string]any{}), 200); a.str("secret") == "" {
		t.Error(a.raw)
	}
	if a := f.want(f.call(f.boss, "POST", path, uuid.NewString(), map[string]any{}), 200); a.str("secret") == "" {
		t.Error(a.raw)
	}
	if a := f.want(f.call(f.boss, "POST", path, uuid.NewString(), map[string]any{}), 409); a.str("code") != "too_many_rotations" {
		t.Error(a.raw)
	}
	last := f.want(f.call(f.boss, "POST", path, uuid.NewString(), map[string]any{"overlap_hours": 0}), 200).str("secret")
	if verify(t, send(), last) != 1 {
		t.Error("without an overlap the old secret stops at once")
	}
	f.want(f.call(f.boss, "POST", path, uuid.NewString(), map[string]any{"overlap_hours": 1000}), 422)
}

func TestDisabling(t *testing.T) {
	f := setup(t)
	gone, _ := f.endpoint("/gone")
	failing, _ := f.endpoint("/failing")
	f.hook.answer("/gone", 410)
	f.hook.answer("/failing", 503)
	state := `SELECT status || ' ' || coalesce(disabled_reason, '-') FROM webhook_endpoints WHERE id = $1`
	f.apply(f.place(nil))
	f.hooks.Drain(f.ctx)
	if s := scan[string](f, state, gone); s != "disabled gone" {
		t.Error(s)
	}
	// Nine failures over four days: one more ends it, and not before.
	f.replica(`UPDATE webhook_endpoints SET failure_streak = 8, failing_since = now() - interval '4 days' WHERE id = $1`, failing)
	f.due(failing)
	f.hooks.Drain(f.ctx)
	if s := scan[string](f, state, failing); s != "active -" {
		t.Fatal(s)
	}
	f.due(failing)
	f.hooks.Drain(f.ctx)
	if s := scan[string](f, state, failing); s != "disabled failing" {
		t.Fatal(s)
	}
	n := len(f.hook.got("/failing"))
	f.apply(f.place(nil))
	f.due(failing)
	f.hooks.Drain(f.ctx)
	if len(f.hook.got("/failing")) != n || scan[int](f, `SELECT count(*)::int FROM webhook_deliveries WHERE endpoint_id = $1`, failing) != 1 {
		t.Error("a disabled endpoint gets nothing new")
	}
	// A person fixed it: what was waiting goes out.
	f.hook.answer("/failing", 0)
	v := scan[int64](f, `SELECT version FROM webhook_endpoints WHERE id = $1`, failing)
	a := f.want(f.call(f.boss, "PATCH", "/v1/webhook-endpoints/"+failing, "", map[string]any{"status": "active", "version": v}), 200)
	if a.body["failure_streak"].(float64) != 0 || a.body["disabled_reason"] != nil {
		t.Error(a.raw)
	}
	f.due(failing)
	f.hooks.Drain(f.ctx)
	if len(f.hook.got("/failing")) != n+1 {
		t.Error("the waiting delivery did not go out")
	}
}

func TestPausedKeepsAndPingShows(t *testing.T) {
	f := setup(t)
	id, secret := f.endpoint("/p")
	f.want(f.call(f.boss, "POST", "/v1/webhook-endpoints/"+id+"/test", "", nil), 202)
	f.hooks.Drain(f.ctx)
	if got := f.hook.got("/p"); len(got) != 1 || !strings.Contains(string(got[0].body), `"synthetic":true`) {
		t.Fatal("no ping")
	} else {
		verify(t, got[0], secret)
	}
	a := f.want(f.call(f.boss, "PATCH", "/v1/webhook-endpoints/"+id, "", map[string]any{"status": "paused", "version": 1}), 200)
	f.want(f.call(f.boss, "POST", "/v1/webhook-endpoints/"+id+"/test", "", nil), 409)
	f.apply(f.place(nil))
	f.hooks.Drain(f.ctx)
	if len(f.hook.got("/p")) != 1 {
		t.Error("a paused endpoint got a delivery")
	}
	f.want(f.call(f.boss, "PATCH", "/v1/webhook-endpoints/"+id, "", map[string]any{"status": "active", "version": a.body["version"]}), 200)
	f.hooks.Drain(f.ctx)
	if len(f.hook.got("/p")) != 2 {
		t.Error("what was kept did not go out")
	}
}

func TestAnswersFromBeforeAChangeDoNotCount(t *testing.T) {
	f := setup(t)
	id, _ := f.endpoint("/before")
	f.hook.answer("/before", -1)
	f.apply(f.place(nil))
	done := make(chan struct{})
	go func() { defer close(done); f.hooks.Drain(f.ctx) }()
	for len(f.hook.got("/before")) == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	f.replica(`UPDATE webhook_endpoints SET failure_streak = 9, failing_since = now() - interval '4 days' WHERE id = $1`, id)
	f.want(f.call(f.boss, "PATCH", "/v1/webhook-endpoints/"+id, "", map[string]any{"url": f.hook.srv.URL + "/after", "version": 1}), 200)
	<-done
	if n := scan[int](f, `SELECT failure_streak FROM webhook_endpoints WHERE id = $1`, id); n != 0 {
		t.Error("the old URL's failure counts against the new one")
	}
	f.due(id)
	f.hooks.Drain(f.ctx)
	if len(f.hook.got("/after")) != 1 {
		t.Error("the delivery did not follow the endpoint")
	}
}

func TestEndpointLimitAndReplayAfterLosingAccess(t *testing.T) {
	f := setup(t)
	path := "/v1/merchants/" + f.merchant + "/webhook-endpoints"
	in := map[string]any{"url": f.hook.srv.URL + "/n", "event_types": []string{placedType}}
	first := ""
	for i := range 20 {
		id, _ := f.endpoint("/n")
		if i == 0 {
			first = id
		}
	}
	f.want(f.call(f.boss, "POST", path, uuid.NewString(), in), 409)
	f.want(f.call(f.boss, "PATCH", "/v1/webhook-endpoints/"+first, "", map[string]any{"status": "disabled", "version": 1}), 200)
	key := uuid.NewString()
	f.want(f.call(f.boss, "POST", path, key, in), 201)
	if a := f.want(f.call(f.boss, "PATCH", "/v1/webhook-endpoints/"+first, "", map[string]any{"status": "active", "version": 2}), 409); a.str("code") != "too_many_endpoints" {
		t.Error(a.raw)
	}
	f.want(f.call(f.boss, "POST", path, key, in), 201)
	f.exec(`UPDATE replica_role_bindings SET merchant_id = $3 WHERE tenant_id = $1 AND principal_id = $2`, f.tenant, f.boss.id, f.other)
	f.want(f.call(f.boss, "POST", path, key, in), 404)
}

func TestOneTenantDoesNotTakeTheLane(t *testing.T) {
	// Three tenants, enough to fill the lane between them, whose receivers are slow but well: each answer
	// takes a second. setup pauses what is there, so their endpoints come after it.
	busy := []*fixture{setup(t), setup(t), setup(t)}
	small := setup(t)
	roots := x509.NewCertPool()
	roots.AddCert(small.hook.srv.Certificate())
	for _, big := range busy {
		roots.AddCert(big.hook.srv.Certificate())
		for i := range 5 {
			path := "/busy" + strconv.Itoa(i)
			big.endpoint(path)
			big.hook.answer(path, -2)
		}
		for range 20 {
			big.apply(big.place(nil))
		}
	}
	small.endpoint("/ok")
	for range 5 {
		small.apply(small.place(nil)) // all of it younger than the other's
	}
	w := small.worker(webhooks.Guard{AllowPrivate: true}, 2*time.Second)
	w.Sender = webhooks.NewSender(webhooks.Guard{AllowPrivate: true}, 2*time.Second, roots)
	ctx, cancel := context.WithCancel(small.ctx)
	var wg sync.WaitGroup
	wg.Go(func() { w.Run(ctx, 50*time.Millisecond) })
	deadline := time.Now().Add(3 * time.Second) // the others' backlog takes about seven
	for len(small.hook.got("/ok")) < 5 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	n := len(small.hook.got("/ok"))
	cancel()
	wg.Wait()
	if n != 5 {
		t.Errorf("%d of 5 delivered while three other tenants had a backlog", n)
	}
}

func TestGuardedWorkerReachesNothingPrivate(t *testing.T) {
	f := setup(t)
	id, _ := f.endpoint("/internal")
	f.apply(f.place(nil))
	f.worker(webhooks.Guard{}, time.Second).Drain(f.ctx)
	if n := len(f.hook.got("/internal")); n != 0 {
		t.Fatalf("%d requests reached a loopback address", n)
	}
	if s := scan[string](f, `SELECT last_error FROM webhook_deliveries WHERE endpoint_id = $1`, id); s != "address_unusable" {
		t.Error(s)
	}
}

func TestSlowEndpointHoldsNobodyUp(t *testing.T) {
	f := setup(t)
	f.endpoint("/slow")
	f.endpoint("/fast")
	f.hook.answer("/slow", -1)
	const n = 40
	for range n {
		f.apply(f.place(nil))
	}
	ctx, cancel := context.WithCancel(f.ctx)
	var wg sync.WaitGroup
	wg.Go(func() { f.hooks.Run(ctx, 50*time.Millisecond) })
	deadline := time.Now().Add(1500 * time.Millisecond) // before the first slow request times out at 2 s
	for len(f.hook.got("/fast")) < n && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	fast, slow := len(f.hook.got("/fast")), len(f.hook.got("/slow"))
	cancel()
	wg.Wait()
	if fast != n {
		t.Errorf("%d of %d fast deliveries while another endpoint hung", fast, n)
	}
	if slow > 4 {
		t.Errorf("%d requests open to one endpoint", slow)
	}
}

func TestWorkersShareTheWork(t *testing.T) {
	f := setup(t)
	id, _ := f.endpoint("/race")
	const n = 30
	for range n {
		f.apply(f.place(nil))
	}
	var wg sync.WaitGroup
	for range 4 {
		w := f.worker(webhooks.Guard{AllowPrivate: true}, 2*time.Second)
		wg.Go(func() { w.Drain(f.ctx) })
	}
	wg.Wait()
	f.hooks.Drain(f.ctx)
	seen := map[string]int{}
	for _, h := range f.hook.got("/race") {
		seen[h.id]++
	}
	for e, c := range seen {
		if c != 1 {
			t.Errorf("event %s was delivered %d times", e, c)
		}
	}
	if len(seen) != n || scan[int](f, `SELECT count(*)::int FROM webhook_deliveries WHERE endpoint_id = $1 AND status = 'succeeded' AND attempt_count = 1`, id) != n {
		t.Errorf("%d of %d events delivered", len(seen), n)
	}
}

func TestInterruptedDelivery(t *testing.T) {
	f := setup(t)
	id, _ := f.endpoint("/i")
	f.apply(f.place(nil))
	// A worker claimed it and died.
	f.exec(`UPDATE webhook_deliveries SET status = 'delivering', next_attempt_at = now() + interval '1 minute' WHERE endpoint_id = $1`, id)
	f.hooks.Drain(f.ctx)
	if len(f.hook.got("/i")) != 0 {
		t.Fatal("a claimed delivery was taken before its lease ended")
	}
	f.due(id)
	f.hooks.Drain(f.ctx)
	if len(f.hook.got("/i")) != 1 {
		t.Fatal("it was not taken over")
	}
	if s := scan[string](f, `SELECT string_agg(attempt_no || ':' || coalesce(error_code, 'ok'), ' ' ORDER BY attempt_no) FROM webhook_attempts a
		WHERE delivery_id = (SELECT id FROM webhook_deliveries WHERE endpoint_id = $1)`, id); s != "1:interrupted 2:ok" {
		t.Error(s)
	}
}

func TestOldEventsAndRacingConsumers(t *testing.T) {
	f := setup(t)
	id, _ := f.endpoint("/old")
	f.want(f.call(f.owner, "POST", "/v1/message-templates/install-defaults", "", nil), 200)
	count := `SELECT (SELECT count(*) FROM webhook_deliveries WHERE endpoint_id = $1)::int + (SELECT count(*) FROM customer_messages WHERE tenant_id = $2)::int`
	at := func(d time.Duration) func(*eventsv1.Envelope) {
		return func(e *eventsv1.Envelope) { e.OccurredAt = timestamppb.New(time.Now().Add(d)) }
	}
	f.apply(f.place(at(-100 * time.Hour)))
	f.apply(f.place(at(400 * 24 * time.Hour)))
	if n := scan[int](f, count, id, f.tenant); n != 0 {
		t.Errorf("%d rows for events nobody should hear about", n)
	}
	f.consumer.MaxAge = 28 * 24 * time.Hour // a consumer that was down for weeks: last month's partition is there
	f.apply(f.place(at(-27 * 24 * time.Hour)))
	if n := scan[int](f, count, id, f.tenant); n != 2 {
		t.Errorf("%d rows for a late event, want a delivery and a message", n)
	}
	p := f.place(nil)
	e, err := events.Decode("orders.v1", p.record)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			if err := f.consumer.Apply(f.ctx, *e); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if n := scan[int](f, count, id, f.tenant); n != 4 {
		t.Errorf("%d rows after 20 consumers applied one event, want 2 more", n)
	}
}

// broker hands out its records once.
type broker struct {
	records   []*kgo.Record
	committed []int64
	stop      func()
}

func (b *broker) PollFetches(context.Context) kgo.Fetches {
	if b.records == nil {
		b.stop()
		return nil
	}
	fs := kgo.Fetches{{Topics: []kgo.FetchTopic{{Topic: "orders.v1", Partitions: []kgo.FetchPartition{{Records: b.records}}}}}}
	b.records = nil
	return fs
}

func (b *broker) CommitRecords(_ context.Context, rs ...*kgo.Record) error {
	for _, r := range rs {
		b.committed = append(b.committed, r.Offset)
	}
	return nil
}

func TestConsumerLoop(t *testing.T) {
	f := setup(t)
	f.endpoint("/loop")
	a, b := f.place(nil), f.place(nil)
	ctx, cancel := context.WithCancel(f.ctx)
	br := &broker{stop: cancel}
	for i, v := range [][]byte{a.record, []byte("garbage"), a.record, b.record} {
		br.records = append(br.records, &kgo.Record{Topic: "orders.v1", Offset: int64(i), Value: v})
	}
	// Valid protobuf that no JSON can hold must not stop the others either.
	odd := f.place(func(e *eventsv1.Envelope) {
		data, err := proto.Marshal(&fulfilmentv1.PickupReady{Pickup: &fulfilmentv1.Pickup{CollectBy: &timestamppb.Timestamp{Nanos: -1}}})
		if err != nil {
			t.Fatal(err)
		}
		e.Source, e.Type, e.Data = "fulfilment", "commerceos.fulfilment.pickup.ready.v1", data
	})
	br.records = append([]*kgo.Record{{Topic: "fulfilment.v1", Offset: 9, Value: odd.record}}, br.records...)
	f.consumer.Client = br
	f.consumer.Run(ctx)
	f.hooks.Drain(f.ctx)
	if len(br.committed) != 5 || len(f.hook.got("/loop")) != 2 {
		t.Errorf("committed %v, delivered %d", br.committed, len(f.hook.got("/loop")))
	}
}
