package provider

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// What a failed call means for the money is the adapter's whole job: a wrong "declined" would let a
// caller pay or refund twice.
func TestClassify(t *testing.T) {
	doc := func(typ, code string) string { return fmt.Sprintf(`{"error":{"type":%q,"code":%q}}`, typ, code) }
	cases := []struct {
		name   string
		status int
		body   string
		want   Kind
	}{
		{"card declined", 402, doc("card_error", "card_declined"), Declined},
		{"invalid request", 400, doc("invalid_request_error", "amount_too_small"), Declined},
		{"key reused with other parameters", 400, doc("idempotency_error", ""), Unknown},
		{"key in flight", 409, doc("invalid_request_error", "idempotency_key_in_use"), Unknown},
		{"400 from something that is not Stripe", 400, `<html>bad gateway</html>`, Unknown},
		{"rate limited", 429, doc("invalid_request_error", "rate_limit"), NotExecuted},
		{"wrong key", 401, doc("invalid_request_error", ""), Auth},
		{"missing permission", 403, `{}`, Auth},
		{"no such object", 404, doc("invalid_request_error", "resource_missing"), NotFound},
		{"server error", 500, doc("api_error", ""), Unknown},
		{"overloaded", 503, ``, Unknown},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := KindOf(classify(c.status, []byte(c.body), "req_1")); got != c.want {
				t.Fatalf("got %s, want %s", got, c.want)
			}
		})
	}
	if KindOf(context.DeadlineExceeded) != Unknown {
		t.Fatal("an error nobody classified must be unknown")
	}
}

func TestUnreadableSuccessIsUnknown(t *testing.T) {
	for _, body := range []string{`not json`, `{}`, `{"id":"pi_1","object":"payment_intent","status":"a_new_status"}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(body)) }))
		s := &Stripe{BaseURL: srv.URL, Key: "sk_test_x", HTTP: srv.Client()}
		_, err := s.Capture(t.Context(), "k", "pi_1", 100, true)
		srv.Close()
		if err == nil || KindOf(err) != Unknown {
			t.Fatalf("%s: got %v, want unknown", body, err)
		}
	}
}

func TestCurrenciesWithAnotherUnitAreRefused(t *testing.T) {
	s := &Stripe{BaseURL: "http://127.0.0.1:1", HTTP: http.DefaultClient}
	for _, c := range []CreateIntent{{Currency: "UGX", Amount: 500}, {Currency: "KWD", Amount: 1001}} {
		if _, err := s.CreateIntent(t.Context(), "k", c); KindOf(err) != Declined || CodeOf(err) != "currency_not_supported" {
			t.Fatalf("%s %d: got %v", c.Currency, c.Amount, err)
		}
	}
}

func TestVerifyWebhook(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	s := &Stripe{WebhookSecret: "whsec_test"}
	body := `{"id":"evt_1","type":"charge.refunded","livemode":false,"data":{"object":{"id":"ch_1","object":"charge","payment_intent":"pi_9"}}}`
	sign := func(secret, body string, at time.Time) string {
		mac := hmac.New(sha256.New, []byte(secret))
		fmt.Fprintf(mac, "%d.%s", at.Unix(), body)
		return fmt.Sprintf("t=%d,v1=%s", at.Unix(), hex.EncodeToString(mac.Sum(nil)))
	}
	ev, err := s.VerifyWebhook([]byte(body), sign("whsec_test", body, now), now)
	if err != nil || ev != (Event{ID: "evt_1", Type: "charge.refunded", ProviderIntentID: "pi_9"}) {
		t.Fatalf("got %+v, %v", ev, err)
	}
	live := `{"id":"evt_2","type":"x","livemode":true}`
	refused := map[string]struct{ body, sig string }{
		"another secret":        {body, sign("whsec_other", body, now)},
		"changed body":          {body + " ", sign("whsec_test", body, now)},
		"too old":               {body, sign("whsec_test", body, now.Add(-6*time.Minute))},
		"no signature":          {body, ""},
		"live event, test keys": {live, sign("whsec_test", live, now)},
	}
	for name, c := range refused {
		if _, err := s.VerifyWebhook([]byte(c.body), c.sig, now); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := (&Stripe{}).VerifyWebhook([]byte(body), sign("", body, now), now); err == nil {
		t.Error("an account without a webhook secret must refuse every webhook")
	}
}
