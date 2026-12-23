package inventory

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"google.golang.org/protobuf/proto"

	inventoryv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/inventory/v1"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

// loadReservation reads a reservation with its lines (each with its variant and location).
func loadReservation(ctx context.Context, tx store.Tx, id string) (Reservation, error) {
	var r Reservation
	err := tx.QueryRow(ctx, `
		SELECT id::text, merchant_id::text, owner, status, order_id::text, expires_at, created_at, updated_at,
		       coalesce(expires_at <= now(), false)
		  FROM reservations WHERE id = $1::uuid`, id).
		Scan(&r.ID, &r.MerchantID, &r.Owner, &r.Status, &r.OrderID, &r.ExpiresAt, &r.CreatedAt, &r.UpdatedAt, &r.pastExpiry)
	if errors.Is(err, pgx.ErrNoRows) {
		return Reservation{}, notFound("reservation")
	}
	if err != nil {
		return Reservation{}, err
	}
	rows, err := tx.Query(ctx, `
		SELECT l.stock_item_id::text, s.variant_id::text, s.location_id::text, l.quantity, l.shipped_quantity
		  FROM reservation_lines l JOIN stock_items s ON s.tenant_id = l.tenant_id AND s.id = l.stock_item_id
		 WHERE l.reservation_id = $1::uuid ORDER BY l.stock_item_id`, id)
	if err != nil {
		return Reservation{}, err
	}
	r.Lines, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (ReservationLine, error) {
		var l ReservationLine
		err := row.Scan(&l.StockItemID, &l.VariantID, &l.LocationID, &l.Quantity, &l.ShippedQuantity)
		return l, err
	})
	return r, err
}

func reservationID(ctx context.Context, tx store.Tx, id string) (Reservation, error) {
	id, err := canonical(id, "reservation")
	if err != nil {
		return Reservation{}, err
	}
	return loadReservation(ctx, tx, id)
}

// GetReservation reads a reservation for another service.
func (s *Service) GetReservation(ctx context.Context, tx store.Tx, id string) (Reservation, error) {
	return reservationID(ctx, tx, id)
}

// ReservationByOwner finds the reservation of checkout:<id> or order:<id>, so a resumed orchestrator can
// pick up where it left off.
func (s *Service) ReservationByOwner(ctx context.Context, tx store.Tx, owner string) (Reservation, error) {
	if !ownerRE.MatchString(owner) {
		return Reservation{}, invalid("owner is checkout:<uuid> or order:<uuid>, lower case")
	}
	var id string
	err := tx.QueryRow(ctx, `SELECT id::text FROM reservations WHERE tenant_id = $1 AND owner = $2`, tx.TenantID, owner).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return Reservation{}, notFound("reservation")
	}
	if err != nil {
		return Reservation{}, err
	}
	return loadReservation(ctx, tx, id)
}

// ConsoleReservation reads a reservation for a console principal with a role on its merchant.
func (s *Service) ConsoleReservation(ctx context.Context, tx store.Tx, p Principal, id string) (Reservation, error) {
	r, err := reservationID(ctx, tx, id)
	if err != nil {
		return Reservation{}, err
	}
	if err := access(ctx, tx, p, r.MerchantID, "reservation", false); err != nil {
		return Reservation{}, err
	}
	return r, nil
}

// lineKey is how a requested line is matched: by stock item, by variant at a location, or by variant.
type lineKey struct{ item, variant, location string }

func (k lineKey) matches(l ReservationLine) bool {
	switch {
	case k.item != "":
		return l.StockItemID == k.item
	case k.location != "":
		return l.VariantID == k.variant && l.LocationID == k.location
	}
	return l.VariantID == k.variant
}

