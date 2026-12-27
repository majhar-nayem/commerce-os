package catalog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	catalogv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/catalog/v1"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

// CreateProduct creates a draft product with its options, variants, categories and media (WF-28).
func (s *Service) CreateProduct(ctx context.Context, tx store.Tx, p Principal, meta Meta, merchantID string, in CreateProduct) (*catalogv1.Product, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return nil, err
	}
	if err := in.normalise(); err != nil {
		return nil, err
	}
	attributes, err := jsonObject("attributes", in.Attributes)
	if err != nil {
		return nil, err
	}
	seo, err := jsonObject("seo", in.SEO)
	if err != nil {
		return nil, err
	}
	if err := access(ctx, tx, p, merchant, "merchant", true); err != nil {
		return nil, err
	}
	if len(in.CategoryIDs) > 0 {
		if err := tx.LockCategories(ctx, merchant); err != nil {
			return nil, err
		}
	}
	var id string
	if err := tx.QueryRow(ctx, `
		INSERT INTO products (tenant_id, merchant_id, handle, title, description, attributes, seo)
		VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7::jsonb) RETURNING id::text`,
		tx.TenantID, merchant, in.Handle, in.Title, in.Description, attributes, seo).Scan(&id); err != nil {
		return nil, err
	}
	for i, name := range in.Options {
		if _, err := tx.Exec(ctx, `INSERT INTO product_options (tenant_id, product_id, position, name) VALUES ($1, $2::uuid, $3, $4)`,
			tx.TenantID, id, i+1, name); err != nil {
			return nil, err
		}
	}
	evs := []event{{typ: TypeProductUpdated}}
	variantIDs := []string{}
	skus := map[string]string{} // lower-case SKU → variant id, for media attached by SKU
	for _, v := range in.Variants {
		vid, err := insertVariant(ctx, tx, id, merchant, v)
		if err != nil {
			return nil, err
		}
		skus[strings.ToLower(v.SKU)] = vid
		evs = append(evs, event{typ: TypeVariantCreated, variantID: vid})
		variantIDs = append(variantIDs, vid)
	}
	if err := insertCategories(ctx, tx, id, in.CategoryIDs); err != nil {
		return nil, err
	}
	if err := insertMedia(ctx, tx, id, merchant, in.Media, skus); err != nil {
		return nil, err
	}
	out, err := reload(ctx, tx, meta, id, evs...)
	if err != nil {
		return nil, err
	}
	return out, audit(ctx, tx, p, meta, merchant, "product.created", "product", id,
		map[string]any{"variant_ids": variantIDs, "category_ids": in.CategoryIDs, "media_count": len(in.Media)})
}

func insertVariant(ctx context.Context, tx store.Tx, productID, merchantID string, v VariantInput) (string, error) {
	var id string
	var barcode *string
	if v.Barcode != "" {
		barcode = &v.Barcode
	}
	err := tx.QueryRow(ctx, `
		INSERT INTO variants (tenant_id, product_id, merchant_id, sku, option_values, tax_class, weight_grams, barcode)
		VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7, $8) RETURNING id::text`,
		tx.TenantID, productID, merchantID, v.SKU, v.OptionValues, v.TaxClass, v.WeightGrams, barcode).Scan(&id)
	return id, err
}

func insertCategories(ctx context.Context, tx store.Tx, productID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	// The trigger product_categories_same_merchant refuses another merchant's category, and the
	// foreign key an unknown one.
	_, err := tx.Exec(ctx, `
		INSERT INTO product_categories (tenant_id, product_id, category_id)
		SELECT $1, $2::uuid, c FROM unnest($3::uuid[]) AS c`, tx.TenantID, productID, ids)
	return err
}

