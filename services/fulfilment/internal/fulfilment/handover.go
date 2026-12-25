package fulfilment

import (
	"cmp"
	"context"
	"errors"
	"slices"

	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/clients"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// A handover is goods leaving the building, in a parcel or in the shopper's hands. Both go the same way
// (INV-F-2, S7): inventory takes the units off the shelf, orders counts them, and only then is the parcel
// shipped or the pickup collected, and announced.
//
//	requested ──inventory ok──► inventory_ship_ref ──orders ok──► shipped / collected + event
//	    ▲ └──inventory's definite no──► not requested; staff see why
//	    └── no answer, from either: the same call again, under the same reference
type handover struct {
	table, id string
	ref       string // inventory applies it once
}

func parcelHandover(id string) handover { return handover{"shipments", id, "shipment:" + id} }
func pickupHandover(id string) handover { return handover{"pickups", id, "pickup:" + id} }

// at locks the handover's rows and says which step it is at.
func (h handover) at(ctx context.Context, tx store.Tx) (Order, step, error) {
	if h.table == "pickups" {
		f, p, err := lockPickup(ctx, tx, h.id)
		return f, p.next(), err
	}
	f, p, err := lockShipment(ctx, tx, h.id)
	return f, p.next(), err
}

// shipStock asks inventory to ship the units.
func (s *Service) shipStock(ctx context.Context, call clients.Call, f Order, h handover, ls []Line) error {
	items, err := stockOf(ls)
	if err != nil {
		return err
	}
	err = s.Inventory.Ship(ctx, call, f.ReservationID, f.OrderID, h.ref, items)
	var no *clients.Refused
	// shipment_reused is not a no: some units did leave under this reference.
	if err != nil && (!errors.As(err, &no) || no.Code == "shipment_reused") {
		return stuck("inventory", err)
	}
	return s.Store.InTenant(ctx, call.TenantID, func(tx store.Tx) error {
		f, at, err := h.at(ctx, tx)
		if err != nil || at != stepInventory {
			return err // another worker has recorded the same answer
		}
		if no == nil {
			_, err = tx.Exec(ctx, `UPDATE `+h.table+` SET inventory_ship_ref = $3, last_error_code = NULL, attempts = 0
				 WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, h.id, h.ref)
			return err
		}
		s.Log.Warn("inventory refused a handover", "ref", h.ref, "order_id", f.OrderID, "code", no.Code)
		undo := `handover_requested_at = NULL, handover_requested_by = NULL`
		if h.table == "pickups" {
			undo = `handover_requested_at = NULL, verified_by = NULL, verified_by_staff = NULL`
		}
		if _, err = tx.Exec(ctx, `UPDATE `+h.table+` SET `+undo+`, last_error_code = $3, attempts = 0 WHERE tenant_id = $1 AND id = $2::uuid`,
			tx.TenantID, h.id, "inventory."+no.Code); err != nil {
			return err
		}
		if f.Stopped { // the cancellation was waiting for this answer
			return s.stop(ctx, tx, f)
		}
		return nil
	})
}

// stockOf sums the lines per stock item: inventory takes each item once per shipment.
func stockOf(ls []Line) ([]clients.ShipLine, error) {
	sums := map[string]int64{}
	for _, l := range ls {
		if l.stockItemID == "" {
			return nil, &problem{code: "internal.no_stock_item"}
		}
		sums[l.stockItemID] += int64(l.Quantity)
	}
	out := make([]clients.ShipLine, 0, len(sums))
	for id, n := range sums {
		out = append(out, clients.ShipLine{StockItemID: id, Quantity: n})
	}
	slices.SortFunc(out, func(a, b clients.ShipLine) int { return cmp.Compare(a.StockItemID, b.StockItemID) })
	return out, nil
}

// tellOrders has orders count the units, then finishes the handover. The goods have left the shelf, so no
// answer turns this back: a refusal is an error for a person, and the call goes on being repeated.
func (s *Service) tellOrders(ctx context.Context, call clients.Call, f Order, h handover, ls []Line) error {
	units := make([]clients.OrderLine, 0, len(ls))
	for _, l := range ls {
		units = append(units, clients.OrderLine{LineNo: l.OrderLineNo, Quantity: l.Quantity})
	}
	if err := s.Orders.RecordShipment(ctx, call, f.OrderID, h.id, units); err != nil {
		var no *clients.Refused
		if errors.As(err, &no) {
			s.Log.Error("orders refused goods that inventory has already shipped", "ref", h.ref, "order_id", f.OrderID, "code", no.Code)
		}
		return stuck("orders", err)
	}
	return s.Store.InTenant(ctx, call.TenantID, func(tx store.Tx) error {
		f, at, err := h.at(ctx, tx)
		if err != nil || at != stepOrders {
			return err
		}
		if h.table == "pickups" {
			if _, err := tx.Exec(ctx, `UPDATE pickups SET status = 'collected', collected_at = now(), orders_recorded_at = now(), last_error_code = NULL,
				       attempts = 0, next_attempt_at = NULL WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, h.id); err != nil {
				return err
			}
			msg, err := pickupMsg(ctx, tx, f, h.id)
			if err != nil {
				return err
			}
			if err := emit(ctx, tx, f, call.CorrelationID, TypePickupCollected, &fulfilmentv1.PickupCollected{Pickup: msg}); err != nil {
				return err
			}
			return finishOrder(ctx, tx, f)
		}
		if _, err := tx.Exec(ctx, `UPDATE shipments SET status = 'shipped', orders_recorded_at = now(), last_error_code = NULL, attempts = 0,
			       next_attempt_at = NULL WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, h.id); err != nil {
			return err
		}
		msg, err := shipmentMsg(ctx, tx, f, h.id)
		if err != nil {
			return err
		}
		if err := emit(ctx, tx, f, call.CorrelationID, TypeShipmentShipped, &fulfilmentv1.ShipmentShipped{Shipment: msg}); err != nil {
			return err
		}
		if err := finishOrder(ctx, tx, f); err != nil {
			return err
		}
		return applyTracking(ctx, tx, f, h.id, call.CorrelationID) // the carrier may have been faster
	})
}

// finishOrder marks the fulfilment order fulfilled once everything it asked for has left.
func finishOrder(ctx context.Context, tx store.Tx, f Order) error {
	done := true
	if f.Method == methodShip {
		if err := tx.QueryRow(ctx, `
			SELECT NOT EXISTS (
			  SELECT 1 FROM fulfilment_order_lines fl
			   WHERE fl.tenant_id = $1 AND fl.fulfilment_order_id = $2::uuid AND fl.quantity - fl.cancelled_qty > (
			         SELECT coalesce(sum(sl.quantity), 0) FROM shipment_lines sl JOIN shipments s ON s.tenant_id = sl.tenant_id AND s.id = sl.shipment_id
			          WHERE sl.tenant_id = fl.tenant_id AND sl.fulfilment_order_id = fl.fulfilment_order_id AND sl.order_line_no = fl.order_line_no
			            AND s.status NOT IN ('label_created', 'voided')))`, tx.TenantID, f.ID).Scan(&done); err != nil {
			return err
		}
	}
	if !done {
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE fulfilment_orders SET status = 'fulfilled' WHERE tenant_id = $1 AND id = $2::uuid AND status = 'in_progress'`, tx.TenantID, f.ID)
	return err
}