// normalise validates the lines and sums them per key, keeping the order keys first appear in.
func normalise(lines []LineInput) ([]lineKey, map[lineKey]int64, error) {
	if len(lines) == 0 || len(lines) > MaxLines {
		return nil, nil, invalid("a reservation has 1 to %d lines", MaxLines)
	}
	var keys []lineKey
	sums := map[lineKey]int64{}
	for i, l := range lines {
		if err := validQuantity(l.Quantity, false); err != nil {
			return nil, nil, invalid("line %d: %s", i+1, err.(*Error).Message)
		}
		var k lineKey
		var err error
		switch {
		case l.StockItemID != "" && (l.VariantID != "" || l.LocationID != ""):
			return nil, nil, invalid("line %d: name a stock item, or a variant (and optionally a location), not both", i+1)
		case l.StockItemID != "":
			k.item, err = requireUUID(l.StockItemID, "stock_item_id")
		case l.VariantID != "":
			if k.variant, err = requireUUID(l.VariantID, "variant_id"); err == nil && l.LocationID != "" {
				k.location, err = requireUUID(l.LocationID, "location_id")
			}
		default:
			return nil, nil, invalid("line %d: name a stock item or a variant", i+1)
		}
		if err != nil {
			return nil, nil, err
		}
		if _, seen := sums[k]; !seen {
			keys = append(keys, k)
		}
		if sums[k] += l.Quantity; sums[k] > MaxQuantity {
			return nil, nil, invalid("at most %d units per line", MaxQuantity)
		}
	}
	return keys, sums, nil
}

// sameRequest reports whether an existing reservation is what these lines would have reserved.
func sameRequest(r Reservation, merchant string, keys []lineKey, sums map[lineKey]int64) bool {
	if r.MerchantID != merchant {
		return false
	}
	var want, have int64
	for _, k := range keys {
		var got int64
		for _, l := range r.Lines {
			if k.matches(l) {
				got += l.Quantity
			}
		}
		if got != sums[k] {
			return false
		}
		want += sums[k]
	}
	for _, l := range r.Lines {
		have += l.Quantity
	}
	return want == have
}

