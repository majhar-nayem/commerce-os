// Package httpapi is the payments service's HTTP adapter. Two kinds of caller, told apart by route:
//
//	internal   /internal/v1/...      Bearer service token, X-Tenant-Id, X-Caller-Service and, except
//	                                 from checkout, X-Merchant-Id; each route names its callers
//	provider   /webhooks/{account}   nobody we can identify: the provider's signature is the credential
//
// Part 05 names gRPC for the internal calls; they are JSON over HTTP here, like the other services',
// until the gRPC contracts land [OPEN: Part 05 §5.11]. Errors leave as RFC 9457 problems.
package httpapi

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/services/payments/internal/payments"
)

// API serves the payments endpoints.
type API struct {
	Service      *payments.Service
	ServiceToken string // empty: internal routes are open (development only)
	Ready        func(ctx context.Context) error
	Log          *slog.Logger
}

const (
	maxBody    = 16 << 10
	maxWebhook = 1 << 20
)

// WebhookHandler returns the one route the internet may reach. It is served on its own port, so exposing
// it cannot expose the money API.
func (a *API) WebhookHandler() http.Handler {
	mux := http.NewServeMux()
	slots := make(chan struct{}, 32) // bodies held in memory at once; the provider redelivers what is turned away
	mux.HandleFunc("POST /webhooks/{account}", func(w http.ResponseWriter, r *http.Request) {
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
			a.webhook(w, r)
		default:
			problem(w, http.StatusServiceUnavailable, "busy", "too many webhooks at once; deliver this one again")
		}
	})
	return mux
}

// Handler returns the health and internal routes.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", a.readyz)

	mux.Handle("POST /internal/v1/payment-intents", a.internal(a.create, "checkout"))
	mux.Handle("GET /internal/v1/payment-intents/{id}", a.internal(a.get, "checkout", "orders", "exceptions", "support", "ai"))
	mux.Handle("GET /internal/v1/payment-intents/{id}/activity", a.internal(a.activity, "orders", "exceptions", "support", "ai"))
	mux.Handle("POST /internal/v1/payment-intents/{id}/cancel", a.internal(a.cancel, "checkout"))
	mux.Handle("POST /internal/v1/payment-intents/{id}/void", a.internal(a.void, "orders"))
	mux.Handle("POST /internal/v1/payment-intents/{id}/captures", a.internal(a.capture, "orders"))
	mux.Handle("POST /internal/v1/payment-intents/{id}/refunds", a.internal(a.refund, "orders", "exceptions"))
	return mux
}

func (a *API) readyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := a.Ready(ctx); err != nil {
		a.Log.Warn("not ready", "error", err)
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// tokenMatches compares digests, so the comparison takes the same time whatever the lengths.
func tokenMatches(got, want string) bool {
	g, w := sha256.Sum256([]byte(got)), sha256.Sum256([]byte(want))
	return subtle.ConstantTimeCompare(g[:], w[:]) == 1
}

type caller struct{ tenant, service, merchant, correlationID string }

type handler func(w http.ResponseWriter, r *http.Request, c caller)

// internal serves other services. The service token proves the caller is one of ours; X-Caller-Service
// says which, and only the services a route names may call it [OPEN: per-service credentials, so one
// service cannot claim to be another].
func (a *API) internal(h handler, allowed ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if a.ServiceToken != "" && (!ok || !tokenMatches(bearer, a.ServiceToken)) {
			problem(w, http.StatusUnauthorized, "unauthenticated", "send Authorization: Bearer <service token>")
			return
		}
		tenant, err := uuid.Parse(r.Header.Get("X-Tenant-Id"))
		if err != nil || len(r.Header.Get("X-Tenant-Id")) != 36 {
			problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed X-Tenant-Id")
			return
		}
		svc := r.Header.Get("X-Caller-Service")
		if !slices.Contains(allowed, svc) {
			problem(w, http.StatusForbidden, "forbidden", "this call is for "+strings.Join(allowed, ", "))
			return
		}
		// Whoever acts for a merchant says which, and touches that merchant's payments only. Checkout names
		// the merchant when it creates a payment, and is given no other payment's ID.
		merchant := ""
		if svc != "checkout" {
			u, err := uuid.Parse(r.Header.Get("X-Merchant-Id"))
			if err != nil || len(r.Header.Get("X-Merchant-Id")) != 36 {
				problem(w, http.StatusBadRequest, "invalid_request", "send X-Merchant-Id")
				return
			}
			merchant = u.String()
		}
		corr := r.Header.Get("X-Correlation-Id")
		if u, err := uuid.Parse(corr); err != nil || len(corr) != 36 {
			corr = uuid.NewString()
		} else {
			corr = u.String()
		}
		if id := r.PathValue("id"); id != "" {
			u, err := uuid.Parse(id)
			if err != nil || len(id) != 36 {
				problem(w, http.StatusNotFound, "not_found", "no such payment intent")
				return
			}
			r.SetPathValue("id", u.String())
		}
		w.Header().Set("X-Correlation-Id", corr)
		w.Header().Set("Cache-Control", "no-store")
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		h(w, r, caller{tenant.String(), svc, merchant, corr})
	})
}

