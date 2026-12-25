// Package carrier is the port to parcel carriers and its sandbox adapter.
//
// Every write names the shipment, and an adapter must make a repeat for the same shipment give the first
// answer again (with the carrier's idempotency key, or by looking the label up first). A definite no is a
// *Refused; every other error means nobody knows whether it happened, and the call is repeated.
package carrier

import (
	"context"
	"errors"
	"time"
)

// Refused is a definite no: the carrier did not do it and will not.
type Refused struct {
	// Code is lower_case, such as address_not_found; never the carrier's own text, which can quote the address.
	Code string
}

func (r *Refused) Error() string { return "carrier: refused: " + r.Code }

// Account is a merchant's connection with its secrets resolved.
type Account struct {
	ID, Mode    string
	Credentials string
}

// Address is where a parcel goes. It is personal data: it is passed to the carrier and kept nowhere.
type Address struct {
	Name, Phone, Line1, Line2, City, Region, PostalCode, Country string
}

// LabelRequest asks for one parcel's label.
type LabelRequest struct {
	ShipmentID  string // the idempotency key
	OrderNumber string
	Service     string
	WeightG     int // 0: not weighed
	To          Address
}

// Label is a bought label. Data shows the address, so it is sealed before it is stored.
type Label struct {
	TrackingNumber string
	ContentType    string
	Data           []byte
}

// Event is one verified tracking notification.
type Event struct {
	ID, Type       string
	TrackingNumber string
	Status         string // the carrier's word for it
	Mapped         string // in_transit, delivered, exception, returned_to_sender, or "" for one that moves nothing
	ReasonCode     string
	OccurredAt     time.Time
}

// What VerifyWebhook refuses.
var (
	// ErrSignature marks a delivery that did not come from the carrier, or is too old to tell.
	ErrSignature = errors.New("carrier: the webhook's signature is not valid")
	// ErrPayload marks a genuine delivery this adapter cannot read.
	ErrPayload = errors.New("carrier: the webhook cannot be read")
)

// Adapter is one carrier.
type Adapter interface {
	// Modes lists the account modes the adapter serves (sandbox, live).
	Modes() []string
	// Services lists the delivery services that can be asked for.
	Services() []string
	CreateLabel(ctx context.Context, a Account, r LabelRequest) (Label, error)
	// VoidLabel gives back the label made under a shipment's ID. An empty tracking number means that nobody
	// knows whether there is one; if there is none, that is a success.
	VoidLabel(ctx context.Context, a Account, shipmentID, trackingNumber string) error
	// VerifyWebhook checks the signature before it reads anything else.
	VerifyWebhook(secret string, body []byte, signature string, now time.Time) (Event, error)
}
