// Package search is the catalog's OpenSearch adapter (Part 08 §8.24.11, CAT-1): the product index and
// its per-tenant aliases, the per-source versioned update (stored script product_apply), and the
// storefront query. The index definition and the script are the ones in db/nosql/opensearch, embedded
// as copies; defs_test.go fails if the copies drift.
//
// Tenant isolation: every read goes through the tenant's filtered, routed alias. A filtered alias
// restricts searches only, not GET by id, so this package never reads a document by id.
package search

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

//go:embed defs/products.json defs/product_apply.painless
var defs embed.FS

const (
	// Alias is the write alias of the current product index; a reindex moves it (WF-28 A7).
	Alias = "products"
	// FirstIndex is the index created when no product index exists yet.
	FirstIndex = "products-v1"
	// ScriptID is the stored script that applies one source's event.
	ScriptID = "product_apply"
)

// TenantAlias is the filtered, routed alias every read of one tenant goes through.
func TenantAlias(tenant string) string { return "products-t-" + tenant }

// Definition returns the product index's settings and mappings.
func Definition() (map[string]any, error) {
	b, err := defs.ReadFile("defs/products.json")
	if err != nil {
		return nil, err
	}
	var d map[string]any
	if err := json.Unmarshal(b, &d); err != nil {
		return nil, err
	}
	delete(d, "_comment")
	return d, nil
}

// Script returns the source of the product_apply script.
func Script() string {
	b, _ := defs.ReadFile("defs/product_apply.painless")
	return string(b)
}

// Client talks to one OpenSearch cluster over its REST API.
type Client struct {
	URL  string
	HTTP *http.Client
}

// New returns a client with a bounded timeout.
func New(baseURL string) *Client {
	return &Client{URL: baseURL, HTTP: &http.Client{Timeout: 10 * time.Second}}
}

// HTTPError is a response OpenSearch refused.
type HTTPError struct {
	Status int
	Type   string
	Reason string
}

func (e *HTTPError) Error() string {
	return fmt.Sprintf("opensearch: %d %s: %s", e.Status, e.Type, e.Reason)
}

// Permanent reports a refusal that repeating the request cannot change: the document or query is
// wrong (a field the strict mapping does not declare, say), not the cluster's state. Anything else
// (credentials, a blocked or missing index during maintenance, throttling) is retried, because skipping
// an event loses it.
func (e *HTTPError) Permanent() bool {
	return e.Status == http.StatusBadRequest || e.Status == http.StatusRequestEntityTooLarge ||
		e.Status == http.StatusUnprocessableEntity
}

// ErrUnavailable wraps a failure to reach the cluster or a 5xx answer.
var ErrUnavailable = errors.New("opensearch unavailable")

