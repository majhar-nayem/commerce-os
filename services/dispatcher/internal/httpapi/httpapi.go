// Package httpapi is the dispatcher's HTTP adapter for the console: every route takes the gateway token
// and the identity the edge asserted. No service calls the dispatcher: it works from events. Errors leave
// as RFC 9457 problems.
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
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/core"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/store"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/webhooks"
)

// API serves the console's endpoints.
type API struct {
	Store        *store.Store
	Webhooks     *webhooks.Service
	Messages     *messages.Service
	GatewayToken string // empty: identity headers are trusted from any caller (development only)
	Wake         func() // tells the workers something may be due
	Ready        func(ctx context.Context) error
	Log          *slog.Logger
}

const maxBody = 512 << 10 // a long template

// Handler returns the routes.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", a.readyz)

	// Without a merchant in the path the thing belongs to every merchant, which takes a tenant-wide role.
	for _, of := range []string{"/v1/merchants/{merchant}", "/v1"} {
		mux.Handle("POST "+of+"/webhook-endpoints", a.console(a.createEndpoint))
		mux.Handle("GET "+of+"/webhook-endpoints", a.console(a.listEndpoints))
		mux.Handle("POST "+of+"/message-templates", a.console(a.createTemplate))
		mux.Handle("GET "+of+"/message-templates", a.console(a.listTemplates))
	}
	mux.Handle("GET /v1/webhook-event-types", a.console(a.eventTypes))
	mux.Handle("GET /v1/webhook-endpoints/{id}", a.console(a.getEndpoint))
	mux.Handle("PATCH /v1/webhook-endpoints/{id}", a.console(a.updateEndpoint))
	mux.Handle("POST /v1/webhook-endpoints/{id}/rotate-secret", a.console(a.rotateSecret))
	mux.Handle("POST /v1/webhook-endpoints/{id}/test", a.console(a.testEndpoint))
	mux.Handle("GET /v1/webhook-endpoints/{id}/deliveries", a.console(a.listDeliveries))
	mux.Handle("GET /v1/webhook-deliveries/{id}", a.console(a.getDelivery))
	mux.Handle("POST /v1/webhook-deliveries/{id}/redeliver", a.console(a.redeliver))

	mux.Handle("GET /v1/message-keys", a.console(a.messageKeys))
	mux.Handle("POST /v1/message-templates/install-defaults", a.console(a.installDefaults))
	mux.Handle("GET /v1/message-templates/{id}", a.console(a.getTemplate))
	mux.Handle("POST /v1/message-templates/{id}/versions", a.console(a.addVersion))
	mux.Handle("POST /v1/message-templates/{id}/activate", a.console(a.activateTemplate))
	mux.Handle("POST /v1/message-templates/{id}/retire", a.console(a.retireTemplate))
	mux.Handle("POST /v1/message-templates/{id}/preview", a.console(a.previewTemplate))
	mux.Handle("GET /v1/merchants/{merchant}/messages", a.console(a.listMessages))
	mux.Handle("GET /v1/messages/{id}", a.console(a.getMessage))
	mux.Handle("POST /v1/messages/{id}/retry", a.console(a.retryMessage))
	return mux
}

func (a *API) readyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := a.Ready(ctx); err != nil {
		a.Log.Warn("not ready", "error", store.LogError(err))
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
	tenant    string
	principal core.Principal
}

type handler func(w http.ResponseWriter, r *http.Request, c caller)

// console reads the gateway-asserted tenant and principal. Every value must be well formed; nothing defaults.
func (a *API) console(h handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.GatewayToken != "" && !tokenMatches(r.Header.Get("X-Gateway-Token"), a.GatewayToken) {
			problem(w, http.StatusUnauthorized, "unauthenticated", "the request did not come through the gateway")
			return
		}
		tenant, okT := header(r, "X-Tenant-Id")
		principal, okP := header(r, "X-Principal-Id")
		typ := r.Header.Get("X-Principal-Type")
		if !okT || !okP || (typ != "user" && typ != "api_key") {
			problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed tenant or principal headers")
			return
		}
		corr, ok := header(r, "X-Correlation-Id")
		if !ok {
			corr = uuid.NewString()
		}
		w.Header().Set("X-Correlation-Id", corr)
		w.Header().Set("Cache-Control", "no-store") // an answer may hold a secret
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		p := core.Principal{Type: typ, ID: principal, CorrelationID: corr}
		if a.GatewayToken != "" { // only the gateway can say where a request came from
			p.ClientIP = outbox.AuditIP(r.Header.Get("X-Client-Ip"))
		}
		h(w, r, caller{tenant: tenant, principal: p})
	})
}

