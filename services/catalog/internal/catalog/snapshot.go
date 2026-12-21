package catalog

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	catalogv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/catalog/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/catalog/internal/store"
)

// Topic and event types of catalog.products.v1 (contracts/proto/commerceos/catalog/v1/events.proto).
const (
	Topic               = "catalog.products.v1"
	Source              = "catalog"
	TypeProductUpdated  = "commerceos.catalog.product.updated.v1"
	TypeProductPublish  = "commerceos.catalog.product.published.v1"
	TypeProductArchived = "commerceos.catalog.product.archived.v1"
	TypeVariantCreated  = "commerceos.catalog.variant.created.v1"
	TypeVariantArchived = "commerceos.catalog.variant.archived.v1"
)

var productStatus = map[string]catalogv1.ProductStatus{
	"draft":     catalogv1.ProductStatus_PRODUCT_STATUS_DRAFT,
	"scheduled": catalogv1.ProductStatus_PRODUCT_STATUS_SCHEDULED,
	"published": catalogv1.ProductStatus_PRODUCT_STATUS_PUBLISHED,
	"archived":  catalogv1.ProductStatus_PRODUCT_STATUS_ARCHIVED,
}

var variantStatus = map[string]catalogv1.VariantStatus{
	"active":   catalogv1.VariantStatus_VARIANT_STATUS_ACTIVE,
	"archived": catalogv1.VariantStatus_VARIANT_STATUS_ARCHIVED,
}

// loadProduct reads the whole product as one snapshot, in one round trip. It returns nil when the
// product does not exist in the tenant.
func loadProduct(ctx context.Context, tx store.Tx, id string) (*catalogv1.Product, error) {
	b := &pgx.Batch{}
	b.Queue(`SELECT id::text, merchant_id::text, version, handle::text, title, description, status, publish_at,
	                attributes::text, seo::text, updated_at
	           FROM products WHERE id = $1::uuid`, id)
	b.Queue(`SELECT name FROM product_options WHERE product_id = $1::uuid ORDER BY position`, id)
	b.Queue(`SELECT id::text, sku::text, option_values, status, tax_class, weight_grams, coalesce(barcode, '')
	           FROM variants WHERE product_id = $1::uuid ORDER BY created_at, id`, id)
	b.Queue(`SELECT id::text, coalesce(variant_id::text, ''), object_key, content_type, alt_text, position
	           FROM media WHERE product_id = $1::uuid ORDER BY position`, id)
	b.Queue(`SELECT c.id::text, c.path::text, c.name
	           FROM product_categories pc JOIN categories c ON c.tenant_id = pc.tenant_id AND c.id = pc.category_id
	          WHERE pc.product_id = $1::uuid ORDER BY c.path`, id)
	br := tx.SendBatch(ctx, b)
	defer br.Close()

	var p catalogv1.Product
	var status string
	var publishAt *time.Time
	var updated time.Time
	err := br.QueryRow().Scan(&p.ProductId, &p.MerchantId, &p.Version, &p.Handle, &p.Title, &p.Description, &status,
		&publishAt, &p.AttributesJson, &p.SeoJson, &updated)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	p.Status = productStatus[status]
	if publishAt != nil {
		p.PublishAt = timestamppb.New(*publishAt)
	}
	p.UpdatedAt = timestamppb.New(updated)

	rows, err := br.Query()
	if err != nil {
		return nil, err
	}
	if p.Options, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
		return nil, err
	}
	rows, err = br.Query()
	if err != nil {
		return nil, err
	}
	p.Variants, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (*catalogv1.Variant, error) {
		var v catalogv1.Variant
		var st string
		var w *int32
		err := r.Scan(&v.VariantId, &v.Sku, &v.OptionValues, &st, &v.TaxClass, &w, &v.Barcode)
		v.Status, v.WeightGrams = variantStatus[st], w
		return &v, err
	})
	if err != nil {
		return nil, err
	}
	rows, err = br.Query()
	if err != nil {
		return nil, err
	}
	p.Media, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (*catalogv1.Media, error) {
		var m catalogv1.Media
		var pos int16
		err := r.Scan(&m.MediaId, &m.VariantId, &m.ObjectKey, &m.ContentType, &m.AltText, &pos)
		m.Position = int32(pos)
		return &m, err
	})
	if err != nil {
		return nil, err
	}
	rows, err = br.Query()
	if err != nil {
		return nil, err
	}
	p.Categories, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (*catalogv1.Category, error) {
		var c catalogv1.Category
		err := r.Scan(&c.CategoryId, &c.Path, &c.Name)
		return &c, err
	})
	if err != nil {
		return nil, err
	}
	return &p, nil
}

// event is one event to announce about a product snapshot.
type event struct {
	typ       string
	variantID string
}

// announce writes the events for one product snapshot to the outbox, in the caller's transaction.
func announce(ctx context.Context, tx store.Tx, meta Meta, p *catalogv1.Product, evs ...event) error {
	m := outbox.Meta{TenantID: tx.TenantID, MerchantID: p.MerchantId, CorrelationID: meta.CorrelationID,
		OccurredAt: p.UpdatedAt.AsTime()}
	rows := make([]outbox.Row, 0, len(evs))
	for _, e := range evs {
		var msg proto.Message
		switch e.typ {
		case TypeProductUpdated:
			msg = &catalogv1.ProductUpdated{Product: p}
		case TypeProductPublish:
			msg = &catalogv1.ProductPublished{Product: p}
		case TypeProductArchived:
			msg = &catalogv1.ProductArchived{Product: p}
		case TypeVariantCreated:
			msg = &catalogv1.VariantCreated{Product: p, VariantId: e.variantID}
		case TypeVariantArchived:
			msg = &catalogv1.VariantArchived{Product: p, VariantId: e.variantID}
		default:
			return errors.New("catalog: unknown event type " + e.typ)
		}
		row, err := outbox.Event(Source, m, Topic, e.typ, msg)
		if err != nil {
			return err
		}
		rows = append(rows, row)
	}
	return tx.AppendOutbox(ctx, rows...)
}

// reload reads the product after a change and announces it.
func reload(ctx context.Context, tx store.Tx, meta Meta, id string, evs ...event) (*catalogv1.Product, error) {
	p, err := loadProduct(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, notFound("product")
	}
	return p, announce(ctx, tx, meta, p, evs...)
}
