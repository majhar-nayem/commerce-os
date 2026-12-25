// Package provider is the port to a payment provider's write API (Part 05 §5.11 ProviderAdapter) and its
// adapters. An adapter translates; it decides nothing. Above all it keeps three answers apart: the
// provider did it, the provider definitely did not, and nobody knows (S3).
package provider

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// Normalised intent statuses.
const (
	RequiresPaymentMethod = "requires_payment_method"
	RequiresAction        = "requires_action"
	Processing            = "processing"
	Authorised            = "authorised"
	Captured              = "captured"
	Canceled              = "canceled"
)

// Intent is the provider's payment object as retrieved now.
type Intent struct {
	ID         string
	Status     string
	Currency   string // ISO 4217, upper case
	Amount     int64
	Capturable int64 // still authorised and not captured
	Received   int64 // captured
	// ClientSecret is what the shopper's browser hands the provider's hosted fields. It is passed on once
	// and never stored or logged (INV-PAY-3).
	ClientSecret string
	FailureCode  string // the last decline, empty when none
	Expired      bool   // canceled by the provider because the authorisation ran out
	IntentRef    string // cos_payment_intent_id from the object's metadata
}

// Refund statuses.
const (
	RefundPending   = "pending"
	RefundSucceeded = "succeeded"
	RefundFailed    = "failed"
)

// Refund is the provider's refund object.
type Refund struct {
	ID          string
	Status      string
	Currency    string
	Amount      int64
	FailureCode string
	RefundRef   string // cos_refund_id from the object's metadata
}

// CreateIntent asks for a payment of Amount. The metadata goes on the provider object, so
// reconciliation links the capture to its order by exact ID (claim D6).
type CreateIntent struct {
	IntentRef  string
	CheckoutID string
	Currency   string
	Amount     int64
	Manual     bool // authorise now, capture later
}

// CreateRefund asks for Amount of an intent back.
type CreateRefund struct {
	ProviderIntentID string
	IntentRef        string
	RefundRef        string
	Amount           int64
}

// Event is a verified webhook. It is a hint that an object changed, never the change itself (PAY-1).
type Event struct {
	ID               string
	Type             string
	ProviderIntentID string // empty when the event concerns no payment
}

// Provider is one merchant account at a provider. Every write takes an idempotency key (INV-PAY-2).
// Any failure is an *Error.
type Provider interface {
	CreateIntent(ctx context.Context, key string, req CreateIntent) (Intent, error)
	RetrieveIntent(ctx context.Context, id string) (Intent, error)
	// Capture takes amount; final releases whatever of the authorisation is left.
	Capture(ctx context.Context, key, id string, amount int64, final bool) (Intent, error)
	CancelIntent(ctx context.Context, key, id string) (Intent, error)
	CreateRefund(ctx context.Context, key string, req CreateRefund) (Refund, error)
	RetrieveRefund(ctx context.Context, id string) (Refund, error)
	// FindRefund looks for the refund carrying refundRef on an intent; nil means there is none.
	FindRefund(ctx context.Context, providerIntentID, refundRef string) (*Refund, error)
	VerifyWebhook(body []byte, signature string, now time.Time) (Event, error)
}

// Kind says what a failed call means for the money.
type Kind int

// The kinds. The zero value is Unknown, so an error nobody classified is never read as "it did not
// happen".
const (
	Unknown     Kind = iota // it may have happened: retry with the same key, or look
	Declined                // it definitely did not happen, and the same request will not
	NotExecuted             // it did not happen this time (rate limit): ask again later
	Auth                    // the provider refused our credentials: an operator must act
	NotFound                // the object does not exist at the provider
)

func (k Kind) String() string {
	return [...]string{"unknown", "declined", "not_executed", "auth", "not_found"}[k]
}

// Error is a failed provider call. Detail is for logs and holds no request data.
type Error struct {
	Kind      Kind
	Code      string
	Detail    string
	RequestID string
}

func (e *Error) Error() string {
	return fmt.Sprintf("provider: %s: %s %s", e.Kind, e.Code, e.Detail)
}

// KindOf classifies any error; what it cannot read is Unknown.
func KindOf(err error) Kind {
	var e *Error
	if errors.As(err, &e) {
		return e.Kind
	}
	return Unknown
}

// CodeOf is the provider's code, or "unknown".
func CodeOf(err error) string {
	var e *Error
	if errors.As(err, &e) && e.Code != "" {
		return e.Code
	}
	return "unknown"
}

// ErrSignature means a webhook was not signed by the provider, or too long ago.
var ErrSignature = errors.New("provider: webhook signature refused")
