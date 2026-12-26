// Package events turns what the other services announce into webhook deliveries and customer messages.
package events

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	exceptionsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/exceptions/v1"
	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	ingestionv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/ingestion/v1"
	inventoryv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/inventory/v1"
	ordersv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/orders/v1"
	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	reconv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/recon/v1"
	supportv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/support/v1"
)

// sources says which service writes each topic; an envelope that claims another one is refused.
var sources = map[string]string{
	"orders.v1": "orders", "payments.v1": "payments", "fulfilment.v1": "fulfilment", "support.tickets.v1": "support",
	"exceptions.v1": "exceptions", "recon.runs.v1": "recon", "ingestion.imports.v1": "ingestion", "inventory.stock.v1": "inventory",
	"platform.customers.v1": "platform",
}

// Topics to consume.
func Topics() []string { return slices.Sorted(maps.Keys(sources)) }

// offered are the events a merchant may subscribe to, under commerceos.<source>. and before .v1. What is
// not here (stock reservations, refused commands) is talk between our own services.
var offered = map[string]proto.Message{
	"orders.order.placed":         &ordersv1.OrderPlaced{},
	"orders.order.updated":        &ordersv1.OrderUpdated{},
	"orders.order.cancelled":      &ordersv1.OrderCancelled{},
	"orders.order.completed":      &ordersv1.OrderCompleted{},
	"orders.cancellation.refused": &ordersv1.CancellationRefused{},
	"orders.return.requested":     &ordersv1.ReturnRequested{},
	"orders.return.approved":      &ordersv1.ReturnApproved{},
	"orders.return.rejected":      &ordersv1.ReturnRejected{},
	"orders.return.received":      &ordersv1.ReturnReceived{},
	"orders.return.closed":        &ordersv1.ReturnClosed{},
	"orders.refund.requested":     &ordersv1.OrderRefundRequested{},
	"orders.refund.approved":      &ordersv1.OrderRefundApproved{},
	"orders.refund.rejected":      &ordersv1.OrderRefundRejected{},
	"orders.refund.completed":     &ordersv1.OrderRefundCompleted{},
	"orders.refund.failed":        &ordersv1.OrderRefundFailed{},
	"orders.store_credit.issued":  &ordersv1.StoreCreditIssued{},

	"payments.intent.created":          &paymentsv1.PaymentIntentCreated{},
	"payments.intent.action_required":  &paymentsv1.PaymentActionRequired{},
	"payments.intent.authorised":       &paymentsv1.PaymentAuthorised{},
	"payments.intent.failed":           &paymentsv1.PaymentFailed{},
	"payments.intent.voided":           &paymentsv1.PaymentVoided{},
	"payments.intent.orphaned":         &paymentsv1.PaymentOrphaned{},
	"payments.capture.succeeded":       &paymentsv1.PaymentCaptured{},
	"payments.capture.failed":          &paymentsv1.CaptureFailed{},
	"payments.capture.outcome_unknown": &paymentsv1.CaptureOutcomeUnknown{},
	"payments.refund.succeeded":        &paymentsv1.RefundSucceeded{},
	"payments.refund.failed":           &paymentsv1.RefundFailed{},
	"payments.refund.outcome_unknown":  &paymentsv1.RefundOutcomeUnknown{},

	"fulfilment.order.created":      &fulfilmentv1.FulfilmentOrderCreated{},
	"fulfilment.order.cancelled":    &fulfilmentv1.FulfilmentOrderCancelled{},
	"fulfilment.shipment.shipped":   &fulfilmentv1.ShipmentShipped{},
	"fulfilment.shipment.delivered": &fulfilmentv1.ShipmentDelivered{},
	"fulfilment.shipment.exception": &fulfilmentv1.ShipmentException{},
	"fulfilment.pickup.ready":       &fulfilmentv1.PickupReady{},
	"fulfilment.pickup.collected":   &fulfilmentv1.PickupCollected{},
	"fulfilment.pickup.expired":     &fulfilmentv1.PickupExpired{},

	"support.ticket.created":        &supportv1.TicketCreated{},
	"support.ticket.message_added":  &supportv1.TicketMessageAdded{},
	"support.ticket.status_changed": &supportv1.TicketStatusChanged{},
	"support.ticket.assigned":       &supportv1.TicketAssigned{},
	"support.ticket.linked":         &supportv1.TicketLinked{},
	"support.ticket.solved":         &supportv1.TicketSolved{},
	"support.sla.warning":           &supportv1.SlaWarning{},
	"support.sla.breached":          &supportv1.SlaBreached{},
	"support.csat.received":         &supportv1.CsatReceived{},

	"exceptions.exception.opened":    &exceptionsv1.ExceptionOpened{},
	"exceptions.exception.occurred":  &exceptionsv1.ExceptionOccurred{},
	"exceptions.exception.reopened":  &exceptionsv1.ExceptionReopened{},
	"exceptions.exception.assigned":  &exceptionsv1.ExceptionAssigned{},
	"exceptions.exception.resolved":  &exceptionsv1.ExceptionResolved{},
	"exceptions.exception.dismissed": &exceptionsv1.ExceptionDismissed{},
	"exceptions.resolution.proposed": &exceptionsv1.ResolutionProposed{},
	"exceptions.resolution.approved": &exceptionsv1.ResolutionApproved{},
	"exceptions.resolution.rejected": &exceptionsv1.ResolutionRejected{},
	"exceptions.resolution.applying": &exceptionsv1.ResolutionApplying{},
	"exceptions.resolution.failed":   &exceptionsv1.ResolutionFailed{},

	"recon.run.completed":                  &reconv1.RunCompleted{},
	"recon.run.failed":                     &reconv1.RunFailed{},
	"ingestion.import.committed":           &ingestionv1.ImportCommitted{},
	"ingestion.import.failed":              &ingestionv1.ImportFailed{},
	"inventory.stock.low":                  &inventoryv1.StockLow{},
	"inventory.stock.availability_changed": &inventoryv1.StockAvailabilityChanged{},
}