// insertMedia writes media in list order. skus resolves variant_sku to the product's variants; nil
// means look them up. Object keys must lie under the merchant's own prefix, <tenant>/<merchant>/, so a
// product can never point the storefront at another tenant's or merchant's objects.
func insertMedia(ctx context.Context, tx store.Tx, productID, merchantID string, media []MediaInput, skus map[string]string) error {
	if len(media) == 0 {
		return nil
	}
	prefix := tx.TenantID + "/" + merchantID + "/"
	for i, m := range media {
		if !strings.HasPrefix(m.ObjectKey, prefix) || len(m.ObjectKey) == len(prefix) {
			return invalid("media %d: object_key must start with %s", i+1, prefix)
		}
	}
	if skus == nil {
		rows, err := tx.Query(ctx, `SELECT lower(sku::text), id::text FROM variants WHERE product_id = $1::uuid`, productID)
		if err != nil {
			return err
		}
		skus = map[string]string{}
		var sku, vid string
		if _, err := pgx.ForEachRow(rows, []any{&sku, &vid}, func() error { skus[sku] = vid; return nil }); err != nil {
			return err
		}
	}
	for i, m := range media {
		var variant *string
		if m.VariantSKU != "" {
			vid, ok := skus[strings.ToLower(m.VariantSKU)]
			if !ok {
				return invalid("media %d names variant_sku %q, which is not a variant of this product", i+1, m.VariantSKU)
			}
			variant = &vid
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO media (tenant_id, product_id, variant_id, object_key, content_type, alt_text, position)
			VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7)`,
			tx.TenantID, productID, variant, m.ObjectKey, m.ContentType, m.AltText, i+1); err != nil {
			return err
		}
	}
	return nil
}

// GetProduct returns any product of a merchant the caller has a role on, in any status.
func (s *Service) GetProduct(ctx context.Context, tx store.Tx, p Principal, id string) (*catalogv1.Product, error) {
	id, err := canonical(id, "product")
	if err != nil {
		return nil, err
	}
	merchant, err := productMerchant(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	if err := access(ctx, tx, p, merchant, "product", false); err != nil {
		return nil, err
	}
	pr, err := loadProduct(ctx, tx, id)
	if err == nil && pr == nil {
		err = notFound("product")
	}
	return pr, err
}

// Summary is one product in a list.
type Summary struct {
	ID        string    `json:"id"`
	Handle    string    `json:"handle"`
	Title     string    `json:"title"`
	Status    string    `json:"status"`
	Version   int64     `json:"version"`
	UpdatedAt time.Time `json:"updated_at"`
}

// ListFilter narrows a product list. Every field is optional.
type ListFilter struct {
	Status string
	Text   string // part of a title, a handle or a variant's SKU, in any letter case
	Newest bool   // the newest first; the oldest first otherwise
	After  string // the last id of the previous page
	Limit  int
}

// likeText makes what somebody typed match itself inside a LIKE pattern.
var likeText = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// ListProducts pages through a merchant's products by id, which is the order they were made in.
func (s *Service) ListProducts(ctx context.Context, tx store.Tx, p Principal, merchantID string, f ListFilter) ([]Summary, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return nil, err
	}
	if f.Status != "" {
		if _, ok := productStatus[f.Status]; !ok {
			return nil, invalid("status must be draft, scheduled, published or archived")
		}
	}
	if f.After != "" {
		if f.After, err = canonical(f.After, "product"); err != nil {
			return nil, invalid("after must be a product id")
		}
	}
	f.Text = strings.TrimSpace(f.Text)
	if f.Text != "" {
		if err := text("q", f.Text, 1, 100); err != nil {
			return nil, err
		}
	}
	if f.Limit <= 0 {
		f.Limit = defaultListPage
	}
	f.Limit = min(f.Limit, maxListPage)
	if err := access(ctx, tx, p, merchant, "merchant", false); err != nil {
		return nil, err
	}
	// Built per filter, so each shape gets a plan with a real index range on id
	// (products_by_merchant or products_by_merchant_status) rather than an OR the planner cannot use.
	sql, args := `SELECT id::text, handle::text, title, status, version, updated_at FROM products WHERE merchant_id = $1::uuid`,
		[]any{merchant}
	if f.Status != "" {
		args = append(args, f.Status)
		sql += fmt.Sprintf(" AND status = $%d", len(args))
	}
	if f.Text != "" {
		// Read row by row along the same index until the page is full: a merchant's products, no more.
		args = append(args, "%"+likeText.Replace(f.Text)+"%")
		sql += fmt.Sprintf(` AND (title ILIKE $%[1]d OR handle::text ILIKE $%[1]d OR EXISTS (
			SELECT 1 FROM variants v WHERE v.tenant_id = products.tenant_id AND v.product_id = products.id AND v.sku::text ILIKE $%[1]d))`, len(args))
	}
	cmp, dir := ">", ""
	if f.Newest {
		cmp, dir = "<", " DESC"
	}
	if f.After != "" {
		args = append(args, f.After)
		sql += fmt.Sprintf(" AND id %s $%d::uuid", cmp, len(args))
	}
	args = append(args, f.Limit)
	sql += fmt.Sprintf(" ORDER BY id%s LIMIT $%d", dir, len(args))
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Summary, error) {
		var x Summary
		err := r.Scan(&x.ID, &x.Handle, &x.Title, &x.Status, &x.Version, &x.UpdatedAt)
		return x, err
	})
}

// UpdateProduct changes a product's own fields.
func (s *Service) UpdateProduct(ctx context.Context, tx store.Tx, p Principal, meta Meta, id string, in UpdateProduct) (*catalogv1.Product, error) {
	id, err := canonical(id, "product")
	if err != nil {
		return nil, err
	}
	if in.Handle != nil {
		h := strings.ToLower(strings.TrimSpace(*in.Handle))
		if err := checkHandle(h); err != nil {
			return nil, err
		}
		in.Handle = &h
	}
	if in.Title != nil {
		t := strings.TrimSpace(*in.Title)
		if err := text("title", t, 1, 255); err != nil {
			return nil, err
		}
		in.Title = &t
	}
	if in.Description != nil && (len([]rune(*in.Description)) > maxDescription || strings.ContainsRune(*in.Description, 0)) {
		return nil, invalid("description must be valid text of at most %d characters", maxDescription)
	}
	var attributes, seo *string
	if len(in.Attributes) > 0 {
		a, err := jsonObject("attributes", in.Attributes)
		if err != nil {
			return nil, err
		}
		attributes = &a
	}
	if len(in.SEO) > 0 {
		v, err := jsonObject("seo", in.SEO)
		if err != nil {
			return nil, err
		}
		seo = &v
	}
	merchant, _, err := begin(ctx, tx, p, id, in.Version, "product")
	if err != nil {
		return nil, err
	}
	var changed []string
	if err := tx.QueryRow(ctx, `
		UPDATE products SET handle = coalesce($2, handle), title = coalesce($3, title),
		       description = coalesce($4, description), attributes = coalesce($5::jsonb, attributes),
		       seo = coalesce($6::jsonb, seo)
		 WHERE id = $1::uuid`+changedColumns("handle", "title", "description", "attributes", "seo"),
		id, in.Handle, in.Title, in.Description, attributes, seo).Scan(&changed); err != nil {
		return nil, err
	}
	out, err := reload(ctx, tx, meta, id, event{typ: TypeProductUpdated})
	if err != nil || len(changed) == 0 {
		return out, err
	}
	return out, audit(ctx, tx, p, meta, merchant, "product.updated", "product", id, map[string]any{"changed": changed})
}

// AddVariant adds a variant to a product.
func (s *Service) AddVariant(ctx context.Context, tx store.Tx, p Principal, meta Meta, id string, in AddVariant) (*catalogv1.Product, error) {
	id, err := canonical(id, "product")
	if err != nil {
		return nil, err
	}
	merchant, _, err := begin(ctx, tx, p, id, in.Version, "product")
	if err != nil {
		return nil, err
	}
	var options, variants int
	if err := tx.QueryRow(ctx, `
		SELECT (SELECT count(*) FROM product_options WHERE product_id = $1::uuid),
		       (SELECT count(*) FROM variants WHERE product_id = $1::uuid)`, id).Scan(&options, &variants); err != nil {
		return nil, err
	}
	if variants >= MaxVariants {
		return nil, invalid("a product has at most %d variants", MaxVariants)
	}
	if err := in.VariantInput.normalise(options); err != nil {
		return nil, err
	}
	vid, err := insertVariant(ctx, tx, id, merchant, in.VariantInput)
	if err != nil {
		return nil, err
	}
	out, err := reload(ctx, tx, meta, id, event{typ: TypeVariantCreated, variantID: vid})
	if err != nil {
		return nil, err
	}
	return out, audit(ctx, tx, p, meta, merchant, "variant.created", "variant", vid, map[string]any{"product_id": id})
}

// variantProduct returns the product of a variant, or 404.
func variantProduct(ctx context.Context, tx store.Tx, variantID string) (string, error) {
	var product string
	err := tx.QueryRow(ctx, `SELECT product_id::text FROM variants WHERE id = $1::uuid`, variantID).Scan(&product)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", notFound("variant")
	}
	return product, err
}

// UpdateVariant changes a variant's SKU, option values or attributes. Version is the product's.
func (s *Service) UpdateVariant(ctx context.Context, tx store.Tx, p Principal, meta Meta, variantID string, in UpdateVariant) (*catalogv1.Product, error) {
	variantID, err := canonical(variantID, "variant")
	if err != nil {
		return nil, err
	}
	product, err := variantProduct(ctx, tx, variantID)
	if err != nil {
		return nil, err
	}
	merchant, _, err := begin(ctx, tx, p, product, in.Version, "variant")
	if err != nil {
		return nil, err
	}
	// Validate against the current variant, filling what the request leaves out.
	var cur VariantInput
	var barcode *string
	if err := tx.QueryRow(ctx, `SELECT sku::text, option_values, tax_class, weight_grams, barcode FROM variants WHERE id = $1::uuid`,
		variantID).Scan(&cur.SKU, &cur.OptionValues, &cur.TaxClass, &cur.WeightGrams, &barcode); err != nil {
		return nil, err
	}
	if barcode != nil {
		cur.Barcode = *barcode
	}
	if in.SKU != nil {
		cur.SKU = *in.SKU
	}
	if in.OptionValues != nil {
		cur.OptionValues = slices.Clone(in.OptionValues)
	}
	if in.TaxClass != nil {
		cur.TaxClass = *in.TaxClass
	}
	if in.WeightGrams != nil {
		cur.WeightGrams = in.WeightGrams
	}
	if in.Barcode != nil {
		cur.Barcode = *in.Barcode
	}
	if err := cur.normalise(len(cur.OptionValues)); err != nil {
		return nil, err
	}
	barcode = nil
	if cur.Barcode != "" {
		barcode = &cur.Barcode
	}
	// variants_match_options refuses a count that differs from the product's options.
	var changed []string
	if err := tx.QueryRow(ctx, `
		UPDATE variants SET sku = $2, option_values = $3, tax_class = $4, weight_grams = $5, barcode = $6,
		       version = version + 1, updated_at = now()
		 WHERE id = $1::uuid`+changedColumns("sku", "option_values", "tax_class", "weight_grams", "barcode"),
		variantID, cur.SKU, cur.OptionValues, cur.TaxClass, cur.WeightGrams, barcode).Scan(&changed); err != nil {
		return nil, err
	}
	out, err := reload(ctx, tx, meta, product, event{typ: TypeProductUpdated})
	if err != nil || len(changed) == 0 {
		return out, err
	}
	return out, audit(ctx, tx, p, meta, merchant, "variant.updated", "variant", variantID,
		map[string]any{"product_id": product, "changed": changed})
}

// SetVariantStatus archives or reactivates a variant. A variant is never deleted (INV-CAT-4); the last
// active variant of a published product cannot be archived (INV-CAT-3, checked at commit).
func (s *Service) SetVariantStatus(ctx context.Context, tx store.Tx, p Principal, meta Meta, variantID string, version int64, active bool) (*catalogv1.Product, error) {
	variantID, err := canonical(variantID, "variant")
	if err != nil {
		return nil, err
	}
	product, err := variantProduct(ctx, tx, variantID)
	if err != nil {
		return nil, err
	}
	merchant, _, err := begin(ctx, tx, p, product, version, "variant")
	if err != nil {
		return nil, err
	}
	to, from, action, ev := "archived", "active", "variant.archived", event{typ: TypeVariantArchived, variantID: variantID}
	if active {
		to, from, action, ev = "active", "archived", "variant.activated", event{typ: TypeProductUpdated}
	}
	tag, err := tx.Exec(ctx, `UPDATE variants SET status = $2, version = version + 1, updated_at = now()
	                          WHERE id = $1::uuid AND status = $3`, variantID, to, from)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, conflict("invalid_transition", "the variant is already %s", to)
	}
	out, err := reload(ctx, tx, meta, product, ev)
	if err != nil {
		return nil, err
	}
	return out, audit(ctx, tx, p, meta, merchant, action, "variant", variantID, map[string]any{"product_id": product})
}

// transitions lists, per target status, the statuses a product may come from.
var transitions = map[string][]string{
	"published": {"draft", "scheduled", "archived"},
	"scheduled": {"draft", "scheduled", "archived"},
	"draft":     {"published", "scheduled", "archived"},
	"archived":  {"draft", "scheduled", "published"},
}

// SetStatus publishes, schedules, returns to draft or archives a product. Publishing needs an active
// variant (INV-CAT-3); the database checks it again at commit.
func (s *Service) SetStatus(ctx context.Context, tx store.Tx, p Principal, meta Meta, id, to string, version int64, publishAt *time.Time) (*catalogv1.Product, error) {
	id, err := canonical(id, "product")
	if err != nil {
		return nil, err
	}
	if to == "scheduled" {
		now := time.Now()
		if publishAt == nil || !publishAt.After(now) || publishAt.After(now.AddDate(1, 0, 0)) {
			return nil, invalid("publish_at must be in the future, within a year")
		}
	} else {
		publishAt = nil
	}
	merchant, from, err := begin(ctx, tx, p, id, version, "product")
	if err != nil {
		return nil, err
	}
	if !slices.Contains(transitions[to], from) {
		return nil, conflict("invalid_transition", "a %s product cannot become %s", from, to)
	}
	if to == "published" {
		var active bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM variants WHERE product_id = $1::uuid AND status = 'active')`,
			id).Scan(&active); err != nil {
			return nil, err
		}
		if !active {
			return nil, Classify(errNoActiveVariant)
		}
	}
	var previousAt *time.Time
	var changed []string
	if err := tx.QueryRow(ctx, `UPDATE products SET status = $2, publish_at = $3 WHERE id = $1::uuid`+
		changedColumns("status", "publish_at")+`, old.publish_at`, id, to, publishAt).Scan(&changed, &previousAt); err != nil {
		return nil, err
	}
	typ, action := TypeProductUpdated, "product.scheduled"
	switch to {
	case "published":
		typ, action = TypeProductPublish, "product.published"
	case "archived":
		typ, action = TypeProductArchived, "product.archived"
	case "draft":
		action = "product.unpublished"
	}
	out, err := reload(ctx, tx, meta, id, event{typ: typ})
	if err != nil || len(changed) == 0 { // scheduled again for the same time
		return out, err
	}
	details := map[string]any{"previous_status": from}
	if publishAt != nil {
		details["publish_at"] = publishAt.UTC()
	}
	if previousAt != nil {
		details["previous_publish_at"] = previousAt.UTC()
	}
	return out, audit(ctx, tx, p, meta, merchant, action, "product", id, details)
}

