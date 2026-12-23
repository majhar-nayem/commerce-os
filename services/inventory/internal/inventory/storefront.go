package inventory

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

// Availability answers a shopper's "can I buy this, and where can I collect it?" for up to 50 variants,
// in the order asked. A variant is in stock when it is active, its product is published, and some active
// location can still reserve a unit of it (backorders included). Pickup needs a unit on the shelf at an
// active store that offers pickup: a backorder cannot be collected. Quantities are never shown. This is
// advice: only a reservation decides (STK-1), and checkout always reserves.
func (s *Service) Availability(ctx context.Context, tx store.Tx, merchantID string, variantIDs []string) ([]Availability, error) {
	merchant, err := requireUUID(merchantID, "merchant_id")
	if err != nil {
		return nil, err
	}
	// A shop sees only its own merchant's stock, and a suspended merchant's shop is closed.
	if status, err := tx.MerchantStatus(ctx, merchant); err != nil {
		return nil, err
	} else if status != "active" {
		return nil, notFound("shop")
	}
	if len(variantIDs) == 0 || len(variantIDs) > MaxAvailability {
		return nil, invalid("ask about 1 to %d variants (variant_id=...&variant_id=...)", MaxAvailability)
	}
	var ids []string
	seen := map[string]bool{}
	for _, v := range variantIDs {
		id, err := requireUUID(v, "variant_id")
		if err != nil {
			return nil, err
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	rows, err := tx.Query(ctx, `
		SELECT v.id::text,
		       EXISTS (SELECT 1 FROM stock_items s JOIN stock_locations l ON l.tenant_id = s.tenant_id AND l.id = s.location_id
		                WHERE s.tenant_id = v.tenant_id AND s.variant_id = v.id AND l.status = 'active'
		                  AND s.on_hand + s.backorder_limit - s.reserved > 0)
		  FROM catalog_variants v JOIN catalog_products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
		 WHERE v.tenant_id = $1 AND v.id = ANY($2::uuid[]) AND v.merchant_id = $3::uuid
		   AND v.status = 'active' AND p.status = 'published'`,
		tx.TenantID, ids, merchant)
	if err != nil {
		return nil, err
	}
	inStock := map[string]bool{}
	var id string
	var ok bool
	if _, err := pgx.ForEachRow(rows, []any{&id, &ok}, func() error {
		inStock[id] = ok
		return nil
	}); err != nil {
		return nil, err
	}
	pickup := map[string][]PickupOption{}
	rows, err = tx.Query(ctx, `
		SELECT s.variant_id::text, l.id::text, l.name
		  FROM stock_items s JOIN stock_locations l ON l.tenant_id = s.tenant_id AND l.id = s.location_id
		 WHERE s.tenant_id = $1 AND s.variant_id = ANY($2::uuid[]) AND s.merchant_id = $3::uuid
		   AND l.status = 'active' AND l.kind = 'store'
		   AND l.pickup_enabled AND s.on_hand - s.reserved > 0
		 ORDER BY l.name, l.id`, tx.TenantID, ids, merchant)
	if err != nil {
		return nil, err
	}
	var variant string
	var o PickupOption
	if _, err := pgx.ForEachRow(rows, []any{&variant, &o.LocationID, &o.Name}, func() error {
		pickup[variant] = append(pickup[variant], o)
		return nil
	}); err != nil {
		return nil, err
	}
	out := make([]Availability, 0, len(ids))
	for _, id := range ids {
		a := Availability{VariantID: id, InStock: inStock[id], Pickup: []PickupOption{}}
		if a.InStock {
			a.Pickup = append(a.Pickup, pickup[id]...)
		}
		out = append(out, a)
	}
	return out, nil
}
