// Package httpapi is the fulfilment service's HTTP adapter. Three kinds of caller, told apart by route:
//
//	console    /v1/...                       the gateway token and the identity the edge asserted: store staff
//	internal   /internal/v1/...              Bearer service token, X-Tenant-Id and X-Caller-Service; each
//	                                         route names its callers (support, dispatcher)
//	carrier    /webhooks/carriers/{account}  nobody we can identify: the carrier's signature is the credential
//
// Part 05 names gRPC for the internal calls; they are JSON over HTTP here, like the other services',
// until the gRPC contracts land [OPEN: Part 05 §5.11]. Errors leave as RFC 9457 problems.
package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/fulfilment"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// API serves the fulfilment endpoints.
type API struct {
	Service      *fulfilment.Service
	GatewayToken string // empty: identity headers are trusted from any caller (development only)
	ServiceToken string // empty: internal routes are open (development only)
	Ready        func(ctx context.Context) error
	Log          *slog.Logger
}

const (
	maxBody    = 32 << 10 // a 100-line parcel fits comfortably
	maxWebhook = 256 << 10
	maxPage    = 100
)

// WebhookHandler returns the one route the internet may reach, served on its own port.
func (a *API) WebhookHandler() http.Handler {
	mux := http.NewServeMux()
	// Bodies held in memory at once: in all, for one tenant and for one account. A sender who knows some
	// accounts and sends slowly must not shut the others out. Carriers redeliver what is turned away.
	var mu sync.Mutex
	held := map[string]int{}
	take := func(w http.ResponseWriter, key string, limit int) (release func(), ok bool) {
		mu.Lock()
		defer mu.Unlock()
		if held[key] >= limit {
			problem(w, http.StatusServiceUnavailable, "busy", "too many webhooks at once; deliver this one again")
			return nil, false
		}
		held[key]++
		return func() {
			mu.Lock()
			defer mu.Unlock()
			if held[key]--; held[key] == 0 {
				delete(held, key)
			}
		}, true
	}
	mux.HandleFunc("POST /webhooks/carriers/{account}", func(w http.ResponseWriter, r *http.Request) {
		// The account's share comes first, so that a burst for one account never holds more than that of the whole.
		account := strings.ToLower(r.PathValue("account"))
		releaseAccount, ok := take(w, "account "+account, 8)
		if !ok {
			return
		}
		defer releaseAccount()
		release, ok := take(w, "all", 64)
		if !ok {
			return
		}
		defer release()
		tenant, err := a.Service.CarrierAccountTenant(r.Context(), account)
		if err != nil {
			a.fail(w, r, err)
			return
		}
		releaseTenant, ok := take(w, "tenant "+tenant, 16)
		if !ok {
			return
		}
		defer releaseTenant()
		a.webhook(w, r, tenant, account)
	})
	return mux
}

// Handler returns the health, console and internal routes.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", a.readyz)

	mux.Handle("GET /v1/merchants/{id}/fulfilment-orders", a.console(a.listOrders))
	mux.Handle("GET /v1/merchants/{id}/fulfilment-problems", a.console(a.problems))
	mux.Handle("GET /v1/fulfilment-orders/{id}", a.console(a.getOrder))
	mux.Handle("POST /v1/orders/{id}/confirm-pickup", a.console(a.confirmPickup))
	mux.Handle("POST /v1/fulfilment-orders/{id}/shipments", a.console(a.pack))
	mux.Handle("GET /v1/shipments/{id}", a.console(a.getShipment))
	mux.Handle("GET /v1/shipments/{id}/label", a.console(a.label))
	mux.Handle("POST /v1/shipments/{id}/void", a.console(a.void))
	mux.Handle("POST /v1/shipments/{id}/ship", a.console(a.ship))
	mux.Handle("POST /v1/pickups/{id}/ready", a.console(a.ready))
	mux.Handle("POST /v1/pickups/{id}/collect", a.console(a.collect))
	mux.Handle("GET /v1/merchants/{id}/carrier-accounts", a.console(a.listCarriers))
	mux.Handle("POST /v1/merchants/{id}/carrier-accounts", a.console(a.connectCarrier))
	mux.Handle("PATCH /v1/carrier-accounts/{id}", a.console(a.setCarrier))

	mux.Handle("GET /internal/v1/orders/{id}/shipments", a.internal(a.forOrder, "support", "dispatcher"))
	mux.Handle("GET /internal/v1/shipments/{id}", a.internal(a.shipmentFor, "support", "dispatcher"))
	mux.Handle("GET /internal/v1/pickups/{id}/code", a.internal(a.code, "dispatcher"))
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

