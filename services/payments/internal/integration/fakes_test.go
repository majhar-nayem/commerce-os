//go:build integration

package integration

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeStripe speaks the part of Stripe's API the adapter uses, with the behaviour that matters here: an
// idempotency key replays its first answer, stored server errors included.
type fakeStripe struct {
	t       *testing.T
	srv     *httptest.Server
	mu      sync.Mutex
	n       int
	intents map[string]*sIntent
	refunds []*sRefund
	replies map[string]reply
	faults  map[string][]string // per operation, used up in order
	calls   map[string]int      // per operation
	held    map[string]hold     // the next answer of an operation is computed, then waits
	// refundStatus is what a new refund starts as.
	refundStatus string
}

type hold struct{ arrived, release chan struct{} }

func (s *fakeStripe) hold(op string) (arrived, release chan struct{}) {
	h := hold{make(chan struct{}), make(chan struct{})}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.held[op] = h
	return h.arrived, h.release
}

type sIntent struct {
	id, status, currency, reason, decline string
	amount, capturable, received          int64
	manual                                bool
	meta                                  map[string]string
}

type sRefund struct {
	id, intent, status string
	amount             int64
	meta               map[string]string
}

type reply struct {
	status int
	body   any
}

// Faults.
const (
	drop     = "drop"  // done, and the connection breaks before the answer
	crash    = "crash" // done, and answered (now and under the same key later) with a 500
	down     = "down"  // not done: 503, nothing stored
	declined = "declined"
	limited  = "limited"
	badKey   = "bad_key"
)

func newStripe(t *testing.T) *fakeStripe {
	s := &fakeStripe{t: t, intents: map[string]*sIntent{}, replies: map[string]reply{}, faults: map[string][]string{},
		calls: map[string]int{}, held: map[string]hold{}, refundStatus: "succeeded"}
	s.srv = httptest.NewServer(s)
	t.Cleanup(s.srv.Close)
	return s
}

func (s *fakeStripe) fault(op string, kinds ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.faults[op] = append(s.faults[op], kinds...)
}

func (s *fakeStripe) called(op string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls[op]
}

func (s *fakeStripe) intent(id string) sIntent {
	s.mu.Lock()
	defer s.mu.Unlock()
	return *s.intents[id]
}

func (s *fakeStripe) change(id string, fn func(*sIntent)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(s.intents[id])
}

// pay is the shopper confirming the payment in the hosted fields.
func (s *fakeStripe) pay(id string) {
	s.change(id, func(i *sIntent) {
		if i.status, i.decline = "succeeded", ""; i.manual {
			i.status, i.capturable = "requires_capture", i.amount
		} else {
			i.received = i.amount
		}
	})
}

// returned is what the provider has sent back for an intent.
func (s *fakeStripe) returned(id string) (n int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.refunds {
		if r.intent == id && r.status != "failed" {
			n += r.amount
		}
	}
	return n
}

func sErr(status int, typ, code string) reply {
	return reply{status, map[string]any{"error": map[string]any{"type": typ, "code": code}}}
}

func (s *fakeStripe) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	_ = r.ParseForm()
	path := strings.Split(strings.TrimPrefix(r.URL.Path, "/v1/"), "/")
	op := map[string]string{"POST payment_intents 1": "create", "GET payment_intents 2": "retrieve", "POST payment_intents 3": path[len(path)-1],
		"POST refunds 1": "refund", "GET refunds 1": "list_refunds", "GET refunds 2": "get_refund"}[fmt.Sprintf("%s %s %d", r.Method, path[0], len(path))]
	key := r.Header.Get("Idempotency-Key")
	if r.Header.Get("Authorization") != "Bearer sk_test_integration" || op == "" || (r.Method == "POST") != (key != "") {
		s.t.Errorf("fake stripe: bad request %s %s", r.Method, r.URL.Path)
	}
	s.mu.Lock()
	s.calls[op]++
	fault := ""
	if f := s.faults[op]; len(f) > 0 {
		fault, s.faults[op] = f[0], f[1:]
	}
	var out reply
	stored, replay := s.replies[key]
	switch {
	case fault == down:
		out = reply{503, nil}
	case fault == limited:
		out = sErr(429, "invalid_request_error", "rate_limit")
	case fault == badKey:
		out = sErr(401, "invalid_request_error", "")
	case replay && key != "":
		out = stored
	default:
		if fault == declined {
			out = sErr(402, "card_error", "card_declined")
		} else {
			out = s.serve(op, path, r.Form)
		}
		if fault == crash {
			out = sErr(500, "api_error", "")
		}
		if key != "" {
			s.replies[key] = out
		}
	}
	h, waiting := s.held[op]
	delete(s.held, op)
	s.mu.Unlock()
	if waiting {
		close(h.arrived)
		<-h.release
	}
	if fault == drop {
		c, _, _ := w.(http.Hijacker).Hijack()
		_ = c.Close()
		return
	}
	w.Header().Set("Request-Id", "req_"+op)
	w.WriteHeader(out.status)
	_ = json.NewEncoder(w).Encode(out.body)
}

func meta(f url.Values) map[string]string {
	m := map[string]string{}
	for k := range f {
		if name, ok := strings.CutPrefix(k, "metadata["); ok {
			m[strings.TrimSuffix(name, "]")] = f.Get(k)
		}
	}
	return m
}

