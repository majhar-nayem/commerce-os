package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// PriceVersion is a published price-list version, as pricing announced it.
type PriceVersion struct {
	ID, ListID, MerchantID, Currency string
	Priority                         int32
	From                             time.Time
	Until                            *time.Time
	Supersedes                       string // the version it retired, or ""
	Prices                           map[string]int64
}

// StockLevel is what one stock item has left to sell.
type StockLevel struct {
	StockItemID, VariantID string
	Available, Version     int64
}

// ProductFacts are a product's prices and stock at one moment. Version orders them among themselves.
type ProductFacts struct {
	Version   int64
	Currency  *string          // of the price list in force; nil when none is
	Prices    map[string]int64 // by variant; one without a price is missing
	InStock   map[string]bool
	UpdatedAt time.Time // the product's own: a sale does not make it newer
}

// SavePrices keeps a version and retires the one it superseded. It returns the products whose prices may
// have changed, and the moment that was so. One list applies to a whole shop, so a version touches every
// product that has a price in any list: those it leaves out lose theirs.
func (s *Store) SavePrices(ctx context.Context, tenant string, v PriceVersion) (products []string, at time.Time, err error) {
	ids, amounts := make([]string, 0, len(v.Prices)), make([]int64, 0, len(v.Prices))
	for id, n := range v.Prices {
		ids, amounts = append(ids, id), append(amounts, n)
	}
	err = s.InTenant(ctx, tenant, func(tx Tx) error {
		tag, err := tx.Exec(ctx, `
			INSERT INTO replica_price_list_versions (tenant_id, id, price_list_id, merchant_id, currency, priority, valid_from, valid_until)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
			tenant, v.ID, v.ListID, v.MerchantID, v.Currency, v.Priority, v.From, v.Until)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 1 {
			if _, err := tx.Exec(ctx, `
				INSERT INTO replica_prices (tenant_id, version_id, variant_id, amount_minor)
				SELECT $1, $2, x.variant, x.amount FROM unnest($3::uuid[], $4::bigint[]) AS x (variant, amount)`,
				tenant, v.ID, ids, amounts); err != nil {
				return err
			}
		}
		if v.Supersedes != "" {
			if _, err := tx.Exec(ctx, `
				UPDATE replica_price_list_versions SET superseded = true, in_force = false
				 WHERE id = $1::uuid AND price_list_id = $2::uuid AND NOT superseded`, v.Supersedes, v.ListID); err != nil {
				return err
			}
		}
		products, at, err = productsPriced(ctx, tx, v.MerchantID)
		return err
	})
	return products, at, err
}

// SaveStock keeps the levels that are newer than those known, and returns the products they belong to:
// all of them, because an earlier delivery may have stopped before the index had them.
func (s *Store) SaveStock(ctx context.Context, tenant, merchant string, levels []StockLevel) (products []string, err error) {
	items, variants := make([]string, len(levels)), make([]string, len(levels))
	available, versions := make([]int64, len(levels)), make([]int64, len(levels))
	for i, l := range levels {
		items[i], variants[i], available[i], versions[i] = l.StockItemID, l.VariantID, l.Available, l.Version
	}
	err = s.InTenant(ctx, tenant, func(tx Tx) error {
		// In one order everywhere, so that two writers do not wait for each other.
		if _, err := tx.Exec(ctx, `
			INSERT INTO replica_stock_levels (tenant_id, stock_item_id, merchant_id, variant_id, available, version)
			SELECT $1, x.item, $2, x.variant, x.available, x.version
			  FROM unnest($3::uuid[], $4::uuid[], $5::bigint[], $6::bigint[]) AS x (item, variant, available, version) ORDER BY x.item
			ON CONFLICT (tenant_id, stock_item_id) DO UPDATE SET available = EXCLUDED.available, version = EXCLUDED.version
			 WHERE replica_stock_levels.version < EXCLUDED.version`,
			tenant, merchant, items, variants, available, versions); err != nil {
			return err
		}
		// Variants that are unknown or another merchant's are left out.
		return tx.QueryRow(ctx, `
			SELECT coalesce(array_agg(DISTINCT product_id::text), '{}') FROM variants
			 WHERE merchant_id = $1::uuid AND id = ANY ($2::uuid[])`, merchant, variants).Scan(&products)
	})
	return products, err
}

// productsPriced lists a merchant's products with a price in any version still kept, a superseded one
// included until the index has moved on from it.
func productsPriced(ctx context.Context, tx Tx, merchant string) (products []string, at time.Time, err error) {
	err = tx.QueryRow(ctx, `
		SELECT now(), coalesce(array_agg(DISTINCT v.product_id::text), '{}')
		  FROM replica_price_list_versions l
		  JOIN replica_prices p ON p.tenant_id = l.tenant_id AND p.version_id = l.id
		  JOIN variants v ON v.tenant_id = p.tenant_id AND v.id = p.variant_id AND v.merchant_id = l.merchant_id
		 WHERE l.merchant_id = $1::uuid`, merchant).Scan(&at, &products)
	return products, at, err
}

// ProductFacts reads a product's prices and stock now, under the next version; nil when there is no such
// product. The price list is chosen as pricing's quotes choose it.
func (s *Store) ProductFacts(ctx context.Context, tenant, productID string) (*ProductFacts, error) {
	var f *ProductFacts
	err := s.InTenant(ctx, tenant, func(tx Tx) error {
		var now time.Time
		var version int64
		// The time is read once the lock is held: a reader that waited must not go back to before it.
		// A version is at least the clock's, so a database restored from a backup still counts upwards.
		err := tx.QueryRow(ctx, `
			INSERT INTO product_fact_versions AS f (tenant_id, product_id, version)
			SELECT tenant_id, id, (extract(epoch FROM clock_timestamp()) * 1000)::bigint FROM products WHERE id = $1::uuid
			ON CONFLICT (tenant_id, product_id) DO UPDATE
			   SET version = greatest(f.version + 1, (extract(epoch FROM clock_timestamp()) * 1000)::bigint)
			RETURNING version, clock_timestamp()`, productID).Scan(&version, &now)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		f = &ProductFacts{Version: version, Prices: map[string]int64{}, InStock: map[string]bool{}}
		var merchant string
		var list *string
		err = tx.QueryRow(ctx, `
			SELECT p.merchant_id::text, p.updated_at, l.id::text, l.currency::text
			  FROM products p LEFT JOIN LATERAL (
			    SELECT v.id, v.currency FROM replica_price_list_versions v
			      JOIN replica_merchants m ON m.tenant_id = v.tenant_id AND m.id = v.merchant_id AND m.reporting_currency = v.currency
			     WHERE v.tenant_id = p.tenant_id AND v.merchant_id = p.merchant_id AND NOT v.superseded
			       AND v.valid_from <= $2 AND (v.valid_until IS NULL OR v.valid_until > $2)
			     ORDER BY v.priority DESC, v.price_list_id LIMIT 1) l ON true
			 WHERE p.id = $1::uuid`, productID, now).Scan(&merchant, &f.UpdatedAt, &list, &f.Currency)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			SELECT v.id::text, p.amount_minor,
			       EXISTS (SELECT 1 FROM replica_stock_levels s
			                WHERE s.tenant_id = v.tenant_id AND s.variant_id = v.id AND s.merchant_id = v.merchant_id AND s.available > 0)
			  FROM variants v LEFT JOIN replica_prices p ON p.tenant_id = v.tenant_id AND p.version_id = $2::uuid AND p.variant_id = v.id
			 WHERE v.product_id = $1::uuid`, productID, list)
		if err != nil {
			return err
		}
		var id string
		var amount *int64
		var in bool
		_, err = pgx.ForEachRow(rows, []any{&id, &amount, &in}, func() error {
			if f.InStock[id] = in; amount != nil {
				f.Prices[id] = *amount
			}
			return nil
		})
		return err
	})
	return f, err
}