func (c *Client) do(ctx context.Context, method, path string, query url.Values, body, out any) error {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(b)
	}
	u := c.URL + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, method, u, r)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	if res.StatusCode >= 500 {
		return fmt.Errorf("%w: %d", ErrUnavailable, res.StatusCode)
	}
	if res.StatusCode >= 300 {
		var e struct {
			Error struct {
				Type   string `json:"type"`
				Reason string `json:"reason"`
			} `json:"error"`
		}
		_ = json.Unmarshal(data, &e)
		return &HTTPError{Status: res.StatusCode, Type: e.Error.Type, Reason: e.Error.Reason}
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

func isType(err error, typ string) bool {
	var h *HTTPError
	return errors.As(err, &h) && h.Type == typ
}

// EnsureSetup installs the script and, when no product index exists, creates the first one behind the
// write alias. It is safe to run from several indexer instances at once.
func (c *Client) EnsureSetup(ctx context.Context) error {
	if err := c.do(ctx, http.MethodPut, "/_scripts/"+ScriptID, nil,
		map[string]any{"script": map[string]any{"lang": "painless", "source": Script()}}, nil); err != nil {
		return fmt.Errorf("installing %s: %w", ScriptID, err)
	}
	err := c.do(ctx, http.MethodGet, "/_alias/"+Alias, nil, nil, nil)
	var h *HTTPError
	if err == nil || !errors.As(err, &h) || h.Status != http.StatusNotFound {
		return err
	}
	def, err := Definition()
	if err != nil {
		return err
	}
	if err := c.do(ctx, http.MethodPut, "/"+FirstIndex, nil, def, nil); err != nil && !isType(err, "resource_already_exists_exception") {
		return fmt.Errorf("creating %s: %w", FirstIndex, err)
	}
	return c.do(ctx, http.MethodPost, "/_aliases", nil, map[string]any{"actions": []any{
		map[string]any{"add": map[string]any{"index": FirstIndex, "alias": Alias, "is_write_index": true}},
	}}, nil)
}

// EnsureTenantAlias adds the tenant's filtered, routed read alias to the indices behind the product
// alias (idempotent). An alias cannot name another alias, so the indices are resolved first.
func (c *Client) EnsureTenantAlias(ctx context.Context, tenant string) error {
	var indices map[string]any
	if err := c.do(ctx, http.MethodGet, "/_alias/"+Alias, nil, nil, &indices); err != nil {
		return err
	}
	if len(indices) == 0 {
		return fmt.Errorf("%w: no index behind %s", ErrUnavailable, Alias)
	}
	names := make([]string, 0, len(indices))
	for name := range indices {
		names = append(names, url.PathEscape(name))
	}
	return c.do(ctx, http.MethodPut, "/"+strings.Join(names, ",")+"/_alias/"+TenantAlias(tenant), nil, map[string]any{
		"filter":  map[string]any{"term": map[string]any{"tenant_id": tenant}},
		"routing": tenant,
	}, nil)
}

// Apply applies one source's event to a product document: an event at or below the version already
// applied for that source changes nothing. It returns "created", "updated" or "noop".
func (c *Client) Apply(ctx context.Context, tenant, productID, source string, version int64, fields map[string]any, at time.Time) (string, error) {
	q := url.Values{"routing": {tenant}, "retry_on_conflict": {"100"}}
	var res struct {
		Result string `json:"result"`
	}
	err := c.do(ctx, http.MethodPost, "/"+Alias+"/_update/"+url.PathEscape(tenant+":"+productID), q, map[string]any{
		"scripted_upsert": true,
		"script": map[string]any{"id": ScriptID, "params": map[string]any{
			"source": source, "version": version, "fields": fields, "at": at.UTC().Format(time.RFC3339Nano), "guard": true,
		}},
		"upsert": map[string]any{"tenant_id": tenant, "product_id": productID},
	}, &res)
	return res.Result, err
}

// Query is a storefront search (WF-21).
type Query struct {
	Text          string
	Category      string // a category path; matches it and everything below
	Option        string // an option value; matches products with an in-stock variant having it
	InStock       *bool
	PriceMaxMinor *int64
	Sort          string // relevance (default), price_asc, price_desc, newest
	Limit, Offset int
}

// Hit is one product in the results.
type Hit struct {
	ProductID     string   `json:"product_id"`
	Handle        string   `json:"handle"`
	Title         string   `json:"title"`
	Currency      string   `json:"currency,omitempty"`
	PriceMinMinor *int64   `json:"price_min_minor"`
	PriceMaxMinor *int64   `json:"price_max_minor"`
	InStock       bool     `json:"in_stock"`
	Categories    []string `json:"categories"`
}

// Bucket is one facet value.
type Bucket struct {
	Key   string `json:"key"`
	Count int64  `json:"count"`
}

// Result is a page of hits with facets.
type Result struct {
	Total    int64               `json:"total"`
	Products []Hit               `json:"products"`
	Facets   map[string][]Bucket `json:"facets"`
}

// PriceRanges are the price facet's buckets, in minor units.
var PriceRanges = []map[string]any{{"to": 2000}, {"from": 2000, "to": 5000}, {"from": 5000}}

// Search runs the storefront query through the tenant's alias: published products of one merchant
// only. A tenant with nothing indexed yet has no alias, which is an empty result, not an error.
func (c *Client) Search(ctx context.Context, tenant, merchant string, q Query) (Result, error) {
	filters := []any{
		map[string]any{"term": map[string]any{"status": "published"}},
		map[string]any{"term": map[string]any{"merchant_id": merchant}},
	}
	if q.InStock != nil {
		filters = append(filters, map[string]any{"term": map[string]any{"in_stock": *q.InStock}})
	}
	if q.PriceMaxMinor != nil {
		filters = append(filters, map[string]any{"range": map[string]any{"price_min_minor": map[string]any{"lte": *q.PriceMaxMinor}}})
	}
	if q.Category != "" {
		// Documents list every ancestor of their categories, so an exact term matches the subtree.
		filters = append(filters, map[string]any{"term": map[string]any{"categories": q.Category}})
	}
	if q.Option != "" {
		// One variant must have the option value, and be in stock when the shopper asks for stock: a
		// product with a red variant and a different in-stock variant does not match "red, in stock".
		variant := []any{map[string]any{"term": map[string]any{"variants.option_values": q.Option}}}
		if q.InStock != nil && *q.InStock {
			variant = append(variant, map[string]any{"term": map[string]any{"variants.in_stock": true}})
		}
		filters = append(filters, map[string]any{"nested": map[string]any{"path": "variants",
			"query": map[string]any{"bool": map[string]any{"filter": variant}}}})
	}
	must := []any{}
	if q.Text != "" {
		must = append(must, map[string]any{"multi_match": map[string]any{"query": q.Text, "fields": []string{"title^3", "description", "brand^2"}}})
	}
	sort := []any{"_score", map[string]any{"product_id": "asc"}}
	switch q.Sort {
	case "price_asc":
		sort = []any{map[string]any{"price_min_minor": map[string]any{"order": "asc", "missing": "_last"}}, map[string]any{"product_id": "asc"}}
	case "price_desc":
		sort = []any{map[string]any{"price_max_minor": map[string]any{"order": "desc", "missing": "_last"}}, map[string]any{"product_id": "asc"}}
	case "newest":
		sort = []any{map[string]any{"updated_at": "desc"}, map[string]any{"product_id": "asc"}}
	}
	body := map[string]any{
		"size": q.Limit, "from": q.Offset, "track_total_hits": 10_000, "sort": sort,
		"_source": []string{"product_id", "handle", "title", "currency", "price_min_minor", "price_max_minor", "in_stock", "categories"},
		"query":   map[string]any{"bool": map[string]any{"must": must, "filter": filters}},
		"aggs": map[string]any{
			"brands":     map[string]any{"terms": map[string]any{"field": "brand", "size": 20}},
			"categories": map[string]any{"terms": map[string]any{"field": "categories", "size": 50}},
			"price":      map[string]any{"range": map[string]any{"field": "price_min_minor", "ranges": PriceRanges}},
		},
	}
	var res struct {
		Hits struct {
			Total struct {
				Value int64 `json:"value"`
			} `json:"total"`
			Hits []struct {
				Source Hit `json:"_source"`
			} `json:"hits"`
		} `json:"hits"`
		Aggregations map[string]struct {
			Buckets []struct {
				Key      any   `json:"key"`
				DocCount int64 `json:"doc_count"`
			} `json:"buckets"`
		} `json:"aggregations"`
	}
	err := c.do(ctx, http.MethodPost, "/"+TenantAlias(tenant)+"/_search", nil, body, &res)
	out := Result{Products: []Hit{}, Facets: map[string][]Bucket{"brands": {}, "categories": {}, "price": {}}}
	if isType(err, "index_not_found_exception") {
		return out, nil
	}
	if err != nil {
		return Result{}, err
	}
	out.Total = res.Hits.Total.Value
	for _, h := range res.Hits.Hits {
		if h.Source.Categories == nil {
			h.Source.Categories = []string{}
		}
		out.Products = append(out.Products, h.Source)
	}
	for name, agg := range res.Aggregations {
		buckets := []Bucket{}
		for _, b := range agg.Buckets {
			key := fmt.Sprint(b.Key)
			if f, ok := b.Key.(float64); ok {
				key = strconv.FormatFloat(f, 'f', -1, 64)
			}
			buckets = append(buckets, Bucket{Key: key, Count: b.DocCount})
		}
		out.Facets[name] = buckets
	}
	return out, nil
}