// private are the events only this service acts on: no webhook may subscribe to one. A link to an account is
// between the shop and whoever reads that mail.
var private = map[string]proto.Message{
	"platform.customer.link_requested": &platformv1.CustomerLinkRequested{},
}

func short(typ string) string {
	return strings.TrimSuffix(strings.TrimPrefix(typ, "commerceos."), ".v1")
}

// Types lists the event types a webhook may subscribe to.
func Types() []string {
	out := make([]string, 0, len(offered))
	for s := range offered {
		out = append(out, "commerceos."+s+".v1")
	}
	slices.Sort(out)
	return out
}

const maxEvent = 1 << 20

// ErrMalformed marks an event that can never be used.
var ErrMalformed = errors.New("malformed event")

// Event is one decoded event.
type Event struct {
	ID, Type, TenantID, MerchantID string // MerchantID is empty when the fact belongs to no merchant
	OccurredAt                     time.Time
	Data                           proto.Message
	Private                        bool // announced to no webhook
}

// Decode reads a record. nil without an error is an event nobody outside is told about.
func Decode(topic string, value []byte) (*Event, error) {
	if len(value) > maxEvent {
		return nil, fmt.Errorf("%w: %d bytes", ErrMalformed, len(value))
	}
	var env eventsv1.Envelope
	if err := proto.Unmarshal(value, &env); err != nil {
		return nil, fmt.Errorf("%w: envelope", ErrMalformed)
	}
	bad := func(why string) (*Event, error) {
		return nil, fmt.Errorf("%w: %s (%.120q, id %.60q)", ErrMalformed, why, env.GetType(), env.GetId())
	}
	source := sources[topic]
	if source == "" || env.GetSource() != source || !strings.HasPrefix(env.GetType(), "commerceos."+source+".") {
		return bad("not from the service that writes this topic")
	}
	proto0, known := offered[short(env.GetType())]
	secret := false
	if !known {
		proto0, secret = private[short(env.GetType())]
		known = secret
	}
	if !known || env.GetType() != "commerceos."+short(env.GetType())+".v1" {
		return nil, nil
	}
	e := Event{Type: env.GetType(), Private: secret}
	for _, id := range []struct {
		from     string
		to       *string
		optional bool
	}{{env.GetId(), &e.ID, false}, {env.GetTenantId(), &e.TenantID, false}, {env.GetMerchantId(), &e.MerchantID, true}} {
		if id.from == "" && id.optional {
			continue
		}
		u, err := uuid.Parse(id.from)
		if err != nil || len(id.from) != 36 {
			return bad("ids are not UUIDs")
		}
		*id.to = u.String()
	}
	if env.GetOccurredAt() == nil || env.GetOccurredAt().CheckValid() != nil {
		return bad("no occurred_at")
	}
	// Microseconds, as the database keeps them: the time is part of the de-duplication key.
	e.OccurredAt = env.GetOccurredAt().AsTime().Truncate(time.Microsecond)
	e.Data = proto0.ProtoReflect().New().Interface()
	if err := proto.Unmarshal(env.GetData(), e.Data); err != nil {
		return bad("payload")
	}
	return &e, nil
}

// publicJSON is the event's data as a receiver gets it: field names as in the contract, every field
// present, int64 as strings. Where our own files are is left out.
func publicJSON(m proto.Message) ([]byte, error) {
	raw, err := protojson.MarshalOptions{UseProtoNames: true, EmitUnpopulated: true}.Marshal(m)
	if err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	maps.DeleteFunc(fields, func(k string, _ json.RawMessage) bool { return strings.HasSuffix(k, "_uri") })
	return json.Marshal(fields)
}

func isID(s string) bool {
	_, err := uuid.Parse(s)
	return err == nil && len(s) == 36
}