type caller struct {
	tenant        string
	principal     fulfilment.Principal // console
	service       string               // internal
	merchant      string               // internal; "" when the caller does not act for one merchant
	correlationID string
}

type handler func(w http.ResponseWriter, r *http.Request, c caller)

func parseID(s string) (string, bool) {
	u, err := uuid.Parse(s)
	return u.String(), err == nil && len(s) == 36
}

// common reads the tenant and the correlation ID and caps the body.
func common(w http.ResponseWriter, r *http.Request) (c caller, ok bool) {
	if c.tenant, ok = parseID(r.Header.Get("X-Tenant-Id")); !ok {
		problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed X-Tenant-Id")
		return c, false
	}
	if c.correlationID, ok = parseID(r.Header.Get("X-Correlation-Id")); !ok {
		c.correlationID = uuid.NewString()
	}
	w.Header().Set("X-Correlation-Id", c.correlationID)
	w.Header().Set("Cache-Control", "no-store")
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	return c, true
}

// console reads the gateway-asserted principal. Every value must be well formed; nothing defaults.
func (a *API) console(h handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.GatewayToken != "" && !tokenMatches(r.Header.Get("X-Gateway-Token"), a.GatewayToken) {
			problem(w, http.StatusUnauthorized, "unauthenticated", "the request did not come through the gateway")
			return
		}
		c, ok := common(w, r)
		if !ok {
			return
		}
		id, ok := parseID(r.Header.Get("X-Principal-Id"))
		typ := r.Header.Get("X-Principal-Type")
		if !ok || (typ != "user" && typ != "api_key") {
			problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed principal headers")
			return
		}
		c.principal = fulfilment.Principal{Type: typ, ID: id, CorrelationID: c.correlationID}
		if a.GatewayToken != "" { // only the gateway can say where a request came from
			c.principal.ClientIP = outbox.AuditIP(r.Header.Get("X-Client-Ip"))
		}
		h(w, r, c)
	})
}

// internal serves other services. The service token proves the caller is one of ours; X-Caller-Service
// says which, and only the services a route names may call it [OPEN: per-service credentials, so one
// service cannot claim to be another]. Support acts for a merchant and must say which; whoever says one
// sees that merchant's things only.
func (a *API) internal(h handler, allowed ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if a.ServiceToken != "" && (!ok || !tokenMatches(bearer, a.ServiceToken)) {
			problem(w, http.StatusUnauthorized, "unauthenticated", "send Authorization: Bearer <service token>")
			return
		}
		c, ok := common(w, r)
		if !ok {
			return
		}
		if c.service = r.Header.Get("X-Caller-Service"); !slices.Contains(allowed, c.service) {
			problem(w, http.StatusForbidden, "forbidden", "this call is for "+strings.Join(allowed, ", "))
			return
		}
		if m := r.Header.Get("X-Merchant-Id"); m != "" || c.service == "support" {
			if c.merchant, ok = parseID(m); !ok {
				problem(w, http.StatusBadRequest, "invalid_request", "send X-Merchant-Id")
				return
			}
		}
		h(w, r, c)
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

// decode reads one JSON object strictly and returns the hash an idempotency key is bound to: the route,
// its ID and the body. A nil v means the request takes no body.
func decode(w http.ResponseWriter, r *http.Request, v any) (hash []byte, ok bool) {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			problem(w, http.StatusRequestEntityTooLarge, "body_too_large", "the request body is too large")
		} else {
			problem(w, http.StatusBadRequest, "invalid_json", "the request body was cut off")
		}
		return nil, false
	}
	if v == nil {
		if len(bytes.TrimSpace(raw)) != 0 {
			problem(w, http.StatusBadRequest, "invalid_json", "this request takes no body")
			return nil, false
		}
		return nil, true
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(v) != nil || dec.Decode(&struct{}{}) != io.EOF {
		problem(w, http.StatusBadRequest, "invalid_json", "the body must be one JSON object with the documented fields")
		return nil, false
	}
	sum := sha256.Sum256([]byte(r.Pattern + "\n" + strings.ToLower(r.PathValue("id")) + "\n" + string(raw)))
	return sum[:], true
}

func idempotencyKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	key := r.Header.Get("Idempotency-Key")
	if len(key) < 8 || len(key) > 255 || strings.ContainsFunc(key, func(r rune) bool { return r < 0x21 || r > 0x7e }) {
		problem(w, http.StatusBadRequest, "idempotency_key_required", "send an Idempotency-Key of 8 to 255 printable ASCII characters")
		return "", false
	}
	return key, true
}

// fail maps errors onto problems; anything unexpected is logged and hidden.
func (a *API) fail(w http.ResponseWriter, r *http.Request, err error) {
	var e *fulfilment.Error
	var pg *pgconn.PgError
	switch {
	case errors.As(err, &e):
		problem(w, e.Status, e.Code, e.Message)
		return
	case errors.Is(err, store.ErrKeyReused):
		problem(w, http.StatusUnprocessableEntity, "idempotency_key_reused", "this Idempotency-Key was used for a different request")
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

// settled answers a request to do something outside: 200 when it is done, 202 while its outcome is not
// known (it goes on by itself; ask again to see), 409 when it was refused.
func (a *API) settled(w http.ResponseWriter, r *http.Request, v any, done, pending bool, why *string, err error) {
	switch {
	case err != nil:
		a.fail(w, r, err)
	case done:
		writeJSON(w, http.StatusOK, v)
	case pending:
		writeJSON(w, http.StatusAccepted, v)
	default:
		detail := "it was refused"
		if why != nil {
			detail += ": " + *why
		}
		problem(w, http.StatusConflict, "refused", detail)
	}
}

func (a *API) listOrders(w http.ResponseWriter, r *http.Request, c caller) {
	q := r.URL.Query()
	f := fulfilment.Filter{Status: q.Get("status"), LocationID: q.Get("location_id"), After: q.Get("after"), Limit: 50}
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > maxPage {
			problem(w, http.StatusUnprocessableEntity, "invalid_request", "limit is 1 to 100")
			return
		}
		f.Limit = n
	}
	list, err := a.Service.ListOrders(r.Context(), c.tenant, c.principal, r.PathValue("id"), f)
	var next *string
	if len(list) == f.Limit {
		next = &list[len(list)-1].ID
	}
	a.answer(w, r, http.StatusOK, map[string]any{"items": list, "next_after": next}, err)
}

func (a *API) problems(w http.ResponseWriter, r *http.Request, c caller) {
	list, err := a.Service.Problems(r.Context(), c.tenant, c.principal, r.PathValue("id"))
	a.answer(w, r, http.StatusOK, map[string]any{"items": list}, err)
}

func (a *API) getOrder(w http.ResponseWriter, r *http.Request, c caller) {
	v, err := a.Service.GetOrder(r.Context(), c.tenant, c.principal, r.PathValue("id"))
	a.answer(w, r, http.StatusOK, v, err)
}

func (a *API) pack(w http.ResponseWriter, r *http.Request, c caller) {
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var b fulfilment.Pack
	hash, ok := decode(w, r, &b)
	if !ok {
		return
	}
	v, replayed, err := a.Service.Pack(r.Context(), c.tenant, c.principal, r.PathValue("id"), b, key, hash, c.correlationID)
	a.answer(w, r, created(replayed), v, err)
}

func created(replayed bool) int {
	if replayed {
		return http.StatusOK
	}
	return http.StatusCreated
}

func (a *API) getShipment(w http.ResponseWriter, r *http.Request, c caller) {
	v, err := a.Service.GetShipment(r.Context(), c.tenant, c.principal, r.PathValue("id"))
	a.answer(w, r, http.StatusOK, v, err)
}

// label sends the carrier's bytes. They are not ours, so a browser must never run them as a page.
func (a *API) label(w http.ResponseWriter, r *http.Request, c caller) {
	contentType, data, err := a.Service.Label(r.Context(), c.tenant, c.principal, r.PathValue("id"))
	if err != nil {
		a.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", `attachment; filename="label"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "sandbox")
	_, _ = w.Write(data)
}

func (a *API) confirmPickup(w http.ResponseWriter, r *http.Request, c caller) {
	if _, ok := decode(w, r, nil); !ok {
		return
	}
	d, err := a.Service.ConfirmPickup(r.Context(), c.tenant, c.principal, r.PathValue("id"), c.correlationID)
	status := http.StatusOK
	if !d.Planned {
		status = http.StatusAccepted
	}
	a.answer(w, r, status, d, err)
}

func (a *API) void(w http.ResponseWriter, r *http.Request, c caller) {
	if _, ok := decode(w, r, nil); !ok {
		return
	}
	v, err := a.Service.Void(r.Context(), c.tenant, c.principal, r.PathValue("id"), c.correlationID)
	a.settled(w, r, v, v.Status == "voided", v.VoidRequested, v.Problem, err)
}

func (a *API) ship(w http.ResponseWriter, r *http.Request, c caller) {
	if _, ok := decode(w, r, nil); !ok {
		return
	}
	v, err := a.Service.Ship(r.Context(), c.tenant, c.principal, r.PathValue("id"), c.correlationID)
	a.settled(w, r, v, v.ShippedAt != nil, v.HandoverRequested, v.Problem, err)
}

func (a *API) ready(w http.ResponseWriter, r *http.Request, c caller) {
	var b struct {
		CollectBy *time.Time `json:"collect_by"`
	}
	if _, ok := decode(w, r, &b); !ok {
		return
	}
	v, err := a.Service.Ready(r.Context(), c.tenant, c.principal, r.PathValue("id"), b.CollectBy, c.correlationID)
	a.answer(w, r, http.StatusOK, v, err)
}

func (a *API) collect(w http.ResponseWriter, r *http.Request, c caller) {
	var b struct {
		VerifiedBy string `json:"verified_by"`
		Code       string `json:"code"`
	}
	if _, ok := decode(w, r, &b); !ok {
		return
	}
	v, err := a.Service.Collect(r.Context(), c.tenant, c.principal, r.PathValue("id"), b.VerifiedBy, b.Code, c.correlationID)
	a.settled(w, r, v, v.CollectedAt != nil, v.HandoverRequested, v.Problem, err)
}

func (a *API) listCarriers(w http.ResponseWriter, r *http.Request, c caller) {
	list, err := a.Service.ListCarriers(r.Context(), c.tenant, c.principal, r.PathValue("id"))
	a.answer(w, r, http.StatusOK, map[string]any{"items": list}, err)
}

func (a *API) connectCarrier(w http.ResponseWriter, r *http.Request, c caller) {
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var b fulfilment.ConnectCarrier
	hash, ok := decode(w, r, &b)
	if !ok {
		return
	}
	v, replayed, err := a.Service.ConnectCarrier(r.Context(), c.tenant, c.principal, r.PathValue("id"), b, key, hash)
	a.answer(w, r, created(replayed), v, err)
}

func (a *API) setCarrier(w http.ResponseWriter, r *http.Request, c caller) {
	var b struct {
		Status string `json:"status"`
	}
	if _, ok := decode(w, r, &b); !ok {
		return
	}
	v, err := a.Service.SetCarrierStatus(r.Context(), c.tenant, c.principal, r.PathValue("id"), b.Status)
	a.answer(w, r, http.StatusOK, v, err)
}

func (a *API) forOrder(w http.ResponseWriter, r *http.Request, c caller) {
	list, err := a.Service.ForOrder(r.Context(), c.tenant, c.merchant, r.PathValue("id"))
	a.answer(w, r, http.StatusOK, map[string]any{"fulfilment_orders": list}, err)
}

func (a *API) shipmentFor(w http.ResponseWriter, r *http.Request, c caller) {
	v, err := a.Service.ShipmentFor(r.Context(), c.tenant, c.merchant, r.PathValue("id"))
	a.answer(w, r, http.StatusOK, v, err)
}

func (a *API) code(w http.ResponseWriter, r *http.Request, c caller) {
	code, err := a.Service.Code(r.Context(), c.tenant, c.merchant, r.PathValue("id"))
	a.answer(w, r, http.StatusOK, map[string]string{"code": code}, err)
}

// webhook answers 200 only once the notification is stored, so the carrier redelivers whatever was not.
func (a *API) webhook(w http.ResponseWriter, r *http.Request, tenant, account string) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxWebhook))
	if err != nil {
		problem(w, http.StatusRequestEntityTooLarge, "body_too_large", "the request body is too large or was cut off")
		return
	}
	if err := a.Service.Webhook(r.Context(), tenant, account, body, r.Header.Get("X-Carrier-Signature"), uuid.NewString()); err != nil {
		a.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusOK)
}