func header(r *http.Request, name string) (string, bool) {
	s := r.Header.Get(name)
	u, err := uuid.Parse(s)
	return u.String(), err == nil && len(s) == 36
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

var errNoBody = errors.New("this request takes no body")

// decode reads a JSON body strictly: unknown fields and trailing data are errors. A nil target means the
// request takes no body.
func decode(raw []byte, v any) error {
	if v == nil {
		if strings.TrimSpace(string(raw)) != "" {
			return errNoBody
		}
		return nil
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.Decode(&struct{}{}) != io.EOF {
		return errors.New("trailing data after the JSON body")
	}
	return nil
}

func body(w http.ResponseWriter, r *http.Request, v any) ([]byte, bool) {
	raw, err := io.ReadAll(r.Body)
	if err == nil {
		err = decode(raw, v)
	}
	var tooBig *http.MaxBytesError
	switch {
	case err == nil:
		return raw, true
	case errors.As(err, &tooBig):
		problem(w, http.StatusRequestEntityTooLarge, "body_too_large", "the request body is too large")
	case errors.Is(err, errNoBody):
		problem(w, http.StatusBadRequest, "invalid_json", "this request takes no body")
	default:
		problem(w, http.StatusBadRequest, "invalid_json", "the body must be one JSON object with the documented fields")
	}
	return nil, false
}

// fail maps errors onto problems; anything unexpected is logged and hidden.
func (a *API) fail(w http.ResponseWriter, r *http.Request, err error) {
	var e *core.Error
	switch {
	case errors.As(err, &e):
		problem(w, e.Status, e.Code, e.Message)
	case errors.Is(err, store.ErrKeyReused):
		problem(w, http.StatusUnprocessableEntity, "idempotency_key_reused", "this Idempotency-Key was used with a different request")
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		problem(w, http.StatusServiceUnavailable, "cancelled", "the request was cancelled; it is safe to retry")
	default:
		a.Log.Error("request failed", "method", r.Method, "path", r.Pattern, "error", store.LogError(err))
		problem(w, http.StatusInternalServerError, "internal", "the request failed; it is safe to retry")
	}
}

// validKey accepts printable ASCII keys of 8 to 255 characters (idempotency_records' own bounds).
func validKey(k string) bool {
	return len(k) >= 8 && len(k) <= 255 && !strings.ContainsFunc(k, func(r rune) bool { return r < 0x21 || r > 0x7e })
}

// mutate runs one change. keyed is for the two that hand out a secret: they need an Idempotency-Key and run
// at most once per key, caller and route. A repeat gets the first answer without the secret, which is shown
// once. The other changes do no harm when repeated: the state they need is gone after the first.
func (a *API) mutate(w http.ResponseWriter, r *http.Request, c caller, in any, keyed bool, status int,
	run func(ctx context.Context, tx store.Tx) (any, error)) {
	raw, ok := body(w, r, in)
	if !ok {
		return
	}
	key := ""
	if keyed {
		key = r.Header.Get("Idempotency-Key")
	}
	switch {
	case key == "" && keyed:
		problem(w, http.StatusBadRequest, "idempotency_key_required", "send an Idempotency-Key header with this request")
		return
	case key != "" && !validKey(key):
		problem(w, http.StatusBadRequest, "invalid_idempotency_key", "the Idempotency-Key must be 8 to 255 printable ASCII characters")
		return
	}
	h := sha256.New()
	h.Write([]byte(r.URL.Path + "\x00"))
	h.Write(raw)
	scope := c.principal.Type + ":" + c.principal.ID + " " + r.Pattern
	// A stored answer is replayed only to a caller who may still do this for the merchant it is about.
	mayReplay := func(tx store.Tx, stored []byte) error {
		var about struct {
			MerchantID string `json:"merchant_id"`
		}
		if err := json.Unmarshal(stored, &about); err != nil {
			return err
		}
		return core.Check(r.Context(), tx, c.principal, about.MerchantID, core.Access{What: "endpoint", Roles: core.WebhookRoles, Write: true})
	}
	res, replayed, err := a.Store.Idempotent(r.Context(), c.tenant, scope, key, h.Sum(nil), mayReplay,
		func(tx store.Tx) (store.Response, error) {
			v, err := run(r.Context(), tx)
			if err != nil {
				return store.Response{}, err
			}
			out := store.Response{Status: status}
			if out.Body, err = json.Marshal(v); err != nil {
				return out, err
			}
			if e, ok := v.(webhooks.Endpoint); ok && e.Secret != "" {
				e.Secret = ""
				out.Replay, err = json.Marshal(e)
			}
			return out, err
		})
	if err != nil {
		a.fail(w, r, err)
		return
	}
	if replayed {
		w.Header().Set("Idempotent-Replayed", "true")
	} else if a.Wake != nil {
		a.Wake()
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(res.Status)
	_, _ = w.Write(append(res.Body, '\n'))
}

// read runs a query in the caller's tenant.
func (a *API) read(w http.ResponseWriter, r *http.Request, c caller, run func(ctx context.Context, tx store.Tx) (any, error)) {
	var v any
	err := a.Store.InTenant(r.Context(), c.tenant, func(tx store.Tx) (err error) {
		v, err = run(r.Context(), tx)
		return err
	})
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

// merchant is the merchant in the path, or "" on a route without one.
func merchant(r *http.Request) (string, error) {
	if !strings.HasPrefix(r.URL.Path, "/v1/merchants/") {
		return "", nil
	}
	return core.ID(r.PathValue("merchant"), "merchant")
}

type page struct {
	cursor *string
	limit  int
}

// paging reads ?limit= and the cursor: after in lists that start with the oldest, before in the others.
func paging(r *http.Request, cursor string) (page, error) {
	var p page
	if s := r.URL.Query().Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 {
			return p, core.Invalid("limit must be a positive integer")
		}
		p.limit = n
	}
	var err error
	p.cursor, err = core.OptionalID(r.URL.Query().Get(cursor), cursor)
	return p, err
}

// pageOf wraps a list and, when the page is full, the cursor of the next one.
func pageOf[T any](key string, list []T, cursor string, p page, id func(T) string) map[string]any {
	out := map[string]any{key: list}
	if n := len(list); n > 0 && n == core.Page(p.limit) {
		out["next_"+cursor] = id(list[n-1])
	}
	return out
}