// errNoActiveVariant is the refusal Classify gives the database's INV-CAT-3 message.
var errNoActiveVariant = conflict("no_active_variant", "a published product needs at least one active variant: "+
	"add or reactivate one, or archive the product first")

// SetCategories replaces a product's categories.
func (s *Service) SetCategories(ctx context.Context, tx store.Tx, p Principal, meta Meta, id string, in SetCategories) (*catalogv1.Product, error) {
	id, err := canonical(id, "product")
	if err != nil {
		return nil, err
	}
	ids, err := uuidList("category_ids", in.CategoryIDs, MaxCategories)
	if err != nil {
		return nil, err
	}
	// The category lock comes before the product row, in the order a category change takes them.
	if merchant, err := productMerchant(ctx, tx, id); err == nil {
		if err := tx.LockCategories(ctx, merchant); err != nil {
			return nil, err
		}
	}
	merchant, _, err := begin(ctx, tx, p, id, in.Version, "product")
	if err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `DELETE FROM product_categories WHERE product_id = $1::uuid RETURNING category_id::text`, id)
	if err != nil {
		return nil, err
	}
	previous, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if err := insertCategories(ctx, tx, id, ids); err != nil {
		return nil, err
	}
	out, err := reload(ctx, tx, meta, id, event{typ: TypeProductUpdated})
	if err != nil {
		return nil, err
	}
	slices.Sort(ids) // a product's categories have no order
	slices.Sort(previous)
	if slices.Equal(ids, previous) {
		return out, nil
	}
	return out, audit(ctx, tx, p, meta, merchant, "product.categories_replaced", "product", id,
		map[string]any{"category_ids": ids, "previous_category_ids": previous})
}

