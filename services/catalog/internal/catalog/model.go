// Package catalog holds the catalog service's use cases (Part 05 §5.14.2, WF-28, WF-21): products with
// their options, variants, media and categories; publishing, scheduling and archiving; the category
// tree; and the storefront's published-product read. Every change bumps the product's version and
// writes one or more catalog.products.v1 events carrying the whole product, in the same transaction.
package catalog

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

// Limits. A product document is one OpenSearch document with its variants nested (Part 08 §8.24.11:
// nested_objects limit 500), so variants per product stay well below it.
const (
	MaxVariants      = 100
	MaxMedia         = 50
	MaxCategories    = 20
	MaxOptions       = 3
	maxJSONBytes     = 16 << 10
	maxDescription   = 20_000
	maxReemit        = 1_000 // products re-announced by one category change [OPEN: asynchronous beyond this]
	maxListPage      = 100
	defaultListPage  = 50
	maxCategoryCount = 5_000
)

var (
	handleRE   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,119}$`)
	taxClassRE = regexp.MustCompile(`^[a-z_]{2,40}$`)
	pathRE     = regexp.MustCompile(`^[a-z0-9_-]{1,64}(\.[a-z0-9_-]{1,64}){0,7}$`)
	objectRE   = regexp.MustCompile(`^[A-Za-z0-9!_.*'()/-]{1,512}$`)
	mediaTypes = []string{"image/jpeg", "image/png", "image/webp", "image/avif", "video/mp4"}
)

// Principal is who is acting, as the gateway asserted it.
type Principal struct {
	Type string // "user" or "api_key"
	ID   string
}

// Meta is request metadata copied into events and audit entries.
type Meta struct {
	CorrelationID string
	ClientIP      string // for the audit log; empty when not known
}

// Error is a refusal the caller can act on; the HTTP adapter turns it into a problem document.
type Error struct {
	Status  int
	Code    string
	Message string
	Extra   map[string]any
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func invalid(format string, a ...any) *Error {
	return &Error{Status: 422, Code: "invalid_request", Message: fmt.Sprintf(format, a...)}
}

func notFound(what string) *Error {
	return &Error{Status: 404, Code: "not_found", Message: "no such " + what}
}

func forbidden(why string) *Error { return &Error{Status: 403, Code: "forbidden", Message: why} }

func conflict(code, format string, a ...any) *Error {
	return &Error{Status: 409, Code: code, Message: fmt.Sprintf(format, a...)}
}

// VariantInput is one variant in a create or add request.
type VariantInput struct {
	SKU          string   `json:"sku"`
	OptionValues []string `json:"option_values"`
	TaxClass     string   `json:"tax_class,omitempty"`
	WeightGrams  *int32   `json:"weight_grams,omitempty"`
	Barcode      string   `json:"barcode,omitempty"`
}

// MediaInput is one media item. VariantSKU attaches it to one of the product's variants.
type MediaInput struct {
	ObjectKey   string `json:"object_key"`
	ContentType string `json:"content_type"`
	AltText     string `json:"alt_text,omitempty"`
	VariantSKU  string `json:"variant_sku,omitempty"`
}

// CreateProduct is the body of POST /v1/merchants/{merchant}/products. The product starts as a draft.
type CreateProduct struct {
	Handle      string          `json:"handle"`
	Title       string          `json:"title"`
	Description string          `json:"description,omitempty"`
	Attributes  json.RawMessage `json:"attributes,omitempty"`
	SEO         json.RawMessage `json:"seo,omitempty"`
	Options     []string        `json:"options,omitempty"`
	Variants    []VariantInput  `json:"variants,omitempty"`
	CategoryIDs []string        `json:"category_ids,omitempty"`
	Media       []MediaInput    `json:"media,omitempty"`
}

// UpdateProduct is the body of PATCH /v1/products/{id}: absent fields are unchanged.
type UpdateProduct struct {
	Version     int64           `json:"version"`
	Handle      *string         `json:"handle,omitempty"`
	Title       *string         `json:"title,omitempty"`
	Description *string         `json:"description,omitempty"`
	Attributes  json.RawMessage `json:"attributes,omitempty"`
	SEO         json.RawMessage `json:"seo,omitempty"`
}

// AddVariant is the body of POST /v1/products/{id}/variants.
type AddVariant struct {
	Version int64 `json:"version"`
	VariantInput
}

// UpdateVariant is the body of PATCH /v1/variants/{id}; Version is the product's.
type UpdateVariant struct {
	Version      int64    `json:"version"`
	SKU          *string  `json:"sku,omitempty"`
	OptionValues []string `json:"option_values,omitempty"`
	TaxClass     *string  `json:"tax_class,omitempty"`
	WeightGrams  *int32   `json:"weight_grams,omitempty"`
	Barcode      *string  `json:"barcode,omitempty"`
}

// VersionOnly is the body of the state changes that carry nothing else.
type VersionOnly struct {
	Version int64 `json:"version"`
}

// Schedule is the body of POST /v1/products/{id}/schedule.
type Schedule struct {
	Version   int64     `json:"version"`
	PublishAt time.Time `json:"publish_at"`
}

// SetCategories is the body of PUT /v1/products/{id}/categories.
type SetCategories struct {
	Version     int64    `json:"version"`
	CategoryIDs []string `json:"category_ids"`
}

// SetMedia is the body of PUT /v1/products/{id}/media: the list replaces the product's media, in order.
type SetMedia struct {
	Version int64        `json:"version"`
	Media   []MediaInput `json:"media"`
}

// CreateCategory is the body of POST /v1/merchants/{merchant}/categories.
type CreateCategory struct {
	Path string `json:"path"`
	Name string `json:"name"`
}

// UpdateCategory is the body of PATCH /v1/categories/{id}; Path moves the category and its subtree.
type UpdateCategory struct {
	Name *string `json:"name,omitempty"`
	Path *string `json:"path,omitempty"`
}

// text checks a single-line display string: no control characters, within the length.
func text(field, v string, min, max int) error {
	n := utf8.RuneCountInString(v)
	if !utf8.ValidString(v) || n < min || n > max || strings.IndexFunc(v, unicode.IsControl) >= 0 {
		return invalid("%s must be %d to %d characters without control characters", field, min, max)
	}
	return nil
}

// jsonObject checks an optional JSON object and returns it ("{}" when absent).
func jsonObject(field string, raw json.RawMessage) (string, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return "{}", nil
	}
	if len(raw) > maxJSONBytes {
		return "", invalid("%s must be at most %d bytes", field, maxJSONBytes)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return "", invalid("%s must be a JSON object", field)
	}
	// Re-encoded: a NUL (which jsonb cannot hold) or invalid UTF-8 is refused here, not by the database.
	b, err := json.Marshal(m)
	if err != nil || strings.Contains(string(b), `\u0000`) {
		return "", invalid("%s must not contain NUL characters", field)
	}
	return string(b), nil
}

