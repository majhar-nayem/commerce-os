//go:build integration

package integration

import (
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/provider"
)

func (f *fixture) defaults() {
	f.t.Helper()
	a := f.want(f.call(f.owner, "POST", "/v1/message-templates/install-defaults", "", nil), 200)
	if n := len(a.body["added"].([]any)); n != len(messages.Catalogue) {
		f.t.Fatalf("%d templates installed", n)
	}
}

// state is "status attempts last_error suppression_reason" of the message about an order.
func (f *fixture) state(p placed) string {
	f.t.Helper()
	return scan[string](f, `SELECT concat_ws(' ', status, attempt_count, coalesce(last_error, '-'), coalesce(suppression_reason, '-'))
		FROM customer_messages WHERE order_id = $1`, p.order)
}

func (f *fixture) expect(p placed, want string) {
	f.t.Helper()
	if got := f.state(p); got != want {
		f.t.Errorf("message is %q, want %q", got, want)
	}
}

func TestMessageIsSentOnce(t *testing.T) {
	f := setup(t)
	f.defaults()
	p := f.place(nil)
	f.apply(p)
	f.apply(p)
	f.mails.Pass(f.ctx)
	f.mails.Pass(f.ctx)
	sent := f.carrier.to(p.email)
	if len(sent) != 1 {
		t.Fatalf("sent %d times", len(sent))
	}
	if m := sent[0]; !strings.Contains(m.Subject, "SYN-1001") || !strings.Contains(m.Body, "Synthetic Shopper") || !strings.Contains(m.Body, "120.00 USD") {
		t.Errorf("%+v", m)
	}
	f.expect(p, "sent 1 - -")
	// Nothing the database holds names the person.
	row := scan[string](f, `SELECT m::text FROM customer_messages m WHERE order_id = $1`, p.order)
	if strings.Contains(row, "example.test") || strings.Contains(row, "Synthetic") {
		t.Errorf("personal data is stored: %s", row)
	}
	id := scan[string](f, `SELECT id::text FROM customer_messages WHERE order_id = $1`, p.order)
	a := f.want(f.call(f.boss, "GET", "/v1/messages/"+id, "", nil), 200)
	if a.str("status") != "sent" || strings.Contains(a.raw, "example.test") {
		t.Error(a.raw)
	}
	f.want(f.call(f.rival, "GET", "/v1/messages/"+id, "", nil), 404)
	f.want(f.call(f.viewer, "GET", "/v1/messages/"+id, "", nil), 403)
	f.want(f.callAs(uuid.NewString(), f.boss, "GET", "/v1/messages/"+id, "", nil), 404)
	list := f.want(f.call(f.boss, "GET", "/v1/merchants/"+f.merchant+"/messages?order_id="+p.order, "", nil), 200)
	if len(list.body["messages"].([]any)) != 1 {
		t.Error(list.raw)
	}
	f.want(f.call(f.boss, "POST", "/v1/messages/"+id+"/retry", "", nil), 409)
}

func TestWhoIsNotWrittenTo(t *testing.T) {
	f := setup(t)
	f.defaults()
	erased, nobody, forgotten := f.place(nil), f.place(nil), f.place(nil)
	f.person(erased, map[string]any{"erased": true})
	f.person(nobody, map[string]any{"erased": false, "contact": map[string]any{"email": "", "name": "x"}})
	for _, p := range []placed{erased, nobody, forgotten} {
		f.apply(p)
	}
	// The customer is erased between the event and the send, and orders has not caught up.
	f.exec(`INSERT INTO replica_erasures (tenant_id, customer_id, requested_at, source_event_id)
		SELECT tenant_id, customer_id, now(), uuidv7() FROM customer_messages WHERE order_id = $1`, forgotten.order)
	f.mails.Pass(f.ctx)
	f.expect(erased, "suppressed 0 - erased")
	f.expect(nobody, "suppressed 0 - no_address")
	f.expect(forgotten, "suppressed 0 - erased")
	if n := len(f.carrier.sent); n != 0 {
		t.Errorf("%d messages were sent", n)
	}
}