// SetMedia replaces a product's media, positioned in list order. Uploading the objects themselves is
// outside this API [OPEN: signed upload URLs].
func (s *Service) SetMedia(ctx context.Context, tx store.Tx, p Principal, meta Meta, id string, in SetMedia) (*catalogv1.Product, error) {
	id, err := canonical(id, "product")
	if err != nil {
		return nil, err
	}
	if err := normaliseMedia(in.Media); err != nil {
		return nil, err
	}
	merchant, _, err := begin(ctx, tx, p, id, in.Version, "product")
	if err != nil {
		return nil, err
	}
	type item struct {
		position                                   int32
		variantID, objectKey, contentType, altText string
	}
	rows, err := tx.Query(ctx, `DELETE FROM media WHERE product_id = $1::uuid
		RETURNING position, coalesce(variant_id::text, ''), object_key, content_type, alt_text`, id)
	if err != nil {
		return nil, err
	}
	previous, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (item, error) {
		var m item
		err := r.Scan(&m.position, &m.variantID, &m.objectKey, &m.contentType, &m.altText)
		return m, err
	})
	if err != nil {
		return nil, err
	}
	if err := insertMedia(ctx, tx, id, merchant, in.Media, nil); err != nil {
		return nil, err
	}
	out, err := reload(ctx, tx, meta, id, event{typ: TypeProductUpdated})
	if err != nil {
		return nil, err
	}
	slices.SortFunc(previous, func(a, b item) int { return int(a.position - b.position) })
	if slices.EqualFunc(previous, out.Media, func(a item, m *catalogv1.Media) bool {
		return a == item{m.Position, m.VariantId, m.ObjectKey, m.ContentType, m.AltText}
	}) {
		return out, nil
	}
	return out, audit(ctx, tx, p, meta, merchant, "product.media_replaced", "product", id,
		map[string]any{"media_count": len(out.Media), "previous_media_count": len(previous)})
}

