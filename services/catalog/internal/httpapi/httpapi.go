// Package httpapi is the catalog service's HTTP adapter: the merchant admin API (WF-28) and the
// storefront reads (WF-21). The gateway authenticates callers and asserts identity in headers; a
// shared gateway token keeps the service from trusting a direct caller [OPEN: mTLS].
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
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/catalog"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/search"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

// Searcher is the search client the storefront uses; nil means search is not configured.
type Searcher interface {
	Search(ctx context.Context, tenant, merchant string, q search.Query) (search.Result, error)
}

// API serves the catalog endpoints.
type API struct {
	Service      *catalog.Service
	Store        *store.Store
	Search       Searcher
	GatewayToken string // empty: identity headers are trusted from any caller (development only)
	Ready        func(ctx context.Context) error
	Log          *slog.Logger
}

const maxBody = 512 << 10 // a product with 100 variants and 50 media items fits comfortably

// Handler returns the routes.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", a.readyz)

	mux.Handle("POST /v1/merchants/{merchant}/products", a.admin(a.createProduct))
	mux.Handle("GET /v1/merchants/{merchant}/products", a.admin(a.listProducts))
	mux.Handle("GET /v1/products/{id}", a.admin(a.getProduct))
	mux.Handle("PATCH /v1/products/{id}", a.admin(a.updateProduct))
	mux.Handle("POST /v1/products/{id}/variants", a.admin(a.addVariant))
	mux.Handle("PUT /v1/products/{id}/categories", a.admin(a.setCategories))
	mux.Handle("PUT /v1/products/{id}/media", a.admin(a.setMedia))
	mux.Handle("POST /v1/products/{id}/publish", a.admin(a.status("published")))
	mux.Handle("POST /v1/products/{id}/schedule", a.admin(a.status("scheduled")))
	mux.Handle("POST /v1/products/{id}/unpublish", a.admin(a.status("draft")))
	mux.Handle("POST /v1/products/{id}/archive", a.admin(a.status("archived")))
	mux.Handle("PATCH /v1/variants/{id}", a.admin(a.updateVariant))
	mux.Handle("POST /v1/variants/{id}/archive", a.admin(a.variantStatus(false)))
	mux.Handle("POST /v1/variants/{id}/activate", a.admin(a.variantStatus(true)))
	mux.Handle("POST /v1/merchants/{merchant}/categories", a.admin(a.createCategory))
	mux.Handle("GET /v1/merchants/{merchant}/categories", a.admin(a.listCategories))
	mux.Handle("PATCH /v1/categories/{id}", a.admin(a.updateCategory))
	mux.Handle("DELETE /v1/categories/{id}", a.admin(a.deleteCategory))

	mux.Handle("GET /v1/storefront/products/{handle}", a.storefront(a.publishedProduct))
	mux.Handle("GET /v1/storefront/variants", a.storefront(a.publishedVariants))
	mux.Handle("GET /v1/storefront/search", a.storefront(a.search))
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

// caller is who the gateway says is calling.
type caller struct {
	tenant    string
	principal catalog.Principal
	meta      catalog.Meta
}

type handler func(w http.ResponseWriter, r *http.Request, c caller)

func (a *API) gateway(w http.ResponseWriter, r *http.Request) (caller, bool) {
	if a.GatewayToken != "" &&
		subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Gateway-Token")), []byte(a.GatewayToken)) != 1 {
		problem(w, http.StatusUnauthorized, "unauthenticated", "the request did not come through the gateway", nil)
		return caller{}, false
	}
	tenant, err := uuid.Parse(r.Header.Get("X-Tenant-Id"))
	if err != nil {
		problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed tenant header", nil)
		return caller{}, false
	}
	corr := r.Header.Get("X-Correlation-Id")
	if u, err := uuid.Parse(corr); err != nil || len(corr) != 36 {
		corr = uuid.NewString()
	} else {
		corr = u.String()
	}
	w.Header().Set("X-Correlation-Id", corr)
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	c := caller{tenant: tenant.String(), meta: catalog.Meta{CorrelationID: corr}}
	if a.GatewayToken != "" { // only the gateway can say where a request came from
		c.meta.ClientIP = outbox.AuditIP(r.Header.Get("X-Client-Ip"))
	}
	return c, true
}

