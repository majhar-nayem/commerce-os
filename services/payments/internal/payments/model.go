// Package payments moves money (Part 05 §5.14.6, ADR-003): payment intents, captures, voids and refunds.
//
// Three rules shape it. The provider decides what happened, so every state change follows a reply or a
// retrieve, never a webhook alone (PAY-1). An unknown outcome is never retried under a new key (PAY-2,
// S3). And a request is written down before the provider is called, so a crash loses no money: a worker
// picks the row up and finishes it.
package payments

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/payments/internal/checkout"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/config"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

// Account is a configured provider account with its adapter.
type Account struct {
	config.Account
	Provider provider.Provider
}

// Checkout is what payments asks of checkout (saga S9).
type Checkout interface {
	OrderFor(ctx context.Context, tenantID, checkoutID, correlationID string) (checkout.Order, error)
	PaymentChanged(ctx context.Context, tenantID, checkoutID, correlationID string) error
}

// Service is the payments application service.
type Service struct {
	Store    *store.Store
	Accounts map[string]Account // by provider account ID
	Checkout Checkout
	Webhooks PayloadStore
	Timeout  time.Duration // one provider call
	Log      *slog.Logger
	wake     chan struct{}
}

// New builds the service.
func New(s Service) *Service {
	s.wake = make(chan struct{}, 1)
	return &s
}

// Wake makes the worker look for due work now instead of at its next interval.
func (s *Service) Wake() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Error is a refusal the caller can act on. A status below 500 means nothing happened and nothing will.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func refuse(status int, code, message string) *Error { return &Error{status, code, message} }

var errNotFound = refuse(http.StatusNotFound, "not_found", "no such payment intent")

// unavailable is the answer while the provider's outcome is unknown: the caller retries with its key.
func unavailable(code, message string) *Error {
	return refuse(http.StatusServiceUnavailable, code, message)
}

// Stripe forgets an idempotency key after 24 hours, and the same key would then run again as a new
// request [TO VERIFY per provider]. Past this age a request is only looked up, never sent again.
const keyLife = 20 * time.Hour

// By now a request the provider shows no trace of never happened, and never will: it was last sent
// hours ago, under a key that is no longer valid.
const gone = 24 * time.Hour

// Statuses of payment_intents.
const (
	created           = "created"
	requiresAction    = "requires_action"
	authorised        = "authorised"
	partiallyCaptured = "partially_captured"
	captured          = "captured"
	voided            = "voided"
	failed            = "failed"
	closed            = "closed"
)

// Statuses of captures and refunds.
const (
	requested      = "requested"
	executing      = "executing"
	succeeded      = "succeeded"
	outcomeUnknown = "outcome_unknown"
)

const requesterOrphan = "orphaned_payment"

// Intent is a payment_intents row.
type Intent struct {
	ID, MerchantID, AccountID string
	CheckoutID, OrderID       *string
	Amount                    int64
	Currency, CaptureMethod   string
	Status                    string
	ProviderStatus            *string
	Authorised                int64
	Captured                  int64
	Refunded                  int64
	ProviderIntentID          *string
	FailureCode               *string
	CancelRequestedAt         *time.Time
	CancelReason              *string
	NextCheckAt               *time.Time
	Checks                    int
	CreatedAt                 time.Time
	Version                   int64
}

const intentCols = `id::text, merchant_id::text, provider_account_id::text, checkout_id::text, order_id::text,
	amount_minor, currency, capture_method, status, provider_status, authorised_minor, captured_minor, refunded_minor,
	provider_intent_id, failure_code, cancel_requested_at, cancel_reason, next_check_at, checks, created_at, version`

func scanIntent(row pgx.Row) (Intent, error) {
	var i Intent
	err := row.Scan(&i.ID, &i.MerchantID, &i.AccountID, &i.CheckoutID, &i.OrderID, &i.Amount, &i.Currency,
		&i.CaptureMethod, &i.Status, &i.ProviderStatus, &i.Authorised, &i.Captured, &i.Refunded, &i.ProviderIntentID,
		&i.FailureCode, &i.CancelRequestedAt, &i.CancelReason, &i.NextCheckAt, &i.Checks, &i.CreatedAt, &i.Version)
	return i, err
}

