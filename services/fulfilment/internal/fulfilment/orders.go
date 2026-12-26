package fulfilment

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/clients"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// SeenLine is an order's line as orders.v1 carries it, less its cancelled units.
type SeenLine struct {
	LineNo    int    `json:"line_no"`
	VariantID string `json:"variant_id"`
	SKU       string `json:"sku"`
	Title     string `json:"title"`
	Quantity  int    `json:"quantity"`
}

// Seen is an order at one version.
type Seen struct {
	OrderID, MerchantID, Number, Status, ReservationID string
	Asked                                              string // ship or pickup, the shopper's choice; "": not said
	Lines                                              []SeenLine
	Version                                            int64
}

// See keeps an order if it is newer than what is known. An older, repeated or reordered event changes
// nothing, and a cancellation that arrives before the placement leaves nothing to plan.
func (s *Service) See(ctx context.Context, tenantID string, o Seen) (applied bool, err error) {
	raw, err := json.Marshal(o.Lines)
	if err != nil {
		return false, err
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		tag, err := tx.Exec(ctx, `
			INSERT INTO orders_seen (tenant_id, order_id, merchant_id, order_number, order_status, reservation_id, lines, version, asked_method)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, nullif($9, ''))
			ON CONFLICT (tenant_id, order_id) DO UPDATE
			   SET order_number = EXCLUDED.order_number, order_status = EXCLUDED.order_status, lines = EXCLUDED.lines,
			       version = EXCLUDED.version, asked_method = coalesce(EXCLUDED.asked_method, orders_seen.asked_method),
			       next_attempt_at = CASE WHEN orders_seen.planned_at IS NULL OR EXCLUDED.order_status IN ('cancellation_pending', 'cancelled')
			                              THEN now() ELSE orders_seen.next_attempt_at END
			 WHERE orders_seen.version < EXCLUDED.version AND orders_seen.merchant_id = EXCLUDED.merchant_id`,
			tenantID, o.OrderID, o.MerchantID, o.Number, o.Status, o.ReservationID, string(raw), o.Version, o.Asked)
		applied = err == nil && tag.RowsAffected() == 1
		return err
	})
	if applied {
		s.Wake()
	}
	return applied, err
}

type seenRow struct {
	Seen
	planned bool
	method  string // "": not decided yet
	problem string
}

func lockSeen(ctx context.Context, tx store.Tx, id string) (o seenRow, err error) {
	var raw []byte
	err = tx.QueryRow(ctx, `SELECT order_id::text, merchant_id::text, order_number, order_status, reservation_id::text, lines, version, planned_at IS NOT NULL,
		       coalesce(asked_method, ''), coalesce(method, ''), coalesce(last_error_code, '')
		  FROM orders_seen WHERE tenant_id = $1 AND order_id = $2::uuid FOR NO KEY UPDATE`, tx.TenantID, id).
		Scan(&o.OrderID, &o.MerchantID, &o.Number, &o.Status, &o.ReservationID, &raw, &o.Version, &o.planned, &o.Asked, &o.method, &o.problem)
	if err != nil {
		return o, err
	}
	return o, json.Unmarshal(raw, &o.Lines)
}

func (o seenRow) toPlan() bool { return o.Status == placed && !o.planned }