// admin reads the gateway-asserted principal. Every value must be well formed; nothing defaults.
func (a *API) admin(h handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, ok := a.gateway(w, r)
		if !ok {
			return
		}
		principal, err := uuid.Parse(r.Header.Get("X-Principal-Id"))
		typ := r.Header.Get("X-Principal-Type")
		if err != nil || (typ != "user" && typ != "api_key") {
			problem(w, http.StatusUnauthorized, "unauthenticated", "missing or malformed principal headers", nil)
			return
		}
		c.principal = catalog.Principal{Type: typ, ID: principal.String()}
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

// decode reads a JSON body strictly: unknown fields and trailing data are errors.
func decode(raw []byte, v any) error {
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
	if errors.As(err, &maxBytes) {
		problem(w, http.StatusRequestEntityTooLarge, "body_too_large", "the request body is too large", nil)
		return
	}
	problem(w, http.StatusBadRequest, "invalid_json", "the body must be one JSON object with the documented fields", nil)
}

// fail maps errors onto problems; anything unexpected is logged and hidden.
func (a *API) fail(w http.ResponseWriter, r *http.Request, err error) {
	err = catalog.Classify(err)
	var e *catalog.Error
	switch {
	case errors.As(err, &e):
		problem(w, e.Status, e.Code, e.Message, e.Extra)
	case errors.Is(err, search.ErrUnavailable):
		// WF-21: search fails closed and visibly; product pages are served from the database.
		a.Log.Warn("search unavailable", "error", err)
		w.Header().Set("Retry-After", "5")
		problem(w, http.StatusServiceUnavailable, "search_unavailable", "search is temporarily unavailable", nil)
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		problem(w, http.StatusServiceUnavailable, "cancelled", "the request was cancelled; it is safe to retry", nil)
	default:
		// Database errors can quote row values; log only their codes.
		var pg *pgconn.PgError
		if errors.As(err, &pg) {
			a.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "sqlstate", pg.Code,
				"constraint", pg.ConstraintName, "table", pg.TableName)
		} else {
			a.Log.Error("request failed", "method", r.Method, "path", r.URL.Path, "error", err)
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

// mutate runs one change. The body is decoded into body (when not nil); with an Idempotency-Key the
// change runs at most once per key, caller and route, and a retry replays the first response.
func (a *API) mutate(w http.ResponseWriter, r *http.Request, c caller, body any, keyRequired bool, status int,
	run func(ctx context.Context, tx store.Tx) (any, error)) {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		badBody(w, err)
		return
	}
	if body != nil {
		if err := decode(raw, body); err != nil {
			badBody(w, err)
			return
		}
	} else if strings.TrimSpace(string(raw)) != "" {
		problem(w, http.StatusBadRequest, "invalid_json", "this request takes no body", nil)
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
			err = &catalog.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "the caller no longer has access"}
		}
		return err
	}
	res, replayed, err := a.Store.Idempotent(r.Context(), c.tenant, scope, key, h.Sum(nil), mayReplay,
		func(tx store.Tx) (store.Response, error) {
			v, err := run(r.Context(), tx)
			if err != nil || v == nil {
				return store.Response{Status: status}, err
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
	if len(res.Body) == 0 {
		w.WriteHeader(res.Status)
		return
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

func (a *API) createProduct(w http.ResponseWriter, r *http.Request, c caller) {
	var in catalog.CreateProduct
	a.mutate(w, r, c, &in, true, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := a.Service.CreateProduct(ctx, tx, c.principal, c.meta, r.PathValue("merchant"), in)
		if err != nil {
			return nil, err
		}
		return catalog.View(p), nil
	})
}

func (a *API) listProducts(w http.ResponseWriter, r *http.Request, c caller) {
	q := r.URL.Query()
	limit := 0
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 {
			problem(w, http.StatusUnprocessableEntity, "invalid_request", "limit must be a positive integer", nil)
			return
		}
		limit = n
	}
	order := q.Get("order")
	if order != "" && order != "newest" {
		problem(w, http.StatusUnprocessableEntity, "invalid_request", "order is newest, or left out for the oldest first", nil)
		return
	}
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		list, err := a.Service.ListProducts(ctx, tx, c.principal, r.PathValue("merchant"), catalog.ListFilter{
			Status: q.Get("status"), Text: q.Get("q"), Newest: order == "newest", After: q.Get("after"), Limit: limit})
		if err != nil {
			return nil, err
		}
		out := map[string]any{"products": list}
		page := limit
		if page == 0 {
			page = 50
		}
		if n := len(list); n > 0 && n == min(page, 100) {
			out["next_after"] = list[n-1].ID
		}
		return out, nil
	})
}

func (a *API) getProduct(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := a.Service.GetProduct(ctx, tx, c.principal, r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		return catalog.View(p), nil
	})
}