// Reserve holds stock for a checkout or an order: every line or none (STK-1), at most once per owner
// (INV-STK-3). A retry with the same owner and the same lines answers with the existing reservation
// (replayed); the same owner with different lines is refused. A line naming only a variant is taken from
// the merchant's active location with the most available that can cover it whole [OPEN: splitting a
// line across locations, and allocation rules beyond "most available"].
func (s *Service) Reserve(ctx context.Context, tx store.Tx, c Caller, m Meta, in Reserve) (Reservation, bool, error) {
	merchant, err := requireUUID(in.MerchantID, "merchant_id")
	if err != nil {
		return Reservation{}, false, err
	}
	if !ownerRE.MatchString(in.Owner) {
		return Reservation{}, false, invalid("owner is checkout:<uuid> or order:<uuid>, lower case")
	}
	checkout := strings.HasPrefix(in.Owner, "checkout:")
	var holdSeconds *int64
	switch {
	case checkout && in.HoldSeconds == 0:
		d := int64(s.hold() / time.Second)
		holdSeconds = &d
	case checkout && (in.HoldSeconds < int64(minHold/time.Second) || in.HoldSeconds > int64(MaxHold/time.Second)):
		return Reservation{}, false, invalid("hold_seconds is %d to %d", int64(minHold/time.Second), int64(MaxHold/time.Second))
	case checkout:
		holdSeconds = &in.HoldSeconds
	case in.HoldSeconds != 0:
		return Reservation{}, false, invalid("an order's reservation does not expire: leave hold_seconds out")
	}
	keys, sums, err := normalise(in.Lines)
	if err != nil {
		return Reservation{}, false, err
	}
	if err := merchantActive(ctx, tx, merchant); err != nil {
		return Reservation{}, false, err
	}
	// Two attempts for one owner queue here, so the second sees the first's reservation and compares.
	if err := tx.Lock(ctx, "reservation-owner\n"+in.Owner); err != nil {
		return Reservation{}, false, err
	}
	switch existing, err := s.ReservationByOwner(ctx, tx, in.Owner); {
	case err == nil:
		if !sameRequest(existing, merchant, keys, sums) {
			return Reservation{}, false, conflict("owner_reused", "%s already has a different reservation", in.Owner)
		}
		status := existing.Status
		if status == "held" && existing.pastExpiry { // the database's clock, as the sweeper's
			status = "expired" // past its time; the sweeper has not got to it yet
		}
		if status == "released" || status == "expired" {
			e := conflict("reservation_ended", "%s's reservation was %s; a new attempt needs a new owner id",
				in.Owner, status)
			e.Extra = map[string]any{"reservation_id": existing.ID, "status": status}
			return Reservation{}, false, e
		}
		return existing, true, nil
	case !isNotFound(err):
		return Reservation{}, false, err
	}

	items, short, err := choose(ctx, tx, merchant, keys, sums)
	if err != nil {
		return Reservation{}, false, err
	}
	if len(short) > 0 {
		return Reservation{}, false, outOfStock(short)
	}
	type jsonLine struct {
		StockItemID string `json:"stock_item_id"`
		Quantity    int64  `json:"quantity"`
	}
	var payload []jsonLine
	wanted := map[string]int64{}
	for _, k := range keys {
		if _, dup := wanted[items[k].ID]; dup {
			// The database would merge them, and a retry could no longer be recognised as the same request.
			return Reservation{}, false, invalid("two lines name stock item %s: list each stock item once", items[k].ID)
		}
		payload = append(payload, jsonLine{items[k].ID, sums[k]})
		wanted[items[k].ID] = sums[k]
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return Reservation{}, false, err
	}
	var id string
	err = tx.Savepoint(ctx, func(sp store.Tx) error {
		return sp.QueryRow(ctx, `
			SELECT inventory_reserve($1, $2::uuid, $3, $4::jsonb,
			       CASE WHEN $5::bigint IS NULL THEN NULL ELSE now() + make_interval(secs => $5::bigint) END, $6)::text`,
			tx.TenantID, merchant, in.Owner, string(raw), holdSeconds, c.actor()).Scan(&id)
	})
	if store.SQLState(err) == "CO001" {
		// Someone took the stock between choosing and reserving: name what is short now.
		ids := make([]string, 0, len(wanted))
		for id := range wanted {
			ids = append(ids, id)
		}
		now, lerr := loadItems(ctx, tx, ids)
		if lerr != nil {
			return Reservation{}, false, lerr
		}
		var variants []string
		for id, q := range wanted {
			if it := now[id]; it.Available < q {
				variants = append(variants, it.VariantID)
			}
		}
		if len(variants) == 0 { // freed again since: say which lines were asked for
			for id := range wanted {
				variants = append(variants, now[id].VariantID)
			}
		}
		return Reservation{}, false, outOfStock(variants)
	}
	if err != nil {
		return Reservation{}, false, err
	}
	r, err := s.announceMovements(ctx, tx, m, id, "reserve", "", nil, func(r Reservation, lv []*inventoryv1.StockLevel) (string, proto.Message) {
		return TypeStockReserved, &inventoryv1.StockReserved{Reservation: reservationMsg(r), Levels: lv}
	})
	return r, false, err
}

func isNotFound(err error) bool {
	var e *Error
	return errors.As(err, &e) && e.Status == 404
}

func outOfStock(variants []string) *Error {
	slices.Sort(variants)
	variants = slices.Compact(variants)
	e := conflict("out_of_stock", "not enough stock to reserve every line; nothing was reserved")
	e.Extra = map[string]any{"variants": variants}
	return e
}

