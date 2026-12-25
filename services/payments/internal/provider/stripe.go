package provider

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// StripeURL is Stripe's API.
const StripeURL = "https://api.stripe.com"

// The API version the shapes below were written against; Stripe answers in it whatever the account's
// default is [TO VERIFY: move to a current version before production].
const stripeVersion = "2024-06-20"

const signatureTolerance = 5 * time.Minute

// Stripe is the adapter for one Stripe account. It speaks the HTTP API directly: the calls are few, and
// how each failure is read is the point of the adapter.
type Stripe struct {
	BaseURL       string
	Key           string
	WebhookSecret string
	Live          bool // whether Key is a live key; webhooks from the other mode are refused
	HTTP          *http.Client
}

var _ Provider = (*Stripe)(nil)

type stripeIntent struct {
	ID                 string            `json:"id"`
	Object             string            `json:"object"`
	Status             string            `json:"status"`
	Currency           string            `json:"currency"`
	Amount             int64             `json:"amount"`
	AmountCapturable   int64             `json:"amount_capturable"`
	AmountReceived     int64             `json:"amount_received"`
	ClientSecret       string            `json:"client_secret"`
	CancellationReason string            `json:"cancellation_reason"`
	Metadata           map[string]string `json:"metadata"`
	LastPaymentError   *struct {
		Code        string `json:"code"`
		DeclineCode string `json:"decline_code"`
	} `json:"last_payment_error"`
}

var stripeStatus = map[string]string{
	"requires_payment_method": RequiresPaymentMethod,
	"requires_confirmation":   RequiresPaymentMethod,
	"requires_action":         RequiresAction,
	"processing":              Processing,
	"requires_capture":        Authorised,
	"succeeded":               Captured,
	"canceled":                Canceled,
}

func (s stripeIntent) intent() (Intent, error) {
	status, ok := stripeStatus[s.Status]
	if !ok || s.Object != "payment_intent" || s.ID == "" {
		return Intent{}, &Error{Kind: Unknown, Code: "unreadable_reply", Detail: "status " + strconv.Quote(s.Status)}
	}
	i := Intent{ID: s.ID, Status: status, Currency: strings.ToUpper(s.Currency), Amount: s.Amount,
		Capturable: s.AmountCapturable, Received: s.AmountReceived, ClientSecret: s.ClientSecret,
		Expired: status == Canceled && s.CancellationReason == "automatic", IntentRef: s.Metadata["cos_payment_intent_id"]}
	if e := s.LastPaymentError; e != nil {
		if i.FailureCode = e.DeclineCode; i.FailureCode == "" {
			i.FailureCode = e.Code
		}
	}
	return i, nil
}

type stripeRefund struct {
	ID            string            `json:"id"`
	Object        string            `json:"object"`
	Status        string            `json:"status"`
	Currency      string            `json:"currency"`
	Amount        int64             `json:"amount"`
	FailureReason string            `json:"failure_reason"`
	Metadata      map[string]string `json:"metadata"`
}

func (s stripeRefund) refund() (Refund, error) {
	r := Refund{ID: s.ID, Currency: strings.ToUpper(s.Currency), Amount: s.Amount, FailureCode: s.FailureReason,
		RefundRef: s.Metadata["cos_refund_id"]}
	switch s.Status {
	case "succeeded":
		r.Status = RefundSucceeded
	case "pending", "requires_action":
		r.Status = RefundPending
	case "failed", "canceled":
		r.Status = RefundFailed
		if r.FailureCode == "" {
			r.FailureCode = "refund_" + s.Status
		}
	}
	if r.Status == "" || s.Object != "refund" || s.ID == "" {
		return Refund{}, &Error{Kind: Unknown, Code: "unreadable_reply", Detail: "refund status " + strconv.Quote(s.Status)}
	}
	return r, nil
}

// CreateIntent creates a PaymentIntent the shopper confirms in Stripe's hosted fields.
func (s *Stripe) CreateIntent(ctx context.Context, key string, req CreateIntent) (Intent, error) {
	if err := checkAmount(req.Currency, req.Amount); err != nil {
		return Intent{}, err
	}
	f := url.Values{
		"amount":                             {strconv.FormatInt(req.Amount, 10)},
		"currency":                           {strings.ToLower(req.Currency)},
		"automatic_payment_methods[enabled]": {"true"},
		"metadata[cos_payment_intent_id]":    {req.IntentRef},
	}
	if req.CheckoutID != "" {
		f.Set("metadata[cos_checkout_id]", req.CheckoutID)
	}
	if req.Manual {
		f.Set("capture_method", "manual")
		// Capture per parcel needs multicapture, which not every card or account has [TO VERIFY per account].
		f.Set("payment_method_options[card][request_multicapture]", "if_available")
	} else {
		f.Set("capture_method", "automatic")
	}
	return s.intent(ctx, http.MethodPost, "/v1/payment_intents", key, f)
}