// lockIntent reads the intent and queues every other money decision about it (§8.15).
func lockIntent(ctx context.Context, tx store.Tx, id string) (Intent, error) {
	return oneIntent(tx.QueryRow(ctx, `SELECT `+intentCols+` FROM payment_intents
		WHERE tenant_id = $1::uuid AND id = $2::uuid FOR NO KEY UPDATE`, tx.TenantID, id))
}

func getIntent(ctx context.Context, tx store.Tx, id string) (Intent, error) {
	return oneIntent(tx.QueryRow(ctx, `SELECT `+intentCols+` FROM payment_intents
		WHERE tenant_id = $1::uuid AND id = $2::uuid`, tx.TenantID, id))
}

func oneIntent(row pgx.Row) (Intent, error) {
	i, err := scanIntent(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return i, errNotFound
	}
	return i, err
}

func (i Intent) ended() bool { return i.Status == voided || i.Status == failed || i.Status == closed }

// holdsMoney: the shopper's money is authorised or taken.
func (i Intent) holdsMoney() bool { return i.Status == authorised || i.Captured > 0 }

// settled: the provider will capture nothing more, and what was captured stays until it is refunded.
func (i Intent) settled() bool { return i.Status == captured || i.Status == closed && i.Captured > 0 }

// View is an intent as other services see it.
type View struct {
	ID       string `json:"id"`
	Status   string `json:"status"`
	Currency string `json:"currency"`
	// AmountMinor is what the shopper paid or is asked to pay. Once money is held it is the amount really
	// held, so a partial authorisation never passes for the whole price (INV-CK-2).
	AmountMinor     string  `json:"amount_minor"`
	AuthorisedMinor string  `json:"authorised_minor"`
	CapturedMinor   string  `json:"captured_minor"`
	RefundedMinor   string  `json:"refunded_minor"`
	CheckoutID      *string `json:"checkout_id"`
	OrderID         *string `json:"order_id"`
	FailureCode     *string `json:"failure_code"`
	// ClientSecretRef is only in the reply to create. It is never stored or logged (INV-PAY-3).
	ClientSecretRef string `json:"client_secret_ref,omitempty"`
}

// view translates the intent. returned says the captured money of a cancelled payment is on its way back
// (or already is), so nothing of the payment stands.
func view(i Intent, returned bool) View {
	v := View{ID: i.ID, Currency: i.Currency, AmountMinor: minor(i.Amount), AuthorisedMinor: minor(i.Authorised),
		CapturedMinor: minor(i.Captured), RefundedMinor: minor(i.Refunded), CheckoutID: i.CheckoutID, OrderID: i.OrderID,
		FailureCode: i.FailureCode}
	seen := ""
	if i.ProviderStatus != nil {
		seen = *i.ProviderStatus
	}
	switch i.Status {
	case created, requiresAction:
		v.Status = provider.RequiresPaymentMethod
		if seen == provider.Processing || seen == provider.RequiresAction {
			v.Status = seen
		}
	case authorised, partiallyCaptured:
		v.Status = provider.Authorised
		v.AmountMinor = minor(i.Authorised)
	case captured, closed:
		v.Status = provider.Captured
		v.AmountMinor = minor(i.Captured)
		if returned {
			v.Status = provider.Canceled
		}
	case voided:
		v.Status = provider.Canceled
	case failed:
		v.Status = failed
		if seen == provider.Canceled || i.CancelRequestedAt != nil {
			v.Status = provider.Canceled
		}
	}
	return v
}

func minor(n int64) string { return strconv.FormatInt(n, 10) }

// backoff doubles from base with each try, up to limit.
func backoff(tries int, base, limit time.Duration) time.Duration {
	d := base
	for range min(max(tries-1, 0), 30) {
		if d *= 2; d >= limit {
			return limit
		}
	}
	return min(d, limit)
}