// choose resolves each line to one stock item and reports the variants that cannot be covered. A line
// naming a stock item or a location is taken from there or not at all; a variant alone goes to the
// active location with the most available, if that covers it.
func choose(ctx context.Context, tx store.Tx, merchant string, keys []lineKey, sums map[lineKey]int64) (map[lineKey]StockItem, []string, error) {
	items := map[lineKey]StockItem{}
	var short []string
	for _, k := range keys {
		var where string
		args := []any{merchant}
		switch {
		case k.item != "":
			where, args = `s.id = $2::uuid`, append(args, k.item)
		case k.location != "":
			where, args = `s.variant_id = $2::uuid AND s.location_id = $3::uuid`, append(args, k.variant, k.location)
		default:
			where, args = `s.variant_id = $2::uuid`, append(args, k.variant)
		}
		var it StockItem
		var locationStatus string
		err := tx.QueryRow(ctx, `
			SELECT s.id::text, s.merchant_id::text, s.variant_id::text, s.location_id::text, s.on_hand, s.reserved,
			       s.backorder_limit, s.low_stock_threshold, s.version, s.updated_at, l.status
			  FROM stock_items s JOIN stock_locations l ON l.tenant_id = s.tenant_id AND l.id = s.location_id
			 WHERE s.merchant_id = $1::uuid AND `+where+`
			 ORDER BY (l.status = 'active') DESC, s.on_hand + s.backorder_limit - s.reserved DESC, s.id LIMIT 1`, args...).
			Scan(&it.ID, &it.MerchantID, &it.VariantID, &it.LocationID, &it.OnHand, &it.Reserved, &it.BackorderLimit,
				&it.LowStockThreshold, &it.Version, &it.UpdatedAt, &locationStatus)
		it.Available = it.OnHand + it.BackorderLimit - it.Reserved
		switch {
		case errors.Is(err, pgx.ErrNoRows) && k.item != "":
			return nil, nil, invalid("unknown stock item %s", k.item)
		case errors.Is(err, pgx.ErrNoRows):
			short = append(short, k.variant) // not stocked (there)
			continue
		case err != nil:
			return nil, nil, err
		case locationStatus != "active" && (k.item != "" || k.location != ""):
			return nil, nil, conflict("location_inactive", "location %s is inactive", it.LocationID)
		case locationStatus != "active" || it.Available < sums[k]:
			short = append(short, it.VariantID)
			continue
		}
		items[k] = it
	}
	return items, short, nil
}

// announceMovements reads what a reservation function just did (its movements of one kind, and for a
// shipment one reference), reloads the reservation and writes its event plus any crossings.
// only, when not nil, limits it to those stock items: a shipment reference can be applied in parts, and
// a call announces only the part it applied.
func (s *Service) announceMovements(ctx context.Context, tx store.Tx, m Meta, id, kind, ref string, only []string,
	event func(Reservation, []*inventoryv1.StockLevel) (string, proto.Message)) (Reservation, error) {
	rows, err := tx.Query(ctx, `SELECT `+movementCols+` FROM stock_movements
		 WHERE tenant_id = $1 AND reservation_id = $2::uuid AND kind = $3 AND ($4 = '' OR reference = $4)
		   AND ($5::uuid[] IS NULL OR stock_item_id = ANY($5::uuid[]))`,
		tx.TenantID, id, kind, ref, only)
	if err != nil {
		return Reservation{}, err
	}
	moves, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Movement, error) { return scanMovement(r) })
	if err != nil {
		return Reservation{}, err
	}
	ids := make([]string, 0, len(moves))
	for _, mv := range moves {
		ids = append(ids, mv.StockItemID)
	}
	items, err := loadItems(ctx, tx, ids)
	if err != nil {
		return Reservation{}, err
	}
	was := map[string]before{}
	for _, mv := range moves {
		was[mv.StockItemID] = beforeMovement(mv, items[mv.StockItemID])
	}
	r, err := loadReservation(ctx, tx, id)
	if err != nil {
		return Reservation{}, err
	}
	e := newEmitter(tx, r.MerchantID, m)
	typ, msg := event(r, levels(items))
	if err := e.add(typ, msg); err != nil {
		return Reservation{}, err
	}
	if err := e.crossings(was, items); err != nil {
		return Reservation{}, err
	}
	return r, e.flush(ctx, tx)
}