func (a *API) updateProduct(w http.ResponseWriter, r *http.Request, c caller) {
	var in catalog.UpdateProduct
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := a.Service.UpdateProduct(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
		if err != nil {
			return nil, err
		}
		return catalog.View(p), nil
	})
}

func (a *API) addVariant(w http.ResponseWriter, r *http.Request, c caller) {
	var in catalog.AddVariant
	a.mutate(w, r, c, &in, false, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := a.Service.AddVariant(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
		if err != nil {
			return nil, err
		}
		return catalog.View(p), nil
	})
}

func (a *API) updateVariant(w http.ResponseWriter, r *http.Request, c caller) {
	var in catalog.UpdateVariant
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := a.Service.UpdateVariant(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
		if err != nil {
			return nil, err
		}
		return catalog.View(p), nil
	})
}

func (a *API) variantStatus(active bool) handler {
	return func(w http.ResponseWriter, r *http.Request, c caller) {
		var in catalog.VersionOnly
		a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
			p, err := a.Service.SetVariantStatus(ctx, tx, c.principal, c.meta, r.PathValue("id"), in.Version, active)
			if err != nil {
				return nil, err
			}
			return catalog.View(p), nil
		})
	}
}

func (a *API) status(to string) handler {
	return func(w http.ResponseWriter, r *http.Request, c caller) {
		var in catalog.Schedule // publish_at is refused below unless scheduling
		a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
			var at *time.Time
			if !in.PublishAt.IsZero() {
				if to != "scheduled" {
					return nil, &catalog.Error{Status: 422, Code: "invalid_request", Message: "publish_at is only for schedule"}
				}
				at = &in.PublishAt
			}
			p, err := a.Service.SetStatus(ctx, tx, c.principal, c.meta, r.PathValue("id"), to, in.Version, at)
			if err != nil {
				return nil, err
			}
			return catalog.View(p), nil
		})
	}
}

func (a *API) setCategories(w http.ResponseWriter, r *http.Request, c caller) {
	var in catalog.SetCategories
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := a.Service.SetCategories(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
		if err != nil {
			return nil, err
		}
		return catalog.View(p), nil
	})
}

func (a *API) setMedia(w http.ResponseWriter, r *http.Request, c caller) {
	var in catalog.SetMedia
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := a.Service.SetMedia(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
		if err != nil {
			return nil, err
		}
		return catalog.View(p), nil
	})
}

func (a *API) createCategory(w http.ResponseWriter, r *http.Request, c caller) {
	var in catalog.CreateCategory
	a.mutate(w, r, c, &in, true, http.StatusCreated, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.CreateCategory(ctx, tx, c.principal, c.meta, r.PathValue("merchant"), in)
	})
}

func (a *API) listCategories(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		list, err := a.Service.ListCategories(ctx, tx, c.principal, r.PathValue("merchant"))
		if err != nil {
			return nil, err
		}
		return map[string]any{"categories": list}, nil
	})
}