// driveOrder plans a placed order, or stops the work of one being cancelled.
func (s *Service) driveOrder(ctx context.Context, tenantID, id, correlationID string) error {
	var o seenRow
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) (err error) {
		if o, err = lockSeen(ctx, tx, id); err != nil || o.toPlan() {
			return err
		}
		if o.planned && (o.Status == cancellationPending || o.Status == cancelled) {
			if err := s.stopAll(ctx, tx, id); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE orders_seen SET next_attempt_at = NULL, attempts = 0, last_error_code = NULL
			 WHERE tenant_id = $1 AND order_id = $2::uuid`, tx.TenantID, id)
		return err
	})
	if err != nil || !o.toPlan() {
		return err
	}
	return s.plan(ctx, tenantID, o, correlationID)
}

// plan turns an order into one fulfilment order per stock location, from the lines of its reservation:
// inventory chose where each unit is taken from. Whatever is not clear yet is tried again, never guessed.
func (s *Service) plan(ctx context.Context, tenantID string, o seenRow, correlationID string) error {
	call := clients.Call{TenantID: tenantID, MerchantID: o.MerchantID, CorrelationID: correlationID}
	res, err := s.Inventory.Reservation(ctx, call, o.ReservationID)
	switch {
	case err != nil:
		return stuck("inventory", err)
	case res.MerchantID != o.MerchantID || res.OrderID == nil && res.Status == "confirmed" || res.OrderID != nil && *res.OrderID != o.OrderID:
		return &problem{code: "inventory.reservation_mismatch"}
	case slices.ContainsFunc(res.Lines, func(l clients.ReservationLine) bool { return l.Shipped > 0 }):
		// An old order, met for the first time (a new or rebuilt database): packing it would send it twice.
		return s.hold(ctx, tenantID, o, "inventory.already_shipped")
	case res.Status != "confirmed": // checkout confirms it just after placing the order
		return &problem{code: "inventory.reservation_" + res.Status}
	}
	plans, ok := allocate(o.Lines, res.Lines)
	if !ok {
		return &problem{code: "inventory.lines_mismatch"}
	}
	method, held, err := s.method(ctx, call, o, plans)
	if err != nil {
		return err
	}
	if held != "" {
		return s.hold(ctx, tenantID, o, held)
	}
	return s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		now, err := lockSeen(ctx, tx, o.OrderID)
		if err != nil || !now.toPlan() || now.Version != o.Version {
			return err // changed meanwhile: that change made it due again
		}
		if _, err := tx.Exec(ctx, `UPDATE orders_seen SET method = $3, planned_at = now(), next_attempt_at = NULL, attempts = 0, last_error_code = NULL
			 WHERE tenant_id = $1 AND order_id = $2::uuid`, tx.TenantID, o.OrderID, method); err != nil {
			return err
		}
		for _, p := range plans {
			if err := create(ctx, tx, o, method, p, correlationID); err != nil {
				return err
			}
		}
		return nil
	})
}

// Why an order waits for a member of staff to say that it is collected.
const (
	heldErased    = "method.contact_erased"
	heldNoAddress = "method.no_address"
	heldNoStore   = "method.no_pickup_store"
)

func held(code string) bool {
	return code == heldErased || code == heldNoAddress || code == heldNoStore
}

// method decides whether an order is shipped or collected, the only place that does. The shopper's choice on
// the order decides. An order that does not say is shipped if it has an address. A pickup needs all its units
// at one store that offers it: the shopper goes to one counter. Whatever does not fit is held for staff, and
// no answer decides nothing and is tried again.
func (s *Service) method(ctx context.Context, call clients.Call, o seenRow, plans []locationPlan) (method, held string, err error) {
	if o.method != "" {
		return o.method, "", nil
	}
	to, err := s.Orders.Contact(ctx, call, o.OrderID)
	switch {
	case err != nil:
		return "", "", stuck("orders", err)
	case to.Erased:
		return "", heldErased, nil
	case to.HasAddress && o.Asked != methodPickup:
		return methodShip, "", nil
	case o.Asked == methodShip:
		return "", heldNoAddress, nil
	}
	store := len(plans) == 1
	if store {
		if store, err = s.Inventory.OffersPickup(ctx, call, plans[0].location); err != nil {
			return "", "", stuck("inventory", err)
		}
	}
	switch {
	case store:
		return methodPickup, "", nil
	case o.Asked == methodPickup:
		return "", heldNoStore, nil
	}
	return "", heldNoAddress, nil
}

// hold stops trying: the order waits in the problem list for a person, or for a newer version of itself.
func (s *Service) hold(ctx context.Context, tenantID string, o seenRow, why string) error {
	return s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		now, err := lockSeen(ctx, tx, o.OrderID)
		if err != nil || !now.toPlan() || now.Version != o.Version || now.method != o.method {
			return err // changed meanwhile: that change made it due again
		}
		_, err = tx.Exec(ctx, `UPDATE orders_seen SET next_attempt_at = NULL, attempts = 0, last_error_code = $3
			 WHERE tenant_id = $1 AND order_id = $2::uuid`, tx.TenantID, o.OrderID, why)
		return err
	})
}

// Decision is what became of an order that waited for staff.
type Decision struct {
	OrderID string  `json:"order_id"`
	Method  string  `json:"method"`
	Planned bool    `json:"planned"` // false: the worker goes on
	Problem *string `json:"problem"`
}

// ConfirmPickup is a member of staff saying that a held order is collected from where its stock is.
func (s *Service) ConfirmPickup(ctx context.Context, tenantID string, p Principal, id, correlationID string) (d Decision, err error) {
	if id, err = canonical(id, "order"); err != nil {
		return d, err
	}
	decided := false
	if err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		o, err := lockSeen(ctx, tx, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return notFound("order")
		} else if err != nil {
			return err
		}
		if err := authorize(ctx, tx, p, o.MerchantID, "order", packers); err != nil {
			return err
		}
		switch {
		case o.method == methodPickup && (o.planned || o.Status == placed):
			return nil // a repeat learns how far it is
		case !o.toPlan() || !held(o.problem):
			return conflict("not_held", "the order does not wait for this decision")
		}
		decided = true
		if _, err := tx.Exec(ctx, `UPDATE orders_seen SET method = 'pickup', method_set_by = $3, last_error_code = NULL, attempts = 0,
			       next_attempt_at = now() + $4::interval WHERE tenant_id = $1 AND order_id = $2::uuid`, tx.TenantID, id, p.ID, claimFor.String()); err != nil {
			return err
		}
		return audit(ctx, tx, p, o.MerchantID, "order.pickup_confirmed", "order", id, map[string]any{"held_for": o.problem})
	}); err != nil {
		return d, err
	}
	if decided {
		s.finishNow(ctx, store.WorkOrder, tenantID, id, correlationID)
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		o, err := lockSeen(ctx, tx, id)
		d = Decision{OrderID: id, Method: o.method, Planned: o.planned, Problem: opt(o.problem)}
		return err
	})
	return d, err
}

func create(ctx context.Context, tx store.Tx, o seenRow, method string, p locationPlan, correlationID string) error {
	f := Order{MerchantID: o.MerchantID, OrderID: o.OrderID, LocationID: p.location, Method: method}
	err := tx.QueryRow(ctx, `INSERT INTO fulfilment_orders (tenant_id, merchant_id, order_id, location_id, method)
		VALUES ($1, $2, $3, $4, $5) RETURNING id::text, status, version`, tx.TenantID, f.MerchantID, f.OrderID, f.LocationID, f.Method).
		Scan(&f.ID, &f.Status, &f.Version)
	if err != nil {
		return err
	}
	b := &pgx.Batch{}
	for _, l := range p.lines {
		b.Queue(`INSERT INTO fulfilment_order_lines (tenant_id, fulfilment_order_id, order_line_no, variant_id, quantity, stock_item_id, sku, title)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, tx.TenantID, f.ID, l.OrderLineNo, l.VariantID, l.Quantity, l.stockItemID, l.SKU, l.Title)
	}
	if method == methodPickup {
		b.Queue(`INSERT INTO pickups (tenant_id, fulfilment_order_id) VALUES ($1, $2)`, tx.TenantID, f.ID)
	}
	if err := tx.SendBatch(ctx, b).Close(); err != nil {
		return err
	}
	return emit(ctx, tx, f, correlationID, TypeOrderCreated, &fulfilmentv1.FulfilmentOrderCreated{FulfilmentOrder: orderMsg(f, p.lines)})
}