// PublishedProduct is the storefront's product page (WF-21): a published product of an active merchant
// by handle, with its active variants only. It needs no role: the gateway has resolved the shop.
func (s *Service) PublishedProduct(ctx context.Context, tx store.Tx, merchantID, handle string) (*catalogv1.Product, error) {
	merchant, err := canonical(merchantID, "shop")
	if err != nil {
		return nil, err
	}
	handle = strings.ToLower(handle)
	if !handleRE.MatchString(handle) {
		return nil, notFound("product")
	}
	if status, err := tx.MerchantStatus(ctx, merchant); err != nil || status != "active" {
		if err == nil {
			err = notFound("product")
		}
		return nil, err
	}
	var id string
	// handle_key, not the citext handle: text equality can be an index condition under RLS.
	err = tx.QueryRow(ctx, `SELECT id::text FROM products WHERE merchant_id = $1::uuid AND handle_key = $2 AND status = 'published'`,
		merchant, handle).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, notFound("product")
	}
	if err != nil {
		return nil, err
	}
	pr, err := loadProduct(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	if pr == nil {
		return nil, notFound("product")
	}
	return publicOnly(pr), nil
}

// MaxVariantLookup bounds one lookup of variants by ID.
const MaxVariantLookup = 50

// PublishedVariants is what a cart, which holds only variant IDs, shows of them: the active variants of
// published products of an active merchant. The others are missing from the answer: no longer for sale.
func (s *Service) PublishedVariants(ctx context.Context, tx store.Tx, merchantID string, ids []string) ([]StorefrontVariantOf, error) {
	merchant, err := canonical(merchantID, "shop")
	if err != nil {
		return nil, err
	}
	if len(ids) < 1 || len(ids) > MaxVariantLookup {
		return nil, invalid("name 1 to %d variants with variant_id", MaxVariantLookup)
	}
	wanted := make([]string, len(ids))
	for i, id := range ids {
		u, err := uuid.Parse(id)
		if err != nil {
			return nil, invalid("variant_id must be a UUID")
		}
		wanted[i] = u.String()
	}
	if status, err := tx.MerchantStatus(ctx, merchant); err != nil || status != "active" {
		if err == nil {
			err = notFound("shop")
		}
		return nil, err
	}
	rows, err := tx.Query(ctx, `
		SELECT v.id::text, v.sku::text, v.option_values, p.handle::text, p.title, p.attributes::text, v.weight_grams,
		       ARRAY (SELECT o.name FROM product_options o WHERE o.tenant_id = p.tenant_id AND o.product_id = p.id ORDER BY o.position)
		  FROM variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
		 WHERE v.id = ANY ($1::uuid[]) AND v.merchant_id = $2::uuid AND v.status = 'active' AND p.status = 'published'
		 ORDER BY v.id`, wanted, merchant)
	if err != nil {
		return nil, err
	}
	out := []StorefrontVariantOf{} // never null
	for rows.Next() {
		var v StorefrontVariantOf
		var attributes string
		if err := rows.Scan(&v.ID, &v.SKU, &v.OptionValues, &v.Handle, &v.Title, &attributes, &v.WeightGrams, &v.Options); err != nil {
			rows.Close()
			return nil, err
		}
		v.Attributes = json.RawMessage(attributes)
		out = append(out, v)
	}
	return out, rows.Err()
}

// publicOnly drops what a shopper must not see: archived variants and their media.
func publicOnly(p *catalogv1.Product) *catalogv1.Product {
	archived := map[string]bool{}
	p.Variants = slices.DeleteFunc(p.Variants, func(v *catalogv1.Variant) bool {
		if v.Status != catalogv1.VariantStatus_VARIANT_STATUS_ACTIVE {
			archived[v.VariantId] = true
			return true
		}
		return false
	})
	p.Media = slices.DeleteFunc(p.Media, func(m *catalogv1.Media) bool { return archived[m.VariantId] })
	return p
}
