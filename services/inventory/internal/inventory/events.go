package inventory

import (
	"context"
	"slices"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	inventoryv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/inventory/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/inventory/internal/store"
)

// Topic and event types of inventory.stock.v1 (contracts/proto/commerceos/inventory/v1/events.proto).
const (
	Topic                    = "inventory.stock.v1"
	Source                   = "inventory"
	TypeStockReserved        = "commerceos.inventory.stock.reserved.v1"
	TypeReservationConfirmed = "commerceos.inventory.reservation.confirmed.v1"
	TypeReservationReleased  = "commerceos.inventory.reservation.released.v1"
	TypeReservationExpired   = "commerceos.inventory.reservation.expired.v1"
	TypeStockShipped         = "commerceos.inventory.stock.shipped.v1"
	TypeStockAdjusted        = "commerceos.inventory.stock.adjusted.v1"
	TypeStockLow             = "commerceos.inventory.stock.low.v1"
	TypeAvailabilityChanged  = "commerceos.inventory.stock.availability_changed.v1"
)

var reservationStatus = map[string]inventoryv1.ReservationStatus{
	"held":      inventoryv1.ReservationStatus_RESERVATION_STATUS_HELD,
	"confirmed": inventoryv1.ReservationStatus_RESERVATION_STATUS_CONFIRMED,
	"released":  inventoryv1.ReservationStatus_RESERVATION_STATUS_RELEASED,
	"expired":   inventoryv1.ReservationStatus_RESERVATION_STATUS_EXPIRED,
	"fulfilled": inventoryv1.ReservationStatus_RESERVATION_STATUS_FULFILLED,
}

var movementKind = map[string]inventoryv1.MovementKind{
	"receive":        inventoryv1.MovementKind_MOVEMENT_KIND_RECEIVE,
	"adjust":         inventoryv1.MovementKind_MOVEMENT_KIND_ADJUST,
	"return_restock": inventoryv1.MovementKind_MOVEMENT_KIND_RETURN_RESTOCK,
	"transfer_out":   inventoryv1.MovementKind_MOVEMENT_KIND_TRANSFER_OUT,
	"transfer_in":    inventoryv1.MovementKind_MOVEMENT_KIND_TRANSFER_IN,
}

// emitter collects one change's events and writes them to the outbox in the change's transaction.
type emitter struct {
	meta outbox.Meta
	rows []outbox.Row
}

func newEmitter(tx store.Tx, merchantID string, m Meta) *emitter {
	return &emitter{meta: outbox.Meta{TenantID: tx.TenantID, MerchantID: merchantID, CorrelationID: m.CorrelationID,
		OccurredAt: time.Now()}}
}

func (e *emitter) add(typ string, msg proto.Message) error {
	row, err := outbox.Event(Source, e.meta, Topic, typ, msg)
	if err != nil {
		return err
	}
	e.rows = append(e.rows, row)
	return nil
}

func (e *emitter) flush(ctx context.Context, tx store.Tx) error {
	return tx.AppendOutbox(ctx, e.rows...)
}

// before is what a stock item looked like ahead of a change, as far as the crossing events care.
type before struct {
	available int64
	low       bool
}

func beforeOf(it StockItem) before {
	return before{available: it.Available, low: isLow(it.Available, it.LowStockThreshold)}
}

func isLow(available int64, threshold *int64) bool {
	return threshold != nil && available <= *threshold
}

// crossings announces, per changed item, availability crossing zero (the indexer's in-stock flag) and
// a fall to or below the low-stock threshold (once per crossing). Items are visited in id order so the
// events of one change come out in a stable order.
func (e *emitter) crossings(was map[string]before, now map[string]StockItem) error {
	ids := make([]string, 0, len(now))
	for id := range now {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	for _, id := range ids {
		it, b := now[id], was[id]
		if (b.available > 0) != (it.Available > 0) {
			if err := e.add(TypeAvailabilityChanged, &inventoryv1.StockAvailabilityChanged{
				Level: level(it), InStock: it.Available > 0}); err != nil {
				return err
			}
		}
		if !b.low && isLow(it.Available, it.LowStockThreshold) {
			if err := e.add(TypeStockLow, &inventoryv1.StockLow{Level: level(it), Threshold: *it.LowStockThreshold}); err != nil {
				return err
			}
		}
	}
	return nil
}

func level(it StockItem) *inventoryv1.StockLevel {
	return &inventoryv1.StockLevel{StockItemId: it.ID, VariantId: it.VariantID, LocationId: it.LocationID,
		OnHand: it.OnHand, Reserved: it.Reserved, BackorderLimit: it.BackorderLimit, Available: it.Available,
		Version: it.Version, UpdatedAt: timestamppb.New(it.UpdatedAt)}
}

func levels(items map[string]StockItem) []*inventoryv1.StockLevel {
	ids := make([]string, 0, len(items))
	for id := range items {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	out := make([]*inventoryv1.StockLevel, 0, len(ids))
	for _, id := range ids {
		out = append(out, level(items[id]))
	}
	return out
}

func reservationMsg(r Reservation) *inventoryv1.Reservation {
	m := &inventoryv1.Reservation{ReservationId: r.ID, Owner: r.Owner, Status: reservationStatus[r.Status]}
	if r.OrderID != nil {
		m.OrderId = *r.OrderID
	}
	if r.ExpiresAt != nil {
		m.ExpiresAt = timestamppb.New(*r.ExpiresAt)
	}
	for _, l := range r.Lines {
		m.Lines = append(m.Lines, &inventoryv1.ReservationLine{StockItemId: l.StockItemID, VariantId: l.VariantID,
			LocationId: l.LocationID, Quantity: l.Quantity})
	}
	return m
}

// adjusted announces one non-reservation movement.
func (e *emitter) adjusted(m Movement, it StockItem) error {
	ev := &inventoryv1.StockAdjusted{MovementId: m.ID, Kind: movementKind[m.Kind], Quantity: m.Quantity,
		Actor: m.Actor, Level: level(it)}
	if m.Reference != nil {
		ev.Reference = *m.Reference
	}
	if m.Reason != nil {
		ev.Reason = *m.Reason
	}
	return e.add(TypeStockAdjusted, ev)
}