func problem(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "https://commerceos.dev/problems/" + code,
		"title": http.StatusText(status), "status": status, "code": code, "detail": detail})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// decode reads one JSON object strictly: unknown fields and trailing data are errors.
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	err := dec.Decode(v)
	if err == nil && dec.Decode(&struct{}{}) != io.EOF {
		err = errors.New("trailing data")
	}
	var maxBytes *http.MaxBytesError
	switch {
	case err == nil:
		return true
	case errors.As(err, &maxBytes):
		problem(w, http.StatusRequestEntityTooLarge, "body_too_large", "the request body is too large")
	default:
		problem(w, http.StatusBadRequest, "invalid_json", "the body must be one JSON object with the documented fields")
	}
	return false
}

// fail maps errors onto problems; anything unexpected is logged and hidden.
func (a *API) fail(w http.ResponseWriter, r *http.Request, err error) {
	var e *payments.Error
	var pg *pgconn.PgError
	switch {
	case errors.As(err, &e):
		problem(w, e.Status, e.Code, e.Message)
		return
	case errors.As(err, &pg): // database errors can quote row values; log only their codes
		a.Log.Error("request failed", "path", r.Pattern, "sqlstate", pg.Code, "constraint", pg.ConstraintName)
	default:
		a.Log.Error("request failed", "path", r.Pattern, "error", err)
	}
	problem(w, http.StatusServiceUnavailable, "unavailable", "the request was not finished; it is safe to retry")
}

func (a *API) answer(w http.ResponseWriter, r *http.Request, status int, v any, err error) {
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, status, v)
}

func badRequest(w http.ResponseWriter, detail string) {
	problem(w, http.StatusBadRequest, "invalid_request", detail)
}

// Minor units travel as decimal strings (M2.3): JSON numbers lose precision past 2^53.
var minorUnits = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

func amount(s string) (int64, bool) {
	if !minorUnits.MatchString(s) {
		return 0, false
	}
	n, err := strconv.ParseInt(s, 10, 64)
	return n, err == nil
}

var currency = regexp.MustCompile(`^[A-Z]{3}$`)

func (a *API) create(w http.ResponseWriter, r *http.Request, c caller) {
	key := r.Header.Get("Idempotency-Key")
	if len(key) < 8 || len(key) > 255 || strings.ContainsFunc(key, func(r rune) bool { return r < 0x21 || r > 0x7e }) {
		problem(w, http.StatusBadRequest, "idempotency_key_required", "send an Idempotency-Key of 8 to 255 printable ASCII characters")
		return
	}
	var b struct {
		MerchantID  string            `json:"merchant_id"`
		Currency    string            `json:"currency"`
		AmountMinor string            `json:"amount_minor"`
		CheckoutID  string            `json:"checkout_id"`
		Metadata    map[string]string `json:"metadata"`
	}
	if !decode(w, r, &b) {
		return
	}
	merchant, merr := uuid.Parse(b.MerchantID)
	checkout, cerr := uuid.Parse(b.CheckoutID)
	n, ok := amount(b.AmountMinor)
	if merr != nil || cerr != nil || !ok || !currency.MatchString(b.Currency) {
		badRequest(w, "send merchant_id, checkout_id, currency and a positive amount_minor as a decimal string")
		return
	}
	for k, v := range b.Metadata { // the provider's metadata is written by this service, not by the caller
		if k != "cos_checkout_id" || v != b.CheckoutID {
			badRequest(w, "metadata may hold only cos_checkout_id, equal to checkout_id")
			return
		}
	}
	v, err := a.Service.Create(r.Context(), c.tenant, key, payments.CreateInput{MerchantID: merchant.String(),
		CheckoutID: checkout.String(), Currency: b.Currency, Amount: n}, c.correlationID)
	a.answer(w, r, http.StatusCreated, v, err)
}

