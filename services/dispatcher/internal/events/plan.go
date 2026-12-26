package events

import (
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode"

	"google.golang.org/protobuf/types/known/timestamppb"

	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	ordersv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/orders/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/money"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/messages"
)

var errPlan = errors.New("the event lacks what its message needs")

// plan says which message to the customer an event calls for, if any. What the event says about amounts
// and parcels is taken from it as it is and only formatted; nothing is worked out here.
func plan(e Event) (*messages.Planned, error) {
	m := &messages.Planned{EventID: e.ID, EventType: e.Type, OccurredAt: e.OccurredAt, MerchantID: e.MerchantID, Facts: map[string]string{}}
	switch d := e.Data.(type) {
	case *ordersv1.OrderPlaced:
		m.Key, m.OrderID, m.CustomerID = "order.confirmation", d.GetOrder().GetOrderId(), d.GetOrder().GetCustomerId()
	case *ordersv1.OrderCancelled:
		m.Key, m.OrderID, m.CustomerID = "order.cancelled", d.GetOrder().GetOrderId(), d.GetOrder().GetCustomerId()
	case *ordersv1.ReturnApproved:
		m.Key, m.OrderID = "return.approved", d.GetReturnRequest().GetOrderId()
	case *ordersv1.ReturnRejected:
		m.Key, m.OrderID = "return.rejected", d.GetReturnRequest().GetOrderId()
	case *ordersv1.ReturnReceived:
		m.Key, m.OrderID = "return.received", d.GetReturnRequest().GetOrderId()
	case *ordersv1.OrderRefundCompleted:
		r := d.GetRefund()
		if r.GetDestination() != "tender" {
			return nil, nil // store credit has an event and a message of its own
		}
		m.Key, m.OrderID = "refund.issued", r.GetOrderId()
		amount, err := positive(r.GetAmountMinor(), r.GetCurrency())
		if err != nil {
			return nil, err
		}
		m.Facts["refund_amount"] = amount
	case *ordersv1.StoreCreditIssued:
		m.Key, m.OrderID, m.CustomerID = "store_credit.issued", d.GetOrderId(), d.GetCustomerId()
		amount, err := positive(d.GetAmountMinor(), d.GetCurrency())
		if err != nil {
			return nil, err
		}
		m.Facts["credit_amount"] = amount
	case *fulfilmentv1.ShipmentShipped:
		m.Key, m.OrderID = "shipment.dispatched", d.GetShipment().GetOrderId()
		parcel(m.Facts, d.GetShipment())
	case *fulfilmentv1.ShipmentDelivered:
		m.Key, m.OrderID = "shipment.delivered", d.GetShipment().GetOrderId()
		parcel(m.Facts, d.GetShipment())
	case *fulfilmentv1.PickupReady:
		m.Key, m.OrderID = "pickup.ready", d.GetPickup().GetOrderId()
		m.Facts["collect_by"] = day(d.GetPickup().GetCollectBy())
	case *fulfilmentv1.PickupExpired:
		m.Key, m.OrderID = "pickup.expired", d.GetPickup().GetOrderId()
	case *platformv1.CustomerLinkRequested:
		switch d.GetPurpose() {
		case "register":
			m.Key = "account.registration"
		case "reset":
			m.Key = "account.password_reset"
		}
		m.LinkID = d.GetLinkId()
		if m.MerchantID == "" || m.Key == "" || !isID(m.LinkID) {
			return nil, errPlan
		}
		return m, nil
	default:
		return nil, nil
	}
	if m.MerchantID == "" || !isID(m.OrderID) || m.CustomerID != "" && !isID(m.CustomerID) {
		return nil, errPlan
	}
	return m, nil
}

func positive(minor int64, currency string) (string, error) {
	a, err := money.New(minor, money.Code(currency))
	if err != nil || minor <= 0 {
		return "", errPlan
	}
	return messages.Amount(a), nil
}

func parcel(facts map[string]string, s *fulfilmentv1.Shipment) {
	n := 0
	for _, l := range s.GetLines() {
		n += int(l.GetQuantity())
	}
	facts["carrier"], facts["tracking_number"], facts["item_count"] = orDash(s.GetCarrier()), orDash(s.GetTrackingNumber()), strconv.Itoa(n)
}

// orDash keeps a parcel without a tracking number worth writing about. Control characters go: the database
// refuses some of them.
func orDash(s string) string {
	s = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s))
	if s == "" {
		return "–"
	}
	if r := []rune(s); len(r) > 100 {
		return string(r[:100])
	}
	return s
}

// day is a date in UTC [OPEN: the merchant's time zone].
func day(t *timestamppb.Timestamp) string {
	if t == nil {
		return "–"
	}
	return t.AsTime().Format("2 January 2006")
}

// tooOld reports whether an event is news to nobody, or claims to come from the future.
func tooOld(at, now time.Time, maxAge time.Duration) bool {
	return now.Sub(at) > maxAge || at.Sub(now) > time.Hour
}
