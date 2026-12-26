package inventory

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

const zeroUUID = "00000000-0000-0000-0000-000000000000"

const itemCols = `id::text, merchant_id::text, variant_id::text, location_id::text, on_hand, reserved,
	backorder_limit, low_stock_threshold, version, settings_version, updated_at`

func scanItem(row pgx.Row) (StockItem, error) {
	var it StockItem
	err := row.Scan(&it.ID, &it.MerchantID, &it.VariantID, &it.LocationID, &it.OnHand, &it.Reserved,
		&it.BackorderLimit, &it.LowStockThreshold, &it.Version, &it.SettingsVersion, &it.UpdatedAt)
	it.Available = it.OnHand + it.BackorderLimit - it.Reserved
	return it, err
}

// loadItems reads stock items by id. After a movement in this transaction they are row-locked, so
// what this reads is what the movement left.
func loadItems(ctx context.Context, tx store.Tx, ids []string) (map[string]StockItem, error) {
	rows, err := tx.Query(ctx, `SELECT `+itemCols+` FROM stock_items WHERE id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (StockItem, error) { return scanItem(r) })
	if err != nil {
		return nil, err
	}
	out := make(map[string]StockItem, len(list))
	for _, it := range list {
		out[it.ID] = it
	}
	return out, nil
}

const movementCols = `id::text, stock_item_id::text, kind, quantity, delta_on_hand, delta_reserved, on_hand_after,
	reserved_after, reservation_id::text, reference, reason, actor, recorded_at`

func scanMovement(row pgx.Row) (Movement, error) {
	var m Movement
	err := row.Scan(&m.ID, &m.StockItemID, &m.Kind, &m.Quantity, &m.DeltaOnHand, &m.DeltaReserved, &m.OnHandAfter,
		&m.ReservedAfter, &m.ReservationID, &m.Reference, &m.Reason, &m.Actor, &m.RecordedAt)
	return m, err
}

// beforeMovement is what an item had available ahead of a movement, from the movement's own record
// (the quantities after it, less its deltas) and the item's current settings.
func beforeMovement(m Movement, it StockItem) before {
	avail := (m.OnHandAfter - m.DeltaOnHand) + it.BackorderLimit - (m.ReservedAfter - m.DeltaReserved)
	return before{available: avail, low: isLow(avail, it.LowStockThreshold)}
}

func validThreshold(v *int64) error {
	if v != nil && (*v < 0 || *v > MaxQuantity) {
		return invalid("low_stock_threshold is 0 to %d", MaxQuantity)
	}
	return nil
}

// CreateStockItem stocks a variant at a location. The variant must be one the catalog replica knows for
// this merchant and still active; the location must be the merchant's and active.
func (s *Service) CreateStockItem(ctx context.Context, tx store.Tx, p Principal, m Meta, merchantID string, in CreateStockItem) (StockItem, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return StockItem{}, err
	}
	if err := access(ctx, tx, p, merchant, "merchant", true); err != nil {
		return StockItem{}, err
	}
	variant, err := requireUUID(in.VariantID, "variant_id")
	if err != nil {
		return StockItem{}, err
	}
	location, err := requireUUID(in.LocationID, "location_id")
	if err != nil {
		return StockItem{}, err
	}
	if in.BackorderLimit < 0 || in.BackorderLimit > MaxQuantity {
		return StockItem{}, invalid("backorder_limit is 0 (deny) to %d", MaxQuantity)
	}
	if err := validThreshold(in.LowStockThreshold); err != nil {
		return StockItem{}, err
	}
	var variantStatus string
	err = tx.QueryRow(ctx, `SELECT status FROM catalog_variants WHERE id = $1::uuid AND merchant_id = $2::uuid`,
		variant, merchant).Scan(&variantStatus)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		// The replica follows catalog.products.v1; a variant created a moment ago may not be here yet.
		return StockItem{}, conflict("variant_unknown", "no variant with that id is known for this merchant yet; "+
			"if it was just created, retry shortly")
	case err != nil:
		return StockItem{}, err
	case variantStatus != "active":
		return StockItem{}, conflict("variant_archived", "the variant is archived: it cannot be stocked")
	}
	var locationStatus string
	err = tx.QueryRow(ctx, `SELECT status FROM stock_locations WHERE id = $1::uuid AND merchant_id = $2::uuid`,
		location, merchant).Scan(&locationStatus)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return StockItem{}, invalid("unknown location")
	case err != nil:
		return StockItem{}, err
	case locationStatus != "active":
		return StockItem{}, conflict("location_inactive", "the location is inactive")
	}
	it, err := scanItem(tx.QueryRow(ctx, `
		INSERT INTO stock_items (tenant_id, merchant_id, variant_id, location_id, backorder_limit, low_stock_threshold)
		VALUES ($1, $2, $3, $4, $5, $6) RETURNING `+itemCols,
		tx.TenantID, merchant, variant, location, in.BackorderLimit, in.LowStockThreshold))
	if err != nil {
		return StockItem{}, err
	}
	// A new item with a backorder allowance is sellable from the start. It has not fallen to anything,
	// so it is not announced as low: the first fall below the threshold after stock arrives is.
	e := newEmitter(tx, merchant, m)
	was := before{available: 0, low: it.LowStockThreshold != nil}
	if err := e.crossings(map[string]before{it.ID: was}, map[string]StockItem{it.ID: it}); err != nil {
		return StockItem{}, err
	}
	if err := e.flush(ctx, tx); err != nil {
		return StockItem{}, err
	}
	return it, audit(ctx, tx, p, m, merchant, "stock_item.created", "stock_item", it.ID, map[string]any{"variant_id": variant,
		"location_id": location, "backorder_limit": it.BackorderLimit, "low_stock_threshold": it.LowStockThreshold})
}

// item reads one stock item for a console principal.
func (s *Service) item(ctx context.Context, tx store.Tx, p Principal, id string, write bool) (StockItem, error) {
	id, err := canonical(id, "stock item")
	if err != nil {
		return StockItem{}, err
	}
	merchant, err := ownerOf(ctx, tx, `SELECT merchant_id::text FROM stock_items WHERE id = $1::uuid`, id, "stock item")
	if err != nil {
		return StockItem{}, err
	}
	if err := access(ctx, tx, p, merchant, "stock item", write); err != nil {
		return StockItem{}, err
	}
	return scanItem(tx.QueryRow(ctx, `SELECT `+itemCols+` FROM stock_items WHERE id = $1::uuid`, id))
}

// namedItems reads stock items with what the catalog replica says of their variants. An item is made only
// for a variant the replica has, and it keeps every one, so the join loses nothing.
const namedItems = `SELECT s.id::text, s.merchant_id::text, s.variant_id::text, s.location_id::text, s.on_hand, s.reserved,
	s.backorder_limit, s.low_stock_threshold, s.version, s.settings_version, s.updated_at, v.product_id::text, v.sku, v.status
	FROM stock_items s JOIN catalog_variants v ON v.tenant_id = s.tenant_id AND v.id = s.variant_id`

func scanNamed(row pgx.Row) (NamedItem, error) {
	var n NamedItem
	it := &n.StockItem
	err := row.Scan(&it.ID, &it.MerchantID, &it.VariantID, &it.LocationID, &it.OnHand, &it.Reserved, &it.BackorderLimit,
		&it.LowStockThreshold, &it.Version, &it.SettingsVersion, &it.UpdatedAt, &n.ProductID, &n.SKU, &n.VariantStatus)
	it.Available = it.OnHand + it.BackorderLimit - it.Reserved
	return n, err
}

// GetStockItem reads one stock item.
func (s *Service) GetStockItem(ctx context.Context, tx store.Tx, p Principal, id string) (NamedItem, error) {
	it, err := s.item(ctx, tx, p, id, false)
	if err != nil {
		return NamedItem{}, err
	}
	return scanNamed(tx.QueryRow(ctx, namedItems+` WHERE s.id = $1::uuid`, it.ID))
}

// ItemFilter narrows a stock list. Every field is optional.
type ItemFilter struct {
	VariantID, ProductID, LocationID string
	SKU                              string // part of a SKU, in any letter case
	Level                            string // "low": at or below its threshold; "out": nothing available
	After                            string // the last id of the previous page
	Limit                            int
}

// likeText makes what somebody typed match itself inside a LIKE pattern.
var likeText = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// ListStockItems pages a merchant's stock items by id.
func (s *Service) ListStockItems(ctx context.Context, tx store.Tx, p Principal, merchantID string, f ItemFilter) ([]NamedItem, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return nil, err
	}
	if err := access(ctx, tx, p, merchant, "merchant", false); err != nil {
		return nil, err
	}
	// Filters are written into the query only when given, and the cursor is never "NULL or ...": a
	// cached generic plan could otherwise not use them as index conditions. The ones on a level or a
	// part of a SKU read a merchant's items along that index until the page is full.
	where, args := ``, []any{tx.TenantID, merchant, zeroUUID, page(f.Limit)}
	for _, x := range []struct{ in, field, cond string }{
		{f.VariantID, "variant_id", ` AND s.variant_id = $%d::uuid`},
		{f.ProductID, "product_id", ` AND v.product_id = $%d::uuid`},
		{f.LocationID, "location_id", ` AND s.location_id = $%d::uuid`},
	} {
		if x.in == "" {
			continue
		}
		v, err := requireUUID(x.in, x.field)
		if err != nil {
			return nil, err
		}
		args = append(args, v)
		where += fmt.Sprintf(x.cond, len(args))
	}
	if f.After != "" {
		if args[2], err = requireUUID(f.After, "after"); err != nil {
			return nil, err
		}
	}
	if sku := strings.TrimSpace(f.SKU); sku != "" {
		if err := text(sku, "sku", 100, true); err != nil {
			return nil, err
		}
		args = append(args, "%"+likeText.Replace(sku)+"%")
		where += fmt.Sprintf(` AND v.sku ILIKE $%d`, len(args))
	}
	switch f.Level {
	case "":
	case "low": // as isLow has it
		where += ` AND s.on_hand + s.backorder_limit - s.reserved <= s.low_stock_threshold`
	case "out":
		where += ` AND s.on_hand + s.backorder_limit - s.reserved <= 0`
	default:
		return nil, invalid("level is low or out")
	}
	rows, err := tx.Query(ctx, namedItems+`
		 WHERE s.tenant_id = $1 AND s.merchant_id = $2::uuid AND s.id > $3::uuid`+where+`
		 ORDER BY s.id LIMIT $4`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (NamedItem, error) { return scanNamed(r) })
}

// UpdateStockItem changes an item's backorder limit or low-stock threshold, from the settings version
// the caller read (reservations and shipments move the item all the time and do not conflict).
// Lowering the backorder limit below what is reserved is refused by the database.
func (s *Service) UpdateStockItem(ctx context.Context, tx store.Tx, p Principal, m Meta, id string, in UpdateStockItem) (StockItem, error) {
	it0, err := s.item(ctx, tx, p, id, true)
	if err != nil {
		return StockItem{}, err
	}
	// Movements no longer conflict with this change, so "before" must be read under the row lock they
	// take: otherwise a movement committed meanwhile would make the crossings wrong.
	old, err := scanItem(tx.QueryRow(ctx, `SELECT `+itemCols+` FROM stock_items WHERE id = $1::uuid FOR NO KEY UPDATE`, it0.ID))
	if err != nil {
		return StockItem{}, err
	}
	switch {
	case in.SettingsVersion < 1:
		return StockItem{}, invalid("settings_version is required: send the settings version you last read")
	case in.BackorderLimit != nil && (*in.BackorderLimit < 0 || *in.BackorderLimit > MaxQuantity):
		return StockItem{}, invalid("backorder_limit is 0 (deny) to %d", MaxQuantity)
	case in.ClearLowStock && in.LowStockThreshold != nil:
		return StockItem{}, invalid("send low_stock_threshold or clear_low_stock_threshold, not both")
	}
	if err := validThreshold(in.LowStockThreshold); err != nil {
		return StockItem{}, err
	}
	it, err := scanItem(tx.QueryRow(ctx, `
		UPDATE stock_items
		   SET backorder_limit = coalesce($3, backorder_limit),
		       low_stock_threshold = CASE WHEN $5 THEN NULL ELSE coalesce($4, low_stock_threshold) END,
		       version = version + 1, settings_version = settings_version + 1, updated_at = now()
		 WHERE id = $1::uuid AND settings_version = $2
		RETURNING `+itemCols, old.ID, in.SettingsVersion, in.BackorderLimit, in.LowStockThreshold, in.ClearLowStock))
	if errors.Is(err, pgx.ErrNoRows) {
		var current int64
		if err := tx.QueryRow(ctx, `SELECT settings_version FROM stock_items WHERE id = $1::uuid`, old.ID).Scan(&current); err != nil {
			return StockItem{}, err
		}
		e := conflict("version_conflict", "the settings changed since version %d: read them again", in.SettingsVersion)
		e.Extra = map[string]any{"current_settings_version": current}
		return StockItem{}, e
	}
	if err != nil {
		return StockItem{}, err
	}
	e := newEmitter(tx, it.MerchantID, m)
	if err := e.crossings(map[string]before{it.ID: beforeOf(old)}, map[string]StockItem{it.ID: it}); err != nil {
		return StockItem{}, err
	}
	if err := e.flush(ctx, tx); err != nil {
		return StockItem{}, err
	}
	changed := []string{}
	if it.BackorderLimit != old.BackorderLimit {
		changed = append(changed, "backorder_limit")
	}
	was, now := old.LowStockThreshold, it.LowStockThreshold
	if (was == nil) != (now == nil) || was != nil && *was != *now {
		changed = append(changed, "low_stock_threshold")
	}
	if len(changed) == 0 {
		return it, nil
	}
	return it, audit(ctx, tx, p, m, it.MerchantID, "stock_item.updated", "stock_item", it.ID, map[string]any{"changed": changed,
		"backorder_limit": it.BackorderLimit, "previous_backorder_limit": old.BackorderLimit,
		"low_stock_threshold": now, "previous_low_stock_threshold": was})
}

// insertMovement writes one non-reservation movement; its trigger applies it under the item's row lock.
// When the stock item's checks refuse it, both "on hand below zero" and "less than is reserved" can
// fail at once and Postgres names only one, so the refusal is explained from the item's quantities.
func insertMovement(ctx context.Context, tx store.Tx, item, kind string, quantity int64, ref, reason, actor string) (Movement, error) {
	var m Movement
	err := tx.Savepoint(ctx, func(sp store.Tx) (err error) {
		m, err = scanMovement(sp.QueryRow(ctx, `
			INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reference, reason, actor)
			VALUES ($1, $2::uuid, $3, $4, $5, $6, $7) RETURNING `+movementCols,
			tx.TenantID, item, kind, quantity, nullable(ref), nullable(reason), actor))
		return err
	})
	if store.SQLState(err) != "23514" {
		return m, err
	}
	delta := quantity
	if kind == "transfer_out" {
		delta = -quantity
	}
	var onHand int64
	if qerr := tx.QueryRow(ctx, `SELECT on_hand FROM stock_items WHERE id = $1::uuid`, item).Scan(&onHand); qerr != nil {
		return Movement{}, errors.Join(err, qerr)
	}
	if onHand+delta < 0 {
		return Movement{}, conflict("insufficient_stock", "on hand is %d: it cannot fall below zero", onHand)
	}
	return Movement{}, err
}

// announce reads the items the movements changed and writes their events.
func announce(ctx context.Context, tx store.Tx, m Meta, merchant string, moves []Movement) (MovementResult, error) {
	ids := make([]string, 0, len(moves))
	for _, mv := range moves {
		ids = append(ids, mv.StockItemID)
	}
	items, err := loadItems(ctx, tx, ids)
	if err != nil {
		return MovementResult{}, err
	}
	e := newEmitter(tx, merchant, m)
	was := map[string]before{}
	for _, mv := range moves {
		was[mv.StockItemID] = beforeMovement(mv, items[mv.StockItemID])
		if err := e.adjusted(mv, items[mv.StockItemID]); err != nil {
			return MovementResult{}, err
		}
	}
	if err := e.crossings(was, items); err != nil {
		return MovementResult{}, err
	}
	res := MovementResult{Movements: moves}
	for _, id := range ids {
		res.StockItems = append(res.StockItems, items[id])
	}
	return res, e.flush(ctx, tx)
}

func validQuantity(q int64, signed bool) error {
	switch {
	case q == 0:
		return invalid("quantity must not be zero")
	case !signed && q < 0:
		return invalid("quantity must be positive")
	case q > MaxQuantity || q < -MaxQuantity:
		return invalid("quantity is at most %d", MaxQuantity)
	}
	return nil
}

// movementAction is what the audit log calls a movement a person records.
var movementAction = map[string]string{
	"receive":        "stock_item.received",
	"adjust":         "stock_item.adjusted",
	"return_restock": "stock_item.restocked",
}

// auditMovement records one movement on its stock item. The reason and the reference are what somebody
// typed: they stay in the ledger, under the movement's id.
func auditMovement(ctx context.Context, tx store.Tx, p Principal, m Meta, it StockItem, mv Movement) error {
	return audit(ctx, tx, p, m, it.MerchantID, movementAction[mv.Kind], "stock_item", it.ID, map[string]any{"movement_id": mv.ID,
		"variant_id": it.VariantID, "location_id": it.LocationID, "quantity": mv.DeltaOnHand,
		"on_hand": mv.OnHandAfter, "previous_on_hand": mv.OnHandAfter - mv.DeltaOnHand})
}

// RecordMovement receives stock, adjusts it (a count correction, damage, shrinkage: signed, with a
// reason), or puts returned goods back. Reservation movements come only from the reservation calls.
func (s *Service) RecordMovement(ctx context.Context, tx store.Tx, p Principal, m Meta, id string, in RecordMovement) (MovementResult, error) {
	it, err := s.item(ctx, tx, p, id, true)
	if err != nil {
		return MovementResult{}, err
	}
	switch in.Kind {
	case "receive", "return_restock":
		if in.Reason != "" {
			if err := text(in.Reason, "reason", maxReasonBytes, false); err != nil {
				return MovementResult{}, err
			}
		}
	case "adjust":
		if len([]rune(in.Reason)) < 5 {
			return MovementResult{}, invalid("an adjustment needs a reason of at least 5 characters")
		}
		if err := text(in.Reason, "reason", maxReasonBytes, true); err != nil {
			return MovementResult{}, err
		}
	default:
		return MovementResult{}, invalid("kind must be receive, adjust or return_restock (transfers have their own call)")
	}
	if err := validQuantity(in.Quantity, in.Kind == "adjust"); err != nil {
		return MovementResult{}, err
	}
	if err := reference(in.Reference, "reference", in.Kind == "return_restock"); err != nil {
		return MovementResult{}, err
	}
	if in.Kind == "return_restock" {
		res, replayed, err := restockOnce(ctx, tx, m, it.ID, in.Quantity, in.Reference, in.Reason, p.actor())
		if err != nil || replayed {
			return res, err
		}
		return res, auditMovement(ctx, tx, p, m, it, res.Movements[0])
	}
	mv, err := insertMovement(ctx, tx, it.ID, in.Kind, in.Quantity, in.Reference, in.Reason, p.actor())
	if err != nil {
		return MovementResult{}, err
	}
	res, err := announce(ctx, tx, m, it.MerchantID, []Movement{mv})
	if err != nil {
		return MovementResult{}, err
	}
	return res, auditMovement(ctx, tx, p, m, it, mv)
}

// ListMovements pages a stock item's ledger, oldest first (movement ids are time-ordered).
func (s *Service) ListMovements(ctx context.Context, tx store.Tx, p Principal, id, after string, newest bool, limit int) ([]Movement, error) {
	it, err := s.item(ctx, tx, p, id, false)
	if err != nil {
		return nil, err
	}
	cmp, dir := ">", ""
	cursor := zeroUUID
	if newest {
		cmp, dir, cursor = "<", " DESC", "ffffffff-ffff-ffff-ffff-ffffffffffff"
	}
	if after != "" {
		if cursor, err = requireUUID(after, "after"); err != nil {
			return nil, err
		}
	}
	rows, err := tx.Query(ctx, `SELECT `+movementCols+` FROM stock_movements
		 WHERE tenant_id = $1 AND stock_item_id = $2::uuid AND id `+cmp+` $3::uuid
		 ORDER BY id`+dir+` LIMIT $4`, tx.TenantID, it.ID, cursor, page(limit))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Movement, error) { return scanMovement(r) })
}

// Transfer moves units of one variant between two of the merchant's locations: a transfer_out and a
// transfer_in with the same reference, in one transaction, written in stock item id order (the lock
// order every multi-item change follows, STK-1). Units reserved at the source cannot leave it.
func (s *Service) Transfer(ctx context.Context, tx store.Tx, p Principal, m Meta, merchantID string, in Transfer) (MovementResult, error) {
	merchant, err := canonical(merchantID, "merchant")
	if err != nil {
		return MovementResult{}, err
	}
	if err := access(ctx, tx, p, merchant, "merchant", true); err != nil {
		return MovementResult{}, err
	}
	from, err := requireUUID(in.FromStockItemID, "from_stock_item_id")
	if err != nil {
		return MovementResult{}, err
	}
	to, err := requireUUID(in.ToStockItemID, "to_stock_item_id")
	if err != nil {
		return MovementResult{}, err
	}
	if err := validQuantity(in.Quantity, false); err != nil {
		return MovementResult{}, err
	}
	if err := reference(in.Reference, "reference", true); err != nil {
		return MovementResult{}, err
	}
	items, err := loadItems(ctx, tx, []string{from, to})
	if err != nil {
		return MovementResult{}, err
	}
	src, okFrom := items[from]
	dst, okTo := items[to]
	switch {
	case from == to:
		return MovementResult{}, invalid("a transfer needs two different stock items")
	case !okFrom || !okTo || src.MerchantID != merchant || dst.MerchantID != merchant:
		return MovementResult{}, invalid("both stock items must belong to the merchant")
	case src.VariantID != dst.VariantID:
		return MovementResult{}, invalid("a transfer moves one variant: both stock items must be of the same variant")
	}
	kinds := map[string]string{from: "transfer_out", to: "transfer_in"}
	order := []string{from, to}
	slices.Sort(order)
	var moves []Movement
	movementIDs := map[string]string{} // by stock item
	for _, id := range order {
		mv, err := insertMovement(ctx, tx, id, kinds[id], in.Quantity, in.Reference, "", p.actor())
		if err != nil {
			return MovementResult{}, err
		}
		moves = append(moves, mv)
		movementIDs[id] = mv.ID
	}
	res, err := announce(ctx, tx, m, merchant, moves)
	if err != nil {
		return MovementResult{}, err
	}
	// One request, one entry: on the item the units left.
	return res, audit(ctx, tx, p, m, merchant, "stock_item.transferred", "stock_item", from, map[string]any{
		"variant_id": src.VariantID, "quantity": in.Quantity, "to_stock_item_id": to, "from_location_id": src.LocationID,
		"to_location_id": dst.LocationID, "out_movement_id": movementIDs[from], "in_movement_id": movementIDs[to]})
}

// Restock puts returned units back (the orders service's restock decision for a received return). It
// is applied once per reference: the item's row lock serialises two attempts, and the second finds
// the first's movement and answers with it.
func (s *Service) Restock(ctx context.Context, tx store.Tx, c Caller, m Meta, id string, in Restock) (MovementResult, bool, error) {
	id, err := canonical(id, "stock item")
	if err != nil {
		return MovementResult{}, false, err
	}
	if err := validQuantity(in.Quantity, false); err != nil {
		return MovementResult{}, false, err
	}
	if err := reference(in.Reference, "reference", true); err != nil {
		return MovementResult{}, false, err
	}
	return restockOnce(ctx, tx, m, id, in.Quantity, in.Reference, "", c.actor())
}

// restockOnce puts returned units back once per reference, from the console or from orders alike: the
// item's row lock serialises two attempts, and the second finds the first's movement.
func restockOnce(ctx context.Context, tx store.Tx, m Meta, id string, quantity int64, ref, reason, actor string) (MovementResult, bool, error) {
	merchant, err := ownerOf(ctx, tx, `SELECT merchant_id::text FROM stock_items WHERE id = $1::uuid FOR NO KEY UPDATE`, id, "stock item")
	if err != nil {
		return MovementResult{}, false, err
	}
	prior, err := scanMovement(tx.QueryRow(ctx, `SELECT `+movementCols+` FROM stock_movements
		 WHERE tenant_id = $1 AND stock_item_id = $2::uuid AND kind = 'return_restock' AND reference = $3
		 ORDER BY id LIMIT 1`, tx.TenantID, id, ref))
	switch {
	case err == nil && prior.Quantity != quantity:
		return MovementResult{}, false, conflict("reference_reused",
			"this reference already restocked %d units of this item", prior.Quantity)
	case err == nil:
		items, err := loadItems(ctx, tx, []string{id})
		if err != nil {
			return MovementResult{}, false, err
		}
		return MovementResult{Movements: []Movement{prior}, StockItems: []StockItem{items[id]}}, true, nil
	case !errors.Is(err, pgx.ErrNoRows):
		return MovementResult{}, false, err
	}
	mv, err := insertMovement(ctx, tx, id, "return_restock", quantity, ref, reason, actor)
	if err != nil {
		return MovementResult{}, false, err
	}
	res, err := announce(ctx, tx, m, merchant, []Movement{mv})
	return res, false, err
}