// PriceVersionRef names a version of one tenant.
type PriceVersionRef struct{ TenantID, VersionID string }

// DuePriceVersions lists versions whose window opened or closed since the index was last told, across
// tenants. One that is over stays due until PricesIndexed has removed it.
func (s *Store) DuePriceVersions(ctx context.Context, limit int) ([]PriceVersionRef, error) {
	rows, err := s.maint.Query(ctx, `
		SELECT tenant_id::text, id::text FROM replica_price_list_versions
		 WHERE NOT superseded AND (valid_until <= now() OR NOT in_force AND valid_from <= now())
		 ORDER BY valid_from LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[PriceVersionRef])
}

// ProductsPriced lists the products that a version opening or closing touches, and the moment that was so.
func (s *Store) ProductsPriced(ctx context.Context, tenant, versionID string) (products []string, at time.Time, err error) {
	err = s.InTenant(ctx, tenant, func(tx Tx) error {
		var merchant string
		err := tx.QueryRow(ctx, `SELECT merchant_id::text FROM replica_price_list_versions WHERE id = $1::uuid`, versionID).Scan(&merchant)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil // another indexer finished it
		}
		if err != nil {
			return err
		}
		products, at, err = productsPriced(ctx, tx, merchant)
		return err
	})
	return products, at, err
}

// PricesIndexed records that the index shows a version as it was at that moment, once every product had
// it. A version that is over, and the one it superseded, are not read again: their prices go.
func (s *Store) PricesIndexed(ctx context.Context, tenant, versionID, superseded string, at time.Time) error {
	return s.InTenant(ctx, tenant, func(tx Tx) error {
		b := &pgx.Batch{}
		b.Queue(`UPDATE replica_price_list_versions SET in_force = valid_from <= $2 WHERE id = $1::uuid AND NOT superseded`, versionID, at)
		b.Queue(`DELETE FROM replica_prices p USING replica_price_list_versions l
		          WHERE l.tenant_id = p.tenant_id AND l.id = p.version_id AND l.id = $1::uuid AND NOT l.superseded AND l.valid_until <= $2`, versionID, at)
		b.Queue(`DELETE FROM replica_price_list_versions WHERE id = $1::uuid AND NOT superseded AND valid_until <= $2`, versionID, at)
		if superseded != "" {
			b.Queue(`DELETE FROM replica_prices p USING replica_price_list_versions l
			          WHERE l.tenant_id = p.tenant_id AND l.id = p.version_id AND l.id = $1::uuid AND l.superseded`, superseded)
		}
		return tx.SendBatch(ctx, b).Close()
	})
}