type locationPlan struct {
	location string
	lines    []Line
}

// allocate gives each order line its units from the reservation's lines for that variant. ok is false
// unless every unit on both sides finds its match. The result depends only on its input.
func allocate(ordered []SeenLine, reserved []clients.ReservationLine) (plans []locationPlan, ok bool) {
	reserved = slices.Clone(reserved)
	slices.SortFunc(reserved, func(a, b clients.ReservationLine) int {
		return cmp.Or(cmp.Compare(a.LocationID, b.LocationID), cmp.Compare(a.StockItemID, b.StockItemID))
	})
	ordered = slices.Clone(ordered)
	slices.SortFunc(ordered, func(a, b SeenLine) int { return cmp.Compare(a.LineNo, b.LineNo) })
	at := map[string]int{}
	for _, o := range ordered {
		need := int64(o.Quantity)
		for i := range reserved {
			r := &reserved[i]
			n := min(need, r.Quantity)
			if r.VariantID != o.VariantID || n <= 0 {
				continue
			}
			p, seen := at[r.LocationID]
			if !seen {
				p = len(plans)
				at[r.LocationID] = p
				plans = append(plans, locationPlan{location: r.LocationID})
			}
			plans[p].lines = append(plans[p].lines, Line{OrderLineNo: o.LineNo, VariantID: o.VariantID, SKU: o.SKU, Title: o.Title,
				Quantity: int(n), stockItemID: r.StockItemID})
			need -= n
			r.Quantity -= n
		}
		if need > 0 {
			return nil, false
		}
	}
	for _, r := range reserved {
		if r.Quantity != 0 {
			return nil, false
		}
	}
	return plans, len(plans) > 0
}

