// Package httpapi is the inventory service's HTTP adapter. Three kinds of caller, told apart by route:
//
//	console     /v1/...              the gateway token and the identity the edge asserted (WF stock ops)
//	storefront  /v1/storefront/...   the gateway token and X-Tenant-Id: a shopper, nobody in particular
//	internal    /internal/v1/...     Bearer service token, X-Tenant-Id and X-Caller-Service; each route
//	                                 names the services that may call it (checkout, orders, fulfilment)
//
// Part 05 names gRPC for the internal calls; they are JSON over HTTP here, like pricing's, until the
// gRPC contracts land [OPEN: Part 05 §5.11]. Errors leave as RFC 9457 problems.
package httpapi

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/inventory"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

// API serves the inventory endpoints.
type API struct {
	Service      *inventory.Service
	Store        *store.Store
	GatewayToken string // empty: identity headers are trusted from any caller (development only)
	ServiceToken string // empty: internal routes are open (development only)
	Ready        func(ctx context.Context) error
	Log          *slog.Logger
}

const maxBody = 64 << 10 // a 100-line reservation fits comfortably

// Handler returns the routes.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", a.readyz)

	mux.Handle("POST /v1/merchants/{merchant}/locations", a.console(a.createLocation))
	mux.Handle("GET /v1/merchants/{merchant}/locations", a.console(a.listLocations))
	mux.Handle("PATCH /v1/locations/{id}", a.console(a.updateLocation))
	mux.Handle("POST /v1/merchants/{merchant}/stock-items", a.console(a.createStockItem))
	mux.Handle("GET /v1/merchants/{merchant}/stock-items", a.console(a.listStockItems))
	mux.Handle("GET /v1/stock-items/{id}", a.console(a.getStockItem))
	mux.Handle("PATCH /v1/stock-items/{id}", a.console(a.updateStockItem))
	mux.Handle("POST /v1/stock-items/{id}/movements", a.console(a.recordMovement))
	mux.Handle("GET /v1/stock-items/{id}/movements", a.console(a.listMovements))
	mux.Handle("POST /v1/merchants/{merchant}/transfers", a.console(a.transfer))
	mux.Handle("GET /v1/reservations/{id}", a.console(a.consoleReservation))

	mux.Handle("GET /v1/storefront/availability", a.storefront(a.availability))

	mux.Handle("POST /internal/v1/reservations", a.internal(a.reserve, "checkout", "orders"))
	mux.Handle("GET /internal/v1/reservations", a.internal(a.reservationByOwner, "checkout", "orders", "fulfilment", "support"))
	mux.Handle("GET /internal/v1/reservations/{id}", a.internal(a.getReservation, "checkout", "orders", "fulfilment", "support"))
	mux.Handle("GET /internal/v1/locations/{id}", a.internal(a.getLocation, "fulfilment"))
	mux.Handle("POST /internal/v1/reservations/{id}/confirm", a.internal(a.confirm, "checkout", "orders"))
	mux.Handle("POST /internal/v1/reservations/{id}/release", a.internal(a.release, "checkout", "orders"))
	mux.Handle("POST /internal/v1/reservations/{id}/cancel", a.internal(a.cancel, "orders"))
	mux.Handle("POST /internal/v1/reservations/{id}/ship", a.internal(a.ship, "fulfilment"))
	mux.Handle("POST /internal/v1/stock-items/{id}/restock", a.internal(a.restock, "orders"))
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

// caller is who is calling: a console principal, a shopper (neither set) or another service.
type caller struct {
	tenant    string
	principal inventory.Principal
	service   inventory.Caller
	meta      inventory.Meta
}

type handler func(w http.ResponseWriter, r *http.Request, c caller)

// common reads the tenant and the correlation id and caps the body.
func common(w http.ResponseWriter, r *http.Request) (caller, bool) {
	tenant, err := uuid.Parse(r.Header.Get("X-Tenant-Id"))
	if err != nil || len(r.Header.Get("X-Tenant-Id")) != 36 {
		problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed X-Tenant-Id", nil)
		return caller{}, false
	}
	corr := strings.ToLower(r.Header.Get("X-Correlation-Id"))
	if u, err := uuid.Parse(corr); err != nil || len(corr) != 36 {
		corr = uuid.NewString()
	} else {
		corr = u.String()
	}
	w.Header().Set("X-Correlation-Id", corr)
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	return caller{tenant: tenant.String(), meta: inventory.Meta{CorrelationID: corr}}, true
}