// Confirm moves a held reservation to an order at placement (the checkout pivot). Stock stays reserved
// until it ships. A retry for the same order answers with the reservation as it is (replayed).
func (s *Service) Confirm(ctx context.Context, tx store.Tx, c Caller, m Meta, id string, in OrderRef) (Reservation, bool, error) {
	r, err := reservationID(ctx, tx, id)
	if err != nil {
		return Reservation{}, false, err
	}
	order, err := requireUUID(in.OrderID, "order_id")
	if err != nil {
		return Reservation{}, false, err
	}
	var applied bool
	err = tx.Savepoint(ctx, func(sp store.Tx) error {
		return sp.QueryRow(ctx, `SELECT inventory_confirm($1, $2::uuid, $3::uuid)`, tx.TenantID, r.ID, order).Scan(&applied)
	})
	if store.SQLState(err) == "23514" {
		if r, err = loadReservation(ctx, tx, r.ID); err != nil {
			return Reservation{}, false, err
		}
		why := "the reservation is " + r.Status
		if r.OrderID != nil {
			why = "the reservation is " + r.Status + " for another order"
		}
		e := conflict("cannot_confirm", "%s", why)
		e.Extra = map[string]any{"status": r.Status}
		return Reservation{}, false, e
	}
	if err != nil {
		return Reservation{}, false, err
	}
	if r, err = loadReservation(ctx, tx, r.ID); err != nil || !applied {
		return r, true, err
	}
	e := newEmitter(tx, r.MerchantID, m)
	if err := e.add(TypeReservationConfirmed, &inventoryv1.ReservationConfirmed{Reservation: reservationMsg(r)}); err != nil {
		return Reservation{}, false, err
	}
	return r, false, e.flush(ctx, tx)
}

// Release gives a held reservation back (the checkout was abandoned or failed before the pivot). It
// returns exactly the reserved quantities (INV-STK-4). A released or expired reservation answers as
// it is (replayed); a confirmed one belongs to an order and is cancelled through the order instead.
func (s *Service) Release(ctx context.Context, tx store.Tx, c Caller, m Meta, id string) (Reservation, bool, error) {
	r, err := reservationID(ctx, tx, id)
	if err != nil {
		return Reservation{}, false, err
	}
	var applied bool
	if err := tx.QueryRow(ctx, `SELECT inventory_release($1, $2::uuid, 'released', $3)`, tx.TenantID, r.ID, c.actor()).Scan(&applied); err != nil {
		return Reservation{}, false, err
	}
	if !applied {
		if r, err = loadReservation(ctx, tx, r.ID); err != nil {
			return Reservation{}, false, err
		}
		if r.Status == "confirmed" || r.Status == "fulfilled" {
			e := conflict("reservation_confirmed", "the reservation belongs to an order: cancel the order instead")
			e.Extra = map[string]any{"status": r.Status}
			return Reservation{}, false, e
		}
		return r, true, nil
	}
	r, err = s.announceMovements(ctx, tx, m, r.ID, "release", "", nil, func(r Reservation, lv []*inventoryv1.StockLevel) (string, proto.Message) {
		return TypeReservationReleased, &inventoryv1.ReservationReleased{Reservation: reservationMsg(r), Levels: lv,
			Reason: inventoryv1.ReleaseReason_RELEASE_REASON_RELEASED}
	})
	return r, false, err
}