// get asks the provider for checkout, which decides on the answer; the others read what is recorded.
func (a *API) get(w http.ResponseWriter, r *http.Request, c caller) {
	v, err := a.Service.Get(r.Context(), c.tenant, c.merchant, r.PathValue("id"), c.service == "checkout", c.correlationID)
	a.answer(w, r, http.StatusOK, v, err)
}

func (a *API) activity(w http.ResponseWriter, r *http.Request, c caller) {
	v, err := a.Service.Activity(r.Context(), c.tenant, c.merchant, r.PathValue("id"))
	a.answer(w, r, http.StatusOK, v, err)
}

func (a *API) cancel(w http.ResponseWriter, r *http.Request, c caller) {
	var b struct {
		Reason string `json:"reason"`
	}
	if !decode(w, r, &b) {
		return
	}
	// A reason in an unexpected form must not keep a payment alive.
	if payments.CheckReason(b.Reason) != nil {
		b.Reason = "checkout_ended"
	}
	v, err := a.Service.Cancel(r.Context(), c.tenant, r.PathValue("id"), b.Reason, c.correlationID)
	a.answer(w, r, http.StatusOK, v, err)
}

type request struct {
	SourceID    string `json:"source_id"`
	Attempt     int    `json:"attempt"`
	AmountMinor string `json:"amount_minor"`
	Currency    string `json:"currency"`
	OrderID     string `json:"order_id"`
}

func (b request) ask(r *http.Request, c caller) payments.Ask {
	n, _ := amount(b.AmountMinor) // 0 is refused by the service
	return payments.Ask{Requester: c.service, MerchantID: c.merchant, IntentID: r.PathValue("id"), SourceID: b.SourceID, Attempt: b.Attempt,
		Amount: n, Currency: b.Currency, OrderID: b.OrderID, CorrelationID: c.correlationID}
}

func (a *API) capture(w http.ResponseWriter, r *http.Request, c caller) {
	var b struct {
		request
		Final bool `json:"final"`
	}
	if !decode(w, r, &b) {
		return
	}
	ask := b.ask(r, c)
	ask.Final = b.Final
	v, err := a.Service.RequestCapture(r.Context(), c.tenant, ask)
	a.answer(w, r, http.StatusAccepted, v, err)
}

func (a *API) refund(w http.ResponseWriter, r *http.Request, c caller) {
	var b struct {
		request
		ReasonCode string `json:"reason_code"`
	}
	if !decode(w, r, &b) {
		return
	}
	ask := b.ask(r, c)
	ask.Reason = b.ReasonCode
	v, err := a.Service.RequestRefund(r.Context(), c.tenant, ask)
	a.answer(w, r, http.StatusAccepted, v, err)
}

func (a *API) void(w http.ResponseWriter, r *http.Request, c caller) {
	var b struct {
		ReasonCode string `json:"reason_code"`
		OrderID    string `json:"order_id"`
	}
	if !decode(w, r, &b) {
		return
	}
	v, err := a.Service.RequestVoid(r.Context(), c.tenant, payments.Ask{Requester: c.service, MerchantID: c.merchant, IntentID: r.PathValue("id"),
		Reason: b.ReasonCode, OrderID: b.OrderID, CorrelationID: c.correlationID})
	a.answer(w, r, http.StatusAccepted, v, err)
}

// webhook answers 200 only once the event is stored, so the provider redelivers whatever was not.
func (a *API) webhook(w http.ResponseWriter, r *http.Request) {
	if !a.Service.KnowsAccount(r.PathValue("account")) {
		problem(w, http.StatusNotFound, "not_found", "no such account")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxWebhook))
	if err != nil {
		problem(w, http.StatusRequestEntityTooLarge, "body_too_large", "the request body is too large or was cut off")
		return
	}
	if err := a.Service.Webhook(r.Context(), r.PathValue("account"), body, r.Header.Get("Stripe-Signature")); err != nil {
		a.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusOK)
}