func (s *Service) stopAll(ctx context.Context, tx store.Tx, orderID string) error {
	rows, err := tx.Query(ctx, `SELECT id::text FROM fulfilment_orders WHERE tenant_id = $1 AND order_id = $2::uuid ORDER BY id`, tx.TenantID, orderID)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, id := range ids {
		f, err := lockOrder(ctx, tx, id)
		if err != nil {
			return err
		}
		if err := s.stop(ctx, tx, f); err != nil {
			return err
		}
	}
	return nil
}

// stop ends a fulfilment order's unshipped work. Labels are voided by the worker. A handover in flight is
// left to inventory, which has already decided: either it shipped the units, and then it refused the
// cancellation, or it refuses the handover, and that refusal comes back here. The caller holds f's lock.
func (s *Service) stop(ctx context.Context, tx store.Tx, f Order) error {
	if f.Status != open && f.Status != inProgress {
		return nil
	}
	if _, err := tx.Exec(ctx, `UPDATE fulfilment_orders SET stop_requested_at = now()
		 WHERE tenant_id = $1 AND id = $2::uuid AND stop_requested_at IS NULL`, tx.TenantID, f.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE shipments SET void_requested_at = now(), next_attempt_at = now()
		 WHERE tenant_id = $1 AND fulfilment_order_id = $2::uuid AND status = 'label_created' AND void_requested_at IS NULL
		   AND handover_requested_at IS NULL AND inventory_ship_ref IS NULL`, tx.TenantID, f.ID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE pickups SET status = 'cancelled', next_attempt_at = NULL
		 WHERE tenant_id = $1 AND fulfilment_order_id = $2::uuid AND status IN ('preparing', 'ready')
		   AND handover_requested_at IS NULL AND inventory_ship_ref IS NULL`, tx.TenantID, f.ID); err != nil {
		return err
	}
	var leaving bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM shipments WHERE tenant_id = $1 AND fulfilment_order_id = $2::uuid
		                  AND (status NOT IN ('label_created', 'voided') OR handover_requested_at IS NOT NULL OR inventory_ship_ref IS NOT NULL))
		    OR EXISTS (SELECT 1 FROM pickups WHERE tenant_id = $1 AND fulfilment_order_id = $2::uuid
		                  AND (status = 'collected' OR handover_requested_at IS NOT NULL OR inventory_ship_ref IS NOT NULL))`,
		tx.TenantID, f.ID).Scan(&leaving); err != nil {
		return err
	}
	if leaving {
		s.Log.Warn("an order is being cancelled while goods of it leave; inventory decides", "fulfilment_order_id", f.ID, "order_id", f.OrderID)
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE fulfilment_orders SET status = 'cancelled' WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, f.ID)
	return err
}

// problem says why something is not finished, in a code staff can be shown.
type problem struct {
	code  string
	cause error
}

func (p *problem) Error() string {
	if p.cause != nil {
		return p.code + ": " + p.cause.Error()
	}
	return p.code
}
func (p *problem) Unwrap() error { return p.cause }

// stuck names the service a step is waiting for.
func stuck(service string, err error) *problem {
	var r *clients.Refused
	if errors.As(err, &r) {
		return &problem{code: service + "." + r.Code, cause: err}
	}
	return &problem{code: service + ".no_answer", cause: err}
}

func problemCode(err error) string {
	var p *problem
	if errors.As(err, &p) {
		return p.code
	}
	return "internal"
}