// Cancel releases an order's confirmed stock when the order is cancelled (saga S5): only for the order
// it was confirmed for, and only while nothing has shipped (INV-O-4). A retry answers as it is.
func (s *Service) Cancel(ctx context.Context, tx store.Tx, c Caller, m Meta, id string, in OrderRef) (Reservation, bool, error) {
	r, err := reservationID(ctx, tx, id)
	if err != nil {
		return Reservation{}, false, err
	}
	order, err := requireUUID(in.OrderID, "order_id")
	if err != nil {
		return Reservation{}, false, err
	}
	if r.Status == "held" {
		return Reservation{}, false, conflict("not_confirmed",
			"the reservation was never confirmed for an order: release it instead")
	}
	var applied bool
	err = tx.Savepoint(ctx, func(sp store.Tx) error {
		return sp.QueryRow(ctx, `SELECT inventory_cancel($1, $2::uuid, $3::uuid, $4)`, tx.TenantID, r.ID, order, c.actor()).Scan(&applied)
	})
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23514" {
		if strings.Contains(pg.Detail, "wrong order") {
			return Reservation{}, false, conflict("order_mismatch", "the reservation is not confirmed for that order")
		}
		return Reservation{}, false, conflict("already_shipped",
			"stock of this reservation has shipped (or it was fulfilled or expired): the order can no longer be cancelled here")
	}
	if err != nil {
		return Reservation{}, false, err
	}
	if !applied {
		r, err = loadReservation(ctx, tx, r.ID)
		return r, true, err
	}
	r, err = s.announceMovements(ctx, tx, m, r.ID, "release", "", nil, func(r Reservation, lv []*inventoryv1.StockLevel) (string, proto.Message) {
		return TypeReservationReleased, &inventoryv1.ReservationReleased{Reservation: reservationMsg(r), Levels: lv,
			Reason: inventoryv1.ReleaseReason_RELEASE_REASON_ORDER_CANCELLED}
	})
	return r, false, err
}

// Ship consumes confirmed stock for a shipment or a pickup handover: on_hand and reserved fall together.
// Each stock item is applied once per shipment reference; repeating a shipment with the same reference
// and quantities changes nothing (replayed), with different quantities it is refused.
func (s *Service) Ship(ctx context.Context, tx store.Tx, c Caller, m Meta, id string, in Ship) (Reservation, bool, error) {
	r, err := reservationID(ctx, tx, id)
	if err != nil {
		return Reservation{}, false, err
	}
	order, err := requireUUID(in.OrderID, "order_id")
	if err != nil {
		return Reservation{}, false, err
	}
	if err := reference(in.ShipmentRef, "shipment_ref", true); err != nil {
		return Reservation{}, false, err
	}
	if len(in.Lines) == 0 || len(in.Lines) > MaxLines {
		return Reservation{}, false, invalid("a shipment has 1 to %d lines", MaxLines)
	}
	lines := map[string]int64{}
	for i, l := range in.Lines {
		item, err := requireUUID(l.StockItemID, "stock_item_id")
		if err != nil {
			return Reservation{}, false, err
		}
		if err := validQuantity(l.Quantity, false); err != nil {
			return Reservation{}, false, invalid("line %d: %s", i+1, err.(*Error).Message)
		}
		if _, dup := lines[item]; dup {
			return Reservation{}, false, invalid("list each stock item once per shipment")
		}
		lines[item] = l.Quantity
	}
	if r.OrderID == nil || *r.OrderID != order {
		return Reservation{}, false, conflict("order_mismatch", "the reservation is not confirmed for that order")
	}
	byID := make([]string, 0, len(lines))
	for item := range lines {
		byID = append(byID, item)
	}
	slices.Sort(byID)
	// inventory_ship locks the reservation only once called, after the replay check below: two calls
	// with one reference and different quantities would otherwise both pass it, and the second would
	// answer "replayed" for units it never shipped. This lock queues them first.
	if err := tx.Lock(ctx, "reservation-ship\n"+r.ID); err != nil {
		return Reservation{}, false, err
	}
	var applied []*inventoryv1.ReservationLine
	var shipped []string
	for _, item := range byID {
		var prior int64
		err := tx.QueryRow(ctx, `SELECT quantity FROM stock_movements
			 WHERE tenant_id = $1 AND reservation_id = $2::uuid AND stock_item_id = $3::uuid AND kind = 'ship' AND reference = $4`,
			tx.TenantID, r.ID, item, in.ShipmentRef).Scan(&prior)
		switch {
		case err == nil && prior != lines[item]:
			return Reservation{}, false, conflict("shipment_reused",
				"shipment %s already shipped %d units of stock item %s", in.ShipmentRef, prior, item)
		case err == nil:
			continue
		case !errors.Is(err, pgx.ErrNoRows):
			return Reservation{}, false, err
		}
		var ok bool
		err = tx.Savepoint(ctx, func(sp store.Tx) error {
			return sp.QueryRow(ctx, `SELECT inventory_ship($1, $2::uuid, $3::uuid, $4, $5, $6)`,
				tx.TenantID, r.ID, item, lines[item], in.ShipmentRef, c.actor()).Scan(&ok)
		})
		var pg *pgconn.PgError
		if errors.As(err, &pg) && pg.Code == "23514" && pg.ConstraintName == "" {
			if strings.Contains(pg.Message, "is not in reservation") {
				return Reservation{}, false, invalid("stock item %s is not in this reservation", item)
			}
			return Reservation{}, false, conflict("reservation_not_confirmed", "only a confirmed reservation ships")
		}
		if err != nil {
			return Reservation{}, false, err
		}
		if ok {
			applied = append(applied, &inventoryv1.ReservationLine{StockItemId: item, Quantity: lines[item]})
			shipped = append(shipped, item)
		}
	}
	if len(applied) == 0 {
		r, err = loadReservation(ctx, tx, r.ID)
		return r, true, err
	}
	r, err = s.announceMovements(ctx, tx, m, r.ID, "ship", in.ShipmentRef, shipped, func(r Reservation, lv []*inventoryv1.StockLevel) (string, proto.Message) {
		for _, a := range applied {
			for _, l := range r.Lines {
				if l.StockItemID == a.StockItemId {
					a.VariantId, a.LocationId = l.VariantID, l.LocationID
				}
			}
		}
		return TypeStockShipped, &inventoryv1.StockShipped{Reservation: reservationMsg(r), ShipmentRef: in.ShipmentRef,
			Shipped: applied, Levels: lv}
	})
	return r, false, err
}