func (a *API) gateway(w http.ResponseWriter, r *http.Request) (caller, bool) {
	if a.GatewayToken != "" && !tokenMatches(r.Header.Get("X-Gateway-Token"), a.GatewayToken) {
		problem(w, http.StatusUnauthorized, "unauthenticated", "the request did not come through the gateway", nil)
		return caller{}, false
	}
	c, ok := common(w, r)
	if a.GatewayToken != "" { // only the gateway can say where a request came from
		c.meta.ClientIP = outbox.AuditIP(r.Header.Get("X-Client-Ip"))
	}
	return c, ok
}

// console reads the gateway-asserted principal. Every value must be well formed; nothing defaults.
func (a *API) console(h handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, ok := a.gateway(w, r)
		if !ok {
			return
		}
		id := r.Header.Get("X-Principal-Id")
		principal, err := uuid.Parse(id)
		typ := r.Header.Get("X-Principal-Type")
		if err != nil || len(id) != 36 || (typ != "user" && typ != "api_key") {
			problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed principal headers", nil)
			return
		}
		c.principal = inventory.Principal{Type: typ, ID: principal.String()}
		h(w, r, c)
	})
}

// storefront serves anonymous shoppers: the gateway resolved the shop's tenant; there is no principal.
func (a *API) storefront(h handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, ok := a.gateway(w, r); ok {
			h(w, r, c)
		}
	})
}

// internal serves other services. The service token proves the caller is one of ours; X-Caller-Service
// says which, and only the services a route names may call it [OPEN: per-service credentials, so one
// service cannot claim to be another].
func (a *API) internal(h handler, allowed ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if a.ServiceToken != "" && (!ok || !tokenMatches(bearer, a.ServiceToken)) {
			problem(w, http.StatusUnauthorized, "unauthenticated", "send Authorization: Bearer <service token>", nil)
			return
		}
		c, ok := common(w, r)
		if !ok {
			return
		}
		svc := r.Header.Get("X-Caller-Service")
		if !inventory.ValidService(svc) {
			problem(w, http.StatusUnauthorized, "unauthenticated", "send X-Caller-Service", nil)
			return
		}
		if !slices.Contains(allowed, svc) {
			problem(w, http.StatusForbidden, "forbidden", "this call is for "+strings.Join(allowed, ", "), nil)
			return
		}
		c.service = inventory.Caller{Service: svc}
		h(w, r, c)
	})
}