func (a *API) updateCategory(w http.ResponseWriter, r *http.Request, c caller) {
	var in catalog.UpdateCategory
	a.mutate(w, r, c, &in, false, http.StatusOK, func(ctx context.Context, tx store.Tx) (any, error) {
		return a.Service.UpdateCategory(ctx, tx, c.principal, c.meta, r.PathValue("id"), in)
	})
}

func (a *API) deleteCategory(w http.ResponseWriter, r *http.Request, c caller) {
	a.mutate(w, r, c, nil, false, http.StatusNoContent, func(ctx context.Context, tx store.Tx) (any, error) {
		return nil, a.Service.DeleteCategory(ctx, tx, c.principal, c.meta, r.PathValue("id"))
	})
}

func (a *API) publishedProduct(w http.ResponseWriter, r *http.Request, c caller) {
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		p, err := a.Service.PublishedProduct(ctx, tx, r.URL.Query().Get("merchant_id"), r.PathValue("handle"))
		if err != nil {
			return nil, err
		}
		return catalog.Storefront(p), nil
	})
}

func (a *API) publishedVariants(w http.ResponseWriter, r *http.Request, c caller) {
	q := r.URL.Query()
	a.read(w, r, c, func(ctx context.Context, tx store.Tx) (any, error) {
		vs, err := a.Service.PublishedVariants(ctx, tx, q.Get("merchant_id"), q["variant_id"])
		return map[string]any{"variants": vs}, err
	})
}

var sorts = map[string]bool{"": true, "relevance": true, "price_asc": true, "price_desc": true, "newest": true}

// parseSearch reads the storefront query string.
func parseSearch(v map[string][]string) (merchant string, q search.Query, err error) {
	get := func(k string) string {
		if s := v[k]; len(s) > 0 {
			return s[0]
		}
		return ""
	}
	bad := func(msg string) (string, search.Query, error) {
		return "", search.Query{}, &catalog.Error{Status: 422, Code: "invalid_request", Message: msg}
	}
	m, perr := uuid.Parse(get("merchant_id"))
	if perr != nil {
		return bad("merchant_id must be a UUID")
	}
	q = search.Query{Text: strings.TrimSpace(get("q")), Category: get("category"), Option: strings.TrimSpace(get("option")),
		Sort: get("sort"), Limit: 20}
	if utf8.RuneCountInString(q.Text) > 200 || !utf8.ValidString(q.Text) {
		return bad("q must be at most 200 characters")
	}
	if len(q.Category) > 600 || utf8.RuneCountInString(q.Option) > 100 {
		return bad("category or option is too long")
	}
	if !sorts[q.Sort] {
		return bad("sort must be relevance, price_asc, price_desc or newest")
	}
	if s := get("in_stock"); s != "" {
		b, err := strconv.ParseBool(s)
		if err != nil {
			return bad("in_stock must be true or false")
		}
		q.InStock = &b
	}
	if s := get("price_max_minor"); s != "" {
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil || n < 0 {
			return bad("price_max_minor must be a non-negative integer (minor units)")
		}
		q.PriceMaxMinor = &n
	}
	if s := get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > 50 {
			return bad("limit must be 1 to 50")
		}
		q.Limit = n
	}
	if s := get("offset"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 0 || n > 1000 {
			return bad("offset must be 0 to 1000")
		}
		q.Offset = n
	}
	return m.String(), q, nil
}

func (a *API) search(w http.ResponseWriter, r *http.Request, c caller) {
	merchant, q, err := parseSearch(r.URL.Query())
	if err != nil {
		a.fail(w, r, err)
		return
	}
	if a.Search == nil {
		a.fail(w, r, search.ErrUnavailable)
		return
	}
	// A merchant that is not active has no storefront, whatever the index still holds.
	var status string
	if err := a.Store.InTenant(r.Context(), c.tenant, func(tx store.Tx) (err error) {
		status, err = tx.MerchantStatus(r.Context(), merchant)
		return err
	}); err != nil {
		a.fail(w, r, err)
		return
	}
	if status != "active" {
		problem(w, http.StatusNotFound, "not_found", "no such shop", nil)
		return
	}
	res, err := a.Search.Search(r.Context(), c.tenant, merchant, q)
	if err != nil {
		a.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
