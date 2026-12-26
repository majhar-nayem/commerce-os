package fulfilment

import (
	"context"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// Topic and event types of fulfilment.v1 (contracts/proto/commerceos/fulfilment/v1/events.proto).
const (
	Topic  = "fulfilment.v1"
	Source = "fulfilment"

	TypeOrderCreated      = "commerceos.fulfilment.order.created.v1"
	TypeShipmentShipped   = "commerceos.fulfilment.shipment.shipped.v1"
	TypeShipmentDelivered = "commerceos.fulfilment.shipment.delivered.v1"
	TypeShipmentException = "commerceos.fulfilment.shipment.exception.v1"
	TypePickupReady       = "commerceos.fulfilment.pickup.ready.v1"
	TypePickupCollected   = "commerceos.fulfilment.pickup.collected.v1"
	TypePickupExpired     = "commerceos.fulfilment.pickup.expired.v1"
)

// emit writes one event to the outbox, in the transaction of the change it announces, keyed by the order.
func emit(ctx context.Context, tx store.Tx, f Order, correlationID, typ string, msg proto.Message) error {
	row, err := outbox.Event(Source, outbox.Meta{TenantID: tx.TenantID, MerchantID: f.MerchantID, CorrelationID: correlationID,
		OccurredAt: time.Now(), PartitionKey: f.OrderID}, Topic, typ, msg)
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

// audit records what a person did, in the transaction that does it (WF-15).
func audit(ctx context.Context, tx store.Tx, p Principal, merchantID, action, subject, id string, details map[string]any) error {
	row, err := outbox.AuditEvent(Source, outbox.Meta{TenantID: tx.TenantID, MerchantID: merchantID, CorrelationID: p.CorrelationID},
		outbox.Audit{ActorType: p.Type, ActorID: p.ID, ClientIP: p.ClientIP, Action: action, Subject: subject, SubjectID: id, Details: details})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

func lineMsgs(ls []Line) []*fulfilmentv1.Line {
	out := make([]*fulfilmentv1.Line, 0, len(ls))
	for _, l := range ls {
		out = append(out, &fulfilmentv1.Line{OrderLineNo: int32(l.OrderLineNo), VariantId: l.VariantID, Quantity: int32(l.Quantity)})
	}
	return out
}

func stamp(t *time.Time) *timestamppb.Timestamp {
	if t == nil {
		return nil
	}
	return timestamppb.New(*t)
}

func orderMsg(f Order, ls []Line) *fulfilmentv1.FulfilmentOrder {
	return &fulfilmentv1.FulfilmentOrder{FulfilmentOrderId: f.ID, OrderId: f.OrderID, LocationId: f.LocationID, Method: f.Method,
		Status: f.Status, Lines: lineMsgs(ls), Version: f.Version}
}

// shipmentMsg reads the parcel as it is now, so the event carries the version its change made.
func shipmentMsg(ctx context.Context, tx store.Tx, f Order, id string) (*fulfilmentv1.Shipment, error) {
	p, err := loadShipment(ctx, tx, id, false)
	if err != nil {
		return nil, err
	}
	ls, err := shipmentLines(ctx, tx, id)
	return &fulfilmentv1.Shipment{ShipmentId: p.ID, FulfilmentOrderId: f.ID, OrderId: f.OrderID, Carrier: p.Carrier, Service: p.Service,
		TrackingNumber: p.TrackingNumber, Status: p.Status, Lines: lineMsgs(ls), ShippedAt: stamp(p.ShippedAt),
		DeliveredAt: stamp(p.DeliveredAt), Version: p.Version}, err
}

func pickupMsg(ctx context.Context, tx store.Tx, f Order, id string) (*fulfilmentv1.Pickup, error) {
	p, err := loadPickup(ctx, tx, id, false)
	if err != nil {
		return nil, err
	}
	ls, err := orderLines(ctx, tx, f.ID)
	return &fulfilmentv1.Pickup{PickupId: p.ID, FulfilmentOrderId: f.ID, OrderId: f.OrderID, Status: p.Status, Lines: lineMsgs(ls),
		ReadyAt: stamp(p.ReadyAt), CollectBy: stamp(p.CollectBy), CollectedAt: stamp(p.CollectedAt)}, err
}