// problem writes an RFC 9457 problem document.
func problem(w http.ResponseWriter, status int, code, detail string, extra map[string]any) {
	body := map[string]any{"type": "https://commerceos.dev/problems/" + code, "title": http.StatusText(status),
		"status": status, "code": code, "detail": detail}
	maps.Copy(body, extra)
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// decode reads a JSON body strictly: unknown fields and trailing data are errors. A nil target means
// the request takes no body.
func decode(r *http.Request, v any) error {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if v == nil {
		if strings.TrimSpace(string(raw)) != "" {
			return errNoBody
		}
		return nil
	}
	return decodeRaw(raw, v)
}

var errNoBody = errors.New("this request takes no body")

func decodeRaw(raw []byte, v any) error {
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

func badBody(w http.ResponseWriter, err error) {
	var maxBytes *http.MaxBytesError
	switch {
	case errors.As(err, &maxBytes):
		problem(w, http.StatusRequestEntityTooLarge, "body_too_large", "the request body is too large", nil)
	case errors.Is(err, errNoBody):
		problem(w, http.StatusBadRequest, "invalid_json", "this request takes no body", nil)
	default:
		problem(w, http.StatusBadRequest, "invalid_json", "the body must be one JSON object with the documented fields", nil)
	}
}

// fail maps errors onto problems; anything unexpected is logged and hidden.
func (a *API) fail(w http.ResponseWriter, r *http.Request, err error) {
	err = inventory.Classify(err)
	var e *inventory.Error
	switch {
	case errors.As(err, &e):
		problem(w, e.Status, e.Code, e.Message, e.Extra)
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		problem(w, http.StatusServiceUnavailable, "cancelled", "the request was cancelled; it is safe to retry", nil)
	default:
		// Database errors can quote row values; log only their codes.
		var pg *pgconn.PgError
		if errors.As(err, &pg) {
			a.Log.Error("request failed", "method", r.Method, "path", r.Pattern, "sqlstate", pg.Code,
				"constraint", pg.ConstraintName, "table", pg.TableName)
		} else {
			a.Log.Error("request failed", "method", r.Method, "path", r.Pattern, "error", err)
		}
		problem(w, http.StatusInternalServerError, "internal", "the request failed; it is safe to retry", nil)
	}
}

// validKey accepts printable ASCII keys of 8 to 255 characters (idempotency_records' own bounds).
func validKey(k string) bool {
	if len(k) < 8 || len(k) > 255 {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < 0x21 || k[i] > 0x7e {
			return false
		}
	}
	return true
}

// mutate runs one console change. With an Idempotency-Key the change runs at most once per key, caller
// and route, and a retry replays the first response.
func (a *API) mutate(w http.ResponseWriter, r *http.Request, c caller, body any, keyRequired bool, status int,
	run func(ctx context.Context, tx store.Tx) (any, error)) {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		badBody(w, err)
		return
	}
	if body != nil {
		if err := decodeRaw(raw, body); err != nil {
			badBody(w, err)
			return
		}
	} else if strings.TrimSpace(string(raw)) != "" {
		badBody(w, errNoBody)
		return
	}
	key := r.Header.Get("Idempotency-Key")
	switch {
	case key == "" && keyRequired:
		problem(w, http.StatusBadRequest, "idempotency_key_required", "send an Idempotency-Key header with this request", nil)
		return
	case key != "" && !validKey(key):
		problem(w, http.StatusBadRequest, "invalid_idempotency_key", "the Idempotency-Key must be 8 to 255 printable ASCII characters", nil)
		return
	}
	h := sha256.New()
	h.Write([]byte(r.URL.Path))
	h.Write([]byte{0})
	h.Write(raw)
	scope := c.principal.Type + ":" + c.principal.ID + " " + r.Pattern
	// A stored answer is replayed only to a caller who still holds a role in the tenant.
	mayReplay := func(tx store.Tx) error {
		ok, err := tx.HasAnyRole(r.Context(), c.principal.Type, c.principal.ID)
		if err == nil && !ok {
			err = &inventory.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "the caller no longer has access"}
		}
		return err
	}
	res, replayed, err := a.Store.Idempotent(r.Context(), c.tenant, scope, key, h.Sum(nil), mayReplay,
		func(tx store.Tx) (store.Response, error) {
			v, err := run(r.Context(), tx)
			if err != nil {
				return store.Response{}, err
			}
			b, err := json.Marshal(v)
			return store.Response{Status: status, Body: b}, err
		})
	if err != nil {
		a.fail(w, r, err)
		return
	}
	if replayed {
		w.Header().Set("Idempotent-Replayed", "true")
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

// call runs one internal operation. Internal operations are idempotent by what they name (an owner, an
// order, a shipment or return reference), so they take no Idempotency-Key; a retry that changed
// nothing answers 200 with Idempotent-Replayed, a first success answers created (or 200).
func (a *API) call(w http.ResponseWriter, r *http.Request, c caller, body any, created int,
	run func(ctx context.Context, tx store.Tx) (any, bool, error)) {
	if err := decode(r, body); err != nil {
		badBody(w, err)
		return
	}
	var v any
	var replayed bool
	err := a.Store.InTenant(r.Context(), c.tenant, func(tx store.Tx) (err error) {
		v, replayed, err = run(r.Context(), tx)
		return err
	})
	if err != nil {
		a.fail(w, r, err)
		return
	}
	status := created
	if replayed {
		w.Header().Set("Idempotent-Replayed", "true")
		status = http.StatusOK
	}
	writeJSON(w, status, v)
}

// limitParam reads ?limit=; 0 means the default page.
func limitParam(w http.ResponseWriter, r *http.Request) (int, bool) {
	s := r.URL.Query().Get("limit")
	if s == "" {
		return 0, true
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 {
		problem(w, http.StatusUnprocessableEntity, "invalid_request", "limit must be a positive integer", nil)
		return 0, false
	}
	return n, true
}

// pageOf wraps a list and, when the page is full, the cursor of the next one.
func pageOf[T any](key string, list []T, limit int, id func(T) string) map[string]any {
	out := map[string]any{key: list}
	size := limit
	if size == 0 {
		size = 50
	}
	if n := len(list); n > 0 && n == min(size, 100) {
		out["next_after"] = id(list[n-1])
	}
	return out
}

func (a *API) createLocation(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.CreateLocation
	a.mutate(w, r, c, &in, true, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.CreateLocation(ctx, tx, c.principal, c.meta, r.PathValue("merchant"), in)
	})
}

func (a *API) listLocations(w http.ResponseWriter, r *http.Request, c caller) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		list, err := a.Service.ListLocations(ctx, tx, c.principal, r.PathValue("merchant"), r.URL.Query().Get("after"), limit)
		if err != nil {
			return nil, err
		}
		return pageOf("locations", list, limit, func(l inventory.Location) string { return l.ID }), nil
	})
}