// RetrieveIntent reads a PaymentIntent.
func (s *Stripe) RetrieveIntent(ctx context.Context, id string) (Intent, error) {
	return s.intent(ctx, http.MethodGet, "/v1/payment_intents/"+url.PathEscape(id), "", nil)
}

// Capture captures part or all of an authorisation.
func (s *Stripe) Capture(ctx context.Context, key, id string, amount int64, final bool) (Intent, error) {
	f := url.Values{"amount_to_capture": {strconv.FormatInt(amount, 10)}}
	if !final {
		f.Set("final_capture", "false")
	}
	return s.intent(ctx, http.MethodPost, "/v1/payment_intents/"+url.PathEscape(id)+"/capture", key, f)
}

// CancelIntent cancels a PaymentIntent, releasing whatever it holds.
func (s *Stripe) CancelIntent(ctx context.Context, key, id string) (Intent, error) {
	return s.intent(ctx, http.MethodPost, "/v1/payment_intents/"+url.PathEscape(id)+"/cancel", key, url.Values{})
}

// CreateRefund refunds part or all of what was captured.
func (s *Stripe) CreateRefund(ctx context.Context, key string, req CreateRefund) (Refund, error) {
	var out stripeRefund
	err := s.do(ctx, http.MethodPost, "/v1/refunds", key, url.Values{
		"payment_intent":                  {req.ProviderIntentID},
		"amount":                          {strconv.FormatInt(req.Amount, 10)},
		"metadata[cos_payment_intent_id]": {req.IntentRef},
		"metadata[cos_refund_id]":         {req.RefundRef},
	}, &out)
	if err != nil {
		return Refund{}, err
	}
	return out.refund()
}

// RetrieveRefund reads a refund.
func (s *Stripe) RetrieveRefund(ctx context.Context, id string) (Refund, error) {
	var out stripeRefund
	if err := s.do(ctx, http.MethodGet, "/v1/refunds/"+url.PathEscape(id), "", nil, &out); err != nil {
		return Refund{}, err
	}
	return out.refund()
}

// FindRefund pages through the intent's refunds. "None" is claimed only after the last page.
func (s *Stripe) FindRefund(ctx context.Context, providerIntentID, refundRef string) (*Refund, error) {
	after := ""
	for range 20 {
		q := url.Values{"payment_intent": {providerIntentID}, "limit": {"100"}}
		if after != "" {
			q.Set("starting_after", after)
		}
		var page struct {
			Object  string         `json:"object"`
			Data    []stripeRefund `json:"data"`
			HasMore bool           `json:"has_more"`
		}
		if err := s.do(ctx, http.MethodGet, "/v1/refunds?"+q.Encode(), "", nil, &page); err != nil {
			return nil, err
		}
		if page.Object != "list" {
			return nil, &Error{Kind: Unknown, Code: "unreadable_reply", Detail: "refund list"}
		}
		for _, r := range page.Data {
			if r.Metadata["cos_refund_id"] == refundRef {
				got, err := r.refund()
				return &got, err
			}
			after = r.ID
		}
		if !page.HasMore {
			return nil, nil
		}
	}
	return nil, &Error{Kind: Unknown, Code: "too_many_refunds"}
}

func (s *Stripe) intent(ctx context.Context, method, path, key string, form url.Values) (Intent, error) {
	var out stripeIntent
	if err := s.do(ctx, method, path, key, form, &out); err != nil {
		return Intent{}, err
	}
	return out.intent()
}

func (s *Stripe) do(ctx context.Context, method, path, key string, form url.Values, out any) error {
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, s.BaseURL+path, body)
	if err != nil {
		return &Error{Kind: NotExecuted, Code: "bad_request_url"}
	}
	req.Header.Set("Authorization", "Bearer "+s.Key)
	req.Header.Set("Stripe-Version", stripeVersion)
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	res, err := s.HTTP.Do(req)
	if err != nil {
		// A connection that failed may still have carried the request: only Stripe knows.
		return &Error{Kind: Unknown, Code: "unreachable"}
	}
	defer res.Body.Close()
	id := res.Header.Get("Request-Id")
	raw, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		return &Error{Kind: Unknown, Code: "unreadable_reply", RequestID: id}
	}
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		if err := json.Unmarshal(raw, out); err != nil {
			return &Error{Kind: Unknown, Code: "unreadable_reply", RequestID: id}
		}
		return nil
	}
	return classify(res.StatusCode, raw, id)
}