func TestUnknownOutcomeIsNotRepeated(t *testing.T) {
	f := setup(t)
	f.defaults()
	p := f.place(nil)
	f.apply(p)
	f.carrier.answers = []error{errors.New("connection reset after the message was handed over")}
	f.mails.Pass(f.ctx)
	f.expect(p, "outcome_unknown 1 no_answer -")
	f.due(p.order)
	f.mails.Pass(f.ctx)
	if n := len(f.carrier.to(p.email)); n != 1 {
		t.Fatalf("the service sent it again by itself: %d", n)
	}
	id := scan[string](f, `SELECT id::text FROM customer_messages WHERE order_id = $1`, p.order)
	f.want(f.call(f.apiKey, "POST", "/v1/messages/"+id+"/retry", "", nil), 403)
	f.want(f.call(f.boss, "POST", "/v1/messages/"+id+"/retry", "", nil), 202)
	f.mails.Pass(f.ctx)
	f.expect(p, "sent 2 - -")

	// A worker that died while sending leaves the same doubt.
	q := f.place(nil)
	f.apply(q)
	f.exec(`UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('x'), next_attempt_at = now() + interval '1 minute' WHERE order_id = $1`, q.order)
	f.mails.Pass(f.ctx)
	f.expect(q, "sending 1 - -")
	f.due(q.order)
	f.mails.Pass(f.ctx)
	f.expect(q, "outcome_unknown 1 interrupted -")

	// With a provider that recognises a repeat, sending again is safe.
	f.carrier.idempotent = true
	r := f.place(nil)
	f.apply(r)
	f.carrier.answers = []error{errors.New("no answer")}
	f.mails.Pass(f.ctx)
	f.expect(r, "failed 1 no_answer -")
	f.due(r.order)
	f.mails.Pass(f.ctx)
	f.expect(r, "sent 2 - -")
}

func TestRefusals(t *testing.T) {
	f := setup(t)
	f.defaults()
	later, bad := f.place(nil), f.place(nil)
	f.apply(later)
	f.carrier.answers = []error{&provider.Refused{Code: "busy"}}
	f.mails.Pass(f.ctx)
	f.expect(later, "failed 1 busy -")
	f.mails.Pass(f.ctx) // not due yet
	f.expect(later, "failed 1 busy -")
	for range 7 {
		f.due(later.order)
		f.carrier.answers = []error{&provider.Refused{Code: "busy"}}
		f.mails.Pass(f.ctx)
	}
	f.expect(later, "dead 8 busy -")

	f.apply(bad)
	f.carrier.answers = []error{&provider.Refused{Code: "no_such_user", Permanent: true, BadAddress: true}}
	f.mails.Pass(f.ctx)
	f.expect(bad, "dead 1 no_such_user -")
	next := f.place(nil) // the same address again, in another case
	f.person(next, map[string]any{"erased": false, "contact": map[string]any{"email": strings.ToUpper(bad.email[:1]) + bad.email[1:], "name": "x"}})
	f.apply(next)
	f.mails.Pass(f.ctx)
	f.expect(next, "suppressed 0 - suppressed_address")
}

func TestOrdersAway(t *testing.T) {
	f := setup(t)
	f.defaults()
	p := f.place(nil)
	f.apply(p)
	f.orders.down = true
	f.mails.Pass(f.ctx)
	f.expect(p, "pending 0 orders_unavailable -")
	f.orders.down = false
	f.due(p.order)
	f.mails.Pass(f.ctx)
	f.expect(p, "sent 1 - -")

	lost := f.place(nil)
	f.apply(lost)
	f.orders.mu.Lock()
	lostKey := f.tenant + "/" + f.merchant + "/" + lost.order
	row := f.orders.orders[lostKey]
	delete(f.orders.orders, lostKey)
	f.orders.mu.Unlock()
	f.mails.Pass(f.ctx)
	f.expect(lost, "pending 0 order_not_found -")
	f.orders.mu.Lock()
	f.orders.orders[lostKey] = row
	f.orders.mu.Unlock()
	f.due(lost.order)
	f.mails.Pass(f.ctx)
	f.expect(lost, "sent 1 - -")

	late := f.place(nil)
	f.apply(late)
	old := late
	f.replica(`UPDATE customer_messages SET event_occurred_at = event_occurred_at - interval '4 days' WHERE order_id = $1 AND
		date_trunc('month', event_occurred_at - interval '4 days') = date_trunc('month', event_occurred_at)`, old.order)
	if scan[bool](f, `SELECT event_occurred_at < now() - interval '3 days' FROM customer_messages WHERE order_id = $1`, old.order) {
		f.mails.Pass(f.ctx)
		f.expect(old, "dead 0 too_late -")
		// A person wants it sent all the same, and one refusal does not end that.
		id := scan[string](f, `SELECT id::text FROM customer_messages WHERE order_id = $1`, old.order)
		f.want(f.call(f.boss, "POST", "/v1/messages/"+id+"/retry", "", nil), 202)
		f.carrier.answers = []error{&provider.Refused{Code: "busy"}}
		f.mails.Pass(f.ctx)
		f.expect(old, "failed 1 busy -")
		f.due(old.order)
		f.mails.Pass(f.ctx)
		f.expect(old, "sent 2 - -")
	}
}