func (a *API) updateLocation(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.UpdateLocation
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.UpdateLocation(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
	})
}

func (a *API) createStockItem(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.CreateStockItem
	a.mutate(w, r, c, &in, false, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.CreateStockItem(ctx, tx, c.principal, c.meta, r.PathValue("merchant"), in)
	})
}

func (a *API) listStockItems(w http.ResponseWriter, r *http.Request, c caller) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		list, err := a.Service.ListStockItems(ctx, tx, c.principal, r.PathValue("merchant"), inventory.ItemFilter{
			VariantID: q.Get("variant_id"), ProductID: q.Get("product_id"), LocationID: q.Get("location_id"),
			SKU: q.Get("sku"), Level: q.Get("level"), After: q.Get("after"), Limit: limit})
		if err != nil {
			return nil, err
		}
		return pageOf("stock_items", list, limit, func(s inventory.NamedItem) string { return s.ID }), nil
	})
}

func (a *API) getStockItem(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.GetStockItem(ctx, tx, c.principal, r.PathValue("id"))
	})
}

func (a *API) updateStockItem(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.UpdateStockItem
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.UpdateStockItem(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
	})
}

func (a *API) recordMovement(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.RecordMovement
	a.mutate(w, r, c, &in, true, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.RecordMovement(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
	})
}

func (a *API) listMovements(w http.ResponseWriter, r *http.Request, c caller) {
	limit, ok := limitParam(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	if o := q.Get("order"); o != "" && o != "newest" {
		problem(w, http.StatusUnprocessableEntity, "invalid_request", "order is newest, or left out for the oldest first", nil)
		return
	}
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		list, err := a.Service.ListMovements(ctx, tx, c.principal, r.PathValue("id"), q.Get("after"), q.Get("order") == "newest", limit)
		if err != nil {
			return nil, err
		}
		return pageOf("movements", list, limit, func(m inventory.Movement) string { return m.ID }), nil
	})
}

func (a *API) transfer(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.Transfer
	a.mutate(w, r, c, &in, true, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.Transfer(ctx, tx, c.principal, c.meta, r.PathValue("merchant"), in)
	})
}

func (a *API) consoleReservation(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.ConsoleReservation(ctx, tx, c.principal, r.PathValue("id"))
	})
}

func (a *API) availability(w http.ResponseWriter, r *http.Request, c caller) {
	ids := r.URL.Query()["variant_id"]
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		list, err := a.Service.Availability(ctx, tx, r.URL.Query().Get("merchant_id"), ids)
		if err != nil {
			return nil, err
		}
		return map[string]any{"variants": list}, nil
	})
}

func (a *API) reserve(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.Reserve
	a.call(w, r, c, &in, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, bool, error) {
		return a.Service.Reserve(ctx, tx, c.service, c.meta, in)
	})
}

func (a *API) reservationByOwner(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.ReservationByOwner(ctx, tx, r.URL.Query().Get("owner"))
	})
}

func (a *API) getReservation(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.GetReservation(ctx, tx, r.PathValue("id"))
	})
}

func (a *API) getLocation(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.GetLocation(ctx, tx, r.PathValue("id"))
	})
}

func (a *API) confirm(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.OrderRef
	a.call(w, r, c, &in, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, bool, error) {
		return a.Service.Confirm(ctx, tx, c.service, c.meta, r.PathValue("id"), in)
	})
}

func (a *API) release(w http.ResponseWriter, r *http.Request, c caller) {
	a.call(w, r, c, nil, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, bool, error) {
		return a.Service.Release(ctx, tx, c.service, c.meta, r.PathValue("id"))
	})
}

func (a *API) cancel(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.OrderRef
	a.call(w, r, c, &in, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, bool, error) {
		return a.Service.Cancel(ctx, tx, c.service, c.meta, r.PathValue("id"), in)
	})
}

func (a *API) ship(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.Ship
	a.call(w, r, c, &in, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, bool, error) {
		return a.Service.Ship(ctx, tx, c.service, c.meta, r.PathValue("id"), in)
	})
}

func (a *API) restock(w http.ResponseWriter, r *http.Request, c caller) {
	var in inventory.Restock
	a.call(w, r, c, &in, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, bool, error) {
		return a.Service.Restock(ctx, tx, c.service, c.meta, r.PathValue("id"), in)
	})
}