// classify reads a Stripe error. Only a 400, 402 or 404 with an error document says "it did not happen";
// a key still in flight (409), a key that came back with other parameters, and every 5xx do not.
func classify(status int, raw []byte, requestID string) error {
	var doc struct {
		Error struct {
			Type        string `json:"type"`
			Code        string `json:"code"`
			DeclineCode string `json:"decline_code"`
			Param       string `json:"param"`
		} `json:"error"`
	}
	readable := json.Unmarshal(raw, &doc) == nil && doc.Error.Type != ""
	e := &Error{Kind: Unknown, Code: doc.Error.DeclineCode, RequestID: requestID,
		Detail: strings.TrimSpace("http " + strconv.Itoa(status) + " " + doc.Error.Type + " " + doc.Error.Param)}
	if e.Code == "" {
		e.Code = doc.Error.Code
	}
	if e.Code == "" {
		e.Code = "http_" + strconv.Itoa(status)
	}
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		e.Kind = Auth
	case status == http.StatusTooManyRequests:
		e.Kind = NotExecuted
	case !readable || doc.Error.Type == "idempotency_error":
		e.Kind = Unknown
	case status == http.StatusNotFound:
		e.Kind = NotFound
	case status == http.StatusBadRequest || status == http.StatusPaymentRequired:
		e.Kind = Declined
	}
	return e
}

// Currencies whose Stripe amount is not the ISO 4217 minor unit [TO VERIFY against Stripe's currency
// page]. Sending our amount would charge a hundredth or a hundred times the price, so they are refused.
var stripeOtherUnit = map[string]bool{"ISK": true, "MGA": true, "UGX": true}

// Three-decimal currencies: Stripe wants the last digit to be 0.
var stripeThreeDecimals = map[string]bool{"BHD": true, "JOD": true, "KWD": true, "OMR": true, "TND": true}

func checkAmount(currency string, amount int64) error {
	if stripeOtherUnit[currency] || stripeThreeDecimals[currency] && amount%10 != 0 {
		return &Error{Kind: Declined, Code: "currency_not_supported", Detail: currency}
	}
	return nil
}

// VerifyWebhook checks the Stripe-Signature header (t=…,v1=…): an HMAC of "t.body" under the endpoint's
// secret, not older than five minutes, so a captured webhook cannot be replayed later.
func (s *Stripe) VerifyWebhook(body []byte, signature string, now time.Time) (Event, error) {
	var ts string
	var sums []string
	for _, part := range strings.Split(signature, ",") {
		k, v, _ := strings.Cut(strings.TrimSpace(part), "=")
		switch k {
		case "t":
			ts = v
		case "v1":
			sums = append(sums, v)
		}
	}
	at, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || s.WebhookSecret == "" || now.Sub(time.Unix(at, 0)).Abs() > signatureTolerance {
		return Event{}, ErrSignature
	}
	mac := hmac.New(sha256.New, []byte(s.WebhookSecret))
	mac.Write([]byte(ts + "."))
	mac.Write(body)
	want := mac.Sum(nil)
	ok := false
	for _, sum := range sums { // several while the secret is being rolled
		got, err := hex.DecodeString(sum)
		ok = ok || err == nil && hmac.Equal(got, want)
	}
	if !ok {
		return Event{}, ErrSignature
	}
	var ev struct {
		ID       string `json:"id"`
		Type     string `json:"type"`
		Livemode bool   `json:"livemode"`
		Data     struct {
			Object struct {
				ID            string          `json:"id"`
				Object        string          `json:"object"`
				PaymentIntent json.RawMessage `json:"payment_intent"`
			} `json:"object"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &ev); err != nil || ev.ID == "" || ev.Type == "" || len(ev.ID) > 255 || len(ev.Type) > 255 {
		return Event{}, &Error{Kind: Declined, Code: "unreadable_event"}
	}
	if ev.Livemode != s.Live {
		return Event{}, &Error{Kind: Declined, Code: "wrong_mode"}
	}
	out := Event{ID: ev.ID, Type: ev.Type}
	if ev.Data.Object.Object == "payment_intent" {
		out.ProviderIntentID = ev.Data.Object.ID
	} else { // a charge, a refund: the ID, unless expanded
		_ = json.Unmarshal(ev.Data.Object.PaymentIntent, &out.ProviderIntentID)
	}
	return out, nil
}