func TestSendersShareTheWork(t *testing.T) {
	f := setup(t)
	f.defaults()
	var all []placed
	for range 20 {
		p := f.place(nil)
		f.apply(p)
		all = append(all, p)
	}
	var wg sync.WaitGroup
	for range 4 {
		w := &messages.Worker{Store: f.st, Orders: f.mails.Orders, Providers: f.mails.Providers, AddressKey: f.mails.AddressKey, Log: f.log}
		wg.Go(func() {
			for w.Pass(f.ctx) > 0 {
			}
		})
	}
	wg.Wait()
	for _, p := range all {
		if n := len(f.carrier.to(p.email)); n != 1 {
			t.Errorf("sent %d times", n)
		}
	}
}

func TestTemplates(t *testing.T) {
	f := setup(t)
	f.defaults()
	if a := f.want(f.call(f.owner, "POST", "/v1/message-templates/install-defaults", "", nil), 200); len(a.body["added"].([]any)) != 0 {
		t.Error("a second install changes nothing")
	}
	path := "/v1/merchants/" + f.merchant + "/message-templates"
	in := map[string]any{"key": "order.confirmation", "locale": "en", "channel": "email", "subject": "Ours {{ order_number }}", "body": "<b>{{ customer_name }}</b>"}
	for p, status := range map[principal]int{f.viewer: 403, f.apiKey: 403, f.rival: 404} {
		f.want(f.call(p, "POST", path, "", in), status)
	}
	f.want(f.call(f.boss, "POST", "/v1/message-templates/install-defaults", "", nil), 404) // the shared ones are everybody's
	id := f.want(f.call(f.boss, "POST", path, "", in), 201).str("id")
	f.want(f.call(f.boss, "POST", path, "", in), 409)
	one := "/v1/message-templates/" + id
	f.want(f.call(f.rival, "GET", one, "", nil), 404)

	subject := func() string {
		p := f.place(nil)
		f.apply(p)
		f.mails.Pass(f.ctx)
		sent := f.carrier.to(p.email)
		if len(sent) != 1 {
			t.Fatalf("sent %d", len(sent))
		}
		return sent[0].Subject
	}
	if s := subject(); s != "Order SYN-1001 received" {
		t.Errorf("a draft is not used: %q", s)
	}
	f.want(f.call(f.boss, "POST", one+"/activate", "", map[string]any{"version": 7}), 422)
	f.want(f.call(f.boss, "POST", one+"/activate", "", map[string]any{"version": 1}), 200)
	if s := subject(); s != "Ours SYN-1001" {
		t.Errorf("the merchant's own wins: %q", s)
	}
	f.want(f.call(f.boss, "POST", one+"/versions", "", map[string]any{"subject": "Bad", "body": "{{ card_number }}"}), 422)
	f.want(f.call(f.boss, "POST", one+"/versions", "", map[string]any{"subject": "Bad", "body": "<script>x</script>"}), 422)
	f.want(f.call(f.boss, "POST", one+"/versions", "", map[string]any{"subject": "New {{ order_number }}", "body": "{{ order_total }}"}), 201)
	if s := subject(); s != "Ours SYN-1001" {
		t.Errorf("a new version waits for its activation: %q", s)
	}
	pre := f.want(f.call(f.viewer, "POST", one+"/preview", "", map[string]any{}), 200)
	if pre.str("subject") != "New SAMPLE-1001" || pre.str("body") != "120.00 USD" {
		t.Error(pre.raw)
	}
	pre = f.want(f.call(f.boss, "POST", one+"/preview", "", map[string]any{"content": map[string]any{"subject": "x", "body": "{{ customer_name }}"}}), 200)
	if pre.str("body") != "Sample Customer" {
		t.Error(pre.raw)
	}
	f.want(f.call(f.boss, "POST", one+"/activate", "", map[string]any{"version": 2}), 200)
	if s := subject(); s != "New SYN-1001" {
		t.Error(s)
	}
	f.want(f.call(f.boss, "POST", one+"/retire", "", nil), 200)
	f.want(f.call(f.boss, "POST", one+"/activate", "", map[string]any{"version": 1}), 409)
	if s := subject(); s != "Order SYN-1001 received" {
		t.Errorf("after retiring, the shared one again: %q", s)
	}
	sms := f.want(f.call(f.boss, "POST", path, "", map[string]any{"key": "order.confirmation", "locale": "en", "channel": "sms", "body": "{{ order_number }}"}), 201)
	if a := f.want(f.call(f.boss, "POST", "/v1/message-templates/"+sms.str("id")+"/activate", "", map[string]any{"version": 1}), 409); a.str("code") != "channel_unavailable" {
		t.Error(a.raw)
	}
}