func (s *fakeStripe) serve(op string, path []string, f url.Values) reply {
	num := func(k string) int64 { n, _ := strconv.ParseInt(f.Get(k), 10, 64); return n }
	s.n++
	switch op {
	case "create":
		i := &sIntent{id: fmt.Sprintf("pi_%d", s.n), status: "requires_payment_method", currency: f.Get("currency"), amount: num("amount"),
			manual: f.Get("capture_method") == "manual", meta: meta(f)}
		s.intents[i.id] = i
		return reply{200, i.wire()}
	case "refund":
		i := s.intents[f.Get("payment_intent")]
		if i == nil {
			return sErr(404, "invalid_request_error", "resource_missing")
		}
		total := num("amount")
		for _, r := range s.refunds {
			if r.intent == i.id && r.status != "failed" {
				total += r.amount
			}
		}
		if total > i.received {
			return sErr(400, "invalid_request_error", "charge_already_refunded")
		}
		r := &sRefund{id: fmt.Sprintf("re_%d", s.n), intent: i.id, status: s.refundStatus, amount: num("amount"), meta: meta(f)}
		s.refunds = append(s.refunds, r)
		return reply{200, s.refundWire(r)}
	case "list_refunds":
		data := []any{}
		for _, r := range s.refunds {
			if r.intent == f.Get("payment_intent") {
				data = append(data, s.refundWire(r))
			}
		}
		return reply{200, map[string]any{"object": "list", "data": data, "has_more": false}}
	case "get_refund":
		for _, r := range s.refunds {
			if r.id == path[1] {
				return reply{200, s.refundWire(r)}
			}
		}
		return sErr(404, "invalid_request_error", "resource_missing")
	}
	i := s.intents[path[1]]
	if i == nil {
		return sErr(404, "invalid_request_error", "resource_missing")
	}
	switch op {
	case "capture":
		n := num("amount_to_capture")
		if i.status != "requires_capture" || n > i.capturable {
			return sErr(400, "invalid_request_error", "payment_intent_unexpected_state")
		}
		i.received += n
		if i.capturable -= n; f.Get("final_capture") != "false" || i.capturable == 0 {
			i.status, i.capturable = "succeeded", 0
		}
	case "cancel":
		if i.status == "succeeded" || i.status == "processing" {
			return sErr(400, "invalid_request_error", "payment_intent_unexpected_state")
		}
		i.status, i.capturable = "canceled", 0
	}
	return reply{200, i.wire()}
}

func (i *sIntent) wire() any {
	m := map[string]any{"id": i.id, "object": "payment_intent", "status": i.status, "currency": i.currency, "amount": i.amount,
		"amount_capturable": i.capturable, "amount_received": i.received, "client_secret": i.id + "_secret_shopper",
		"metadata": i.meta, "cancellation_reason": nil, "last_payment_error": nil}
	if i.reason != "" {
		m["cancellation_reason"] = i.reason
	}
	if i.decline != "" {
		m["last_payment_error"] = map[string]any{"code": "card_declined", "decline_code": i.decline}
	}
	return m
}

func (s *fakeStripe) refundWire(r *sRefund) any {
	return map[string]any{"id": r.id, "object": "refund", "status": r.status, "currency": s.intents[r.intent].currency,
		"amount": r.amount, "metadata": r.meta}
}

const webhookSecret = "whsec_integration"

// event builds a signed webhook about an intent.
func event(id, typ, intentID, secret string) (body, signature string) {
	body = fmt.Sprintf(`{"id":%q,"type":%q,"livemode":false,"data":{"object":{"id":"obj_1","object":"charge","payment_intent":%q,"nested":[{"client_secret":"pi_x_secret_y"}]}}}`, id, typ, intentID)
	now := time.Now().Unix()
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%d.%s", now, body)
	return body, fmt.Sprintf("t=%d,v1=%s", now, hex.EncodeToString(mac.Sum(nil)))
}

// fakeCheckout answers GetOrderByCheckout and counts nudges.
type fakeCheckout struct {
	srv    *httptest.Server
	mu     sync.Mutex
	orders map[string]string // checkout → order ID, "none" (final), "down"; missing: still in flight
	nudges map[string]int
}

func newCheckout(t *testing.T) *fakeCheckout {
	c := &fakeCheckout{orders: map[string]string{}, nudges: map[string]int{}}
	c.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+checkoutToken || r.Header.Get("X-Caller-Service") != "payments" {
			t.Errorf("fake checkout: unauthenticated call")
		}
		p := strings.Split(r.URL.Path, "/") // /internal/v1/checkouts/{id}/…
		id := p[4]
		c.mu.Lock()
		defer c.mu.Unlock()
		if p[5] == "payment-changed" {
			c.nudges[id]++
			w.WriteHeader(http.StatusAccepted)
			return
		}
		body := map[string]any{"checkout_id": id, "status": "x", "order_id": nil, "final": false}
		switch o := c.orders[id]; o {
		case "":
		case "down":
			w.WriteHeader(http.StatusBadGateway)
			return
		case "none":
			body["final"] = true
		default:
			body["order_id"], body["final"] = o, true
		}
		_ = json.NewEncoder(w).Encode(body)
	}))
	t.Cleanup(c.srv.Close)
	return c
}

func (c *fakeCheckout) set(checkoutID, order string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.orders[checkoutID] = order
}