func uuidList(field string, ids []string, max int) ([]string, error) {
	if len(ids) > max {
		return nil, invalid("%s may hold at most %d ids", field, max)
	}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		u, err := uuid.Parse(id)
		if err != nil {
			return nil, invalid("%s must hold UUIDs", field)
		}
		if s := u.String(); !slices.Contains(out, s) {
			out = append(out, s)
		}
	}
	return out, nil
}

func (v *VariantInput) normalise(options int) error {
	v.SKU = strings.TrimSpace(v.SKU)
	if err := text("sku", v.SKU, 1, 64); err != nil {
		return err
	}
	if v.OptionValues == nil {
		v.OptionValues = []string{} // pgx sends a nil slice as NULL; the column is NOT NULL
	}
	if len(v.OptionValues) != options {
		return invalid("variant %s needs one value per option (%d)", v.SKU, options)
	}
	for i, o := range v.OptionValues {
		o = strings.TrimSpace(o)
		if err := text("option value", o, 1, 100); err != nil {
			return err
		}
		v.OptionValues[i] = o
	}
	if v.TaxClass == "" {
		v.TaxClass = "standard"
	}
	if !taxClassRE.MatchString(v.TaxClass) {
		return invalid("tax_class must be 2 to 40 lowercase letters or underscores")
	}
	if v.WeightGrams != nil && *v.WeightGrams < 0 {
		return invalid("weight_grams must not be negative")
	}
	if v.Barcode != "" {
		if err := text("barcode", v.Barcode, 1, 64); err != nil {
			return err
		}
	}
	return nil
}

func (m *MediaInput) normalise() error {
	if !objectRE.MatchString(m.ObjectKey) || strings.Contains(m.ObjectKey, "..") || strings.HasPrefix(m.ObjectKey, "/") {
		return invalid("object_key must be a relative object key")
	}
	if !slices.Contains(mediaTypes, m.ContentType) {
		return invalid("content_type must be one of %s", strings.Join(mediaTypes, ", "))
	}
	if m.AltText != "" {
		if err := text("alt_text", m.AltText, 1, 300); err != nil {
			return err
		}
	}
	m.VariantSKU = strings.TrimSpace(m.VariantSKU)
	return nil
}

func normaliseMedia(media []MediaInput) error {
	if len(media) > MaxMedia {
		return invalid("a product holds at most %d media items", MaxMedia)
	}
	for i := range media {
		if err := media[i].normalise(); err != nil {
			return err
		}
	}
	return nil
}

func checkHandle(h string) error {
	if !handleRE.MatchString(h) {
		return invalid("handle must be lowercase letters, digits and hyphens (at most 120), starting with a letter or digit")
	}
	return nil
}

func (c *CreateProduct) normalise() error {
	c.Handle = strings.ToLower(strings.TrimSpace(c.Handle))
	if err := checkHandle(c.Handle); err != nil {
		return err
	}
	c.Title = strings.TrimSpace(c.Title)
	if err := text("title", c.Title, 1, 255); err != nil {
		return err
	}
	if utf8.RuneCountInString(c.Description) > maxDescription || !utf8.ValidString(c.Description) ||
		strings.ContainsRune(c.Description, 0) {
		return invalid("description must be valid text of at most %d characters", maxDescription)
	}
	if len(c.Options) > MaxOptions {
		return invalid("a product has at most %d options", MaxOptions)
	}
	for i, o := range c.Options {
		o = strings.TrimSpace(o)
		if err := text("option", o, 1, 50); err != nil {
			return err
		}
		if slices.Contains(c.Options[:i], o) {
			return invalid("option %q is named twice", o)
		}
		c.Options[i] = o
	}
	if len(c.Variants) > MaxVariants {
		return invalid("a product has at most %d variants", MaxVariants)
	}
	for i := range c.Variants {
		if err := c.Variants[i].normalise(len(c.Options)); err != nil {
			return err
		}
	}
	var err error
	if c.CategoryIDs, err = uuidList("category_ids", c.CategoryIDs, MaxCategories); err != nil {
		return err
	}
	return normaliseMedia(c.Media)
}