// ExpireDue expires checkout holds past their expiry, at most limit of them, each in its own tenant
// transaction, and reports how many it expired and how many were due. One failure does not stop the rest.
func (s *Service) ExpireDue(ctx context.Context, limit int) (expired, due int, err error) {
	holds, err := s.Store.ExpiredHolds(ctx, limit)
	if err != nil {
		return 0, 0, err
	}
	n, err := s.expire(ctx, holds)
	return n, len(holds), err
}

func (s *Service) expire(ctx context.Context, due []store.Due) (int, error) {
	n := 0
	for _, d := range due {
		var applied bool
		err := s.Store.InTenant(ctx, d.TenantID, func(tx store.Tx) error {
			if err := tx.QueryRow(ctx, `SELECT inventory_release($1, $2::uuid, 'expired', 'service:inventory-sweeper')`,
				tx.TenantID, d.ReservationID).Scan(&applied); err != nil || !applied {
				return err // already released, confirmed or expired by another instance
			}
			_, err := s.announceMovements(ctx, tx, Meta{}, d.ReservationID, "expire", "", nil,
				func(r Reservation, lv []*inventoryv1.StockLevel) (string, proto.Message) {
					return TypeReservationExpired, &inventoryv1.ReservationExpired{Reservation: reservationMsg(r), Levels: lv}
				})
			return err
		})
		if err == nil && applied {
			n++
		}
		if err != nil {
			if ctx.Err() != nil {
				return n, ctx.Err()
			}
			s.Log.Warn("expiring a reservation failed", "tenant_id", d.TenantID, "reservation_id", d.ReservationID, "error", err)
		}
	}
	return n, nil
}
