package payments

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

// CreateInput asks for a payment.
type CreateInput struct {
	MerchantID, CheckoutID, Currency string
	Amount                           int64
}

// Create makes a payment intent, once per idempotency key: a repeat returns the same intent, with the
// client secret fetched again from the provider because it is never stored. A refusal is always a 422 and
// means there is no payment; anything else that is not a success is a 503, "ask again with the same key".
func (s *Service) Create(ctx context.Context, tenantID, key string, in CreateInput, correlationID string) (View, error) {
	var i Intent
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		byKey := func() (err error) {
			i, err = scanIntent(tx.QueryRow(ctx, `SELECT `+intentCols+` FROM payment_intents
				WHERE tenant_id = $1::uuid AND idempotency_key = $2`, tenantID, key))
			return err
		}
		err := byKey()
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		acct, err := s.accountFor(ctx, tx, in)
		if err != nil {
			return err
		}
		i, err = scanIntent(tx.QueryRow(ctx, `INSERT INTO payment_intents (tenant_id, merchant_id, provider_account_id,
				checkout_id, idempotency_key, amount_minor, currency, capture_method)
			VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8)
			ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING `+intentCols,
			tenantID, in.MerchantID, acct.AccountID, in.CheckoutID, key, in.Amount, in.Currency, acct.CaptureMethod))
		if errors.Is(err, pgx.ErrNoRows) { // the same request, a moment earlier
			return byKey()
		}
		return err
	})
	if err != nil {
		return View{}, err
	}
	if i.MerchantID != in.MerchantID || deref(i.CheckoutID) != in.CheckoutID || i.Currency != in.Currency || i.Amount != in.Amount {
		return View{}, refuse(http.StatusUnprocessableEntity, "idempotency_key_reused", "this Idempotency-Key created a different payment")
	}
	i, snap, err := s.ensureCreated(ctx, tenantID, i, correlationID)
	if err != nil {
		return View{}, err
	}
	if i.CancelRequestedAt != nil {
		return View{}, refuse(http.StatusUnprocessableEntity, "canceled", "this payment was cancelled")
	}
	v := view(i, false)
	v.ClientSecretRef = snap.ClientSecret
	return v, nil
}

// accountFor picks the merchant's account for the currency: active, configured here, lowest ID first.
func (s *Service) accountFor(ctx context.Context, tx store.Tx, in CreateInput) (Account, error) {
	rows, err := tx.Query(ctx, `SELECT a.id::text FROM replica_provider_accounts a
		  JOIN replica_merchants m ON m.tenant_id = a.tenant_id AND m.id = a.merchant_id AND m.status = 'active'
		 WHERE a.tenant_id = $1::uuid AND a.merchant_id = $2::uuid AND a.status = 'active' AND a.account_kind = 'psp'
		   AND coalesce(a.currency, $3) = $3 ORDER BY a.id`, tx.TenantID, in.MerchantID, in.Currency)
	if err != nil {
		return Account{}, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return Account{}, err
	}
	for _, id := range ids {
		if a, ok := s.Accounts[id]; ok && a.TenantID == tx.TenantID && a.MerchantID == in.MerchantID {
			return a, nil
		}
	}
	return Account{}, refuse(http.StatusUnprocessableEntity, "no_payment_account", "the merchant has no active payment account for this currency")
}

func (s *Service) provider(i Intent) (provider.Provider, error) {
	a, ok := s.Accounts[i.AccountID]
	if !ok {
		s.Log.Error("a payment's provider account is not configured here", "payment_intent_id", i.ID, "account_id", i.AccountID)
		return nil, unavailable("provider_not_configured", "the payment's provider account is not configured")
	}
	return a.Provider, nil
}

// ensureCreated makes sure the provider holds the intent and returns it as it is there now.
func (s *Service) ensureCreated(ctx context.Context, tenantID string, i Intent, correlationID string) (Intent, provider.Intent, error) {
	none := provider.Intent{}
	if i.ProviderIntentID == nil && i.ended() {
		return i, none, refuse(http.StatusUnprocessableEntity, deref(i.FailureCode), "the provider did not create this payment")
	}
	p, err := s.provider(i)
	if err != nil {
		return i, none, err
	}
	var snap provider.Intent
	switch {
	case i.ProviderIntentID != nil:
		snap, err = call(ctx, s, tenantID, i, "retrieve", "", 0, func(ctx context.Context) (provider.Intent, error) {
			return p.RetrieveIntent(ctx, *i.ProviderIntentID)
		})
	case time.Since(i.CreatedAt) > keyLife:
		// Nobody ever received the client secret, so nobody can have paid it.
		return s.failCreation(ctx, tenantID, i, "creation_expired", correlationID)
	default:
		key := "cos:" + i.ID + ":create"
		snap, err = call(ctx, s, tenantID, i, "authorise", key, i.Amount, func(ctx context.Context) (provider.Intent, error) {
			return p.CreateIntent(ctx, key, provider.CreateIntent{IntentRef: i.ID, CheckoutID: deref(i.CheckoutID),
				Currency: i.Currency, Amount: i.Amount, Manual: i.CaptureMethod == "manual"})
		})
		if k := provider.KindOf(err); err != nil && (k == provider.Declined || k == provider.NotFound) {
			return s.failCreation(ctx, tenantID, i, provider.CodeOf(err), correlationID)
		}
	}
	if err != nil {
		return i, none, unavailable("provider_unavailable", "the payment provider did not give an answer; retry with the same key")
	}
	i, err = s.record(ctx, tenantID, i, snap, correlationID)
	return i, snap, err
}

// failCreation ends an intent the provider definitely does not hold.
func (s *Service) failCreation(ctx context.Context, tenantID string, i Intent, why, correlationID string) (Intent, provider.Intent, error) {
	ctx, cancel := afterCall(ctx)
	defer cancel()
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		locked, err := lockIntent(ctx, tx, i.ID)
		if err != nil {
			return err
		}
		if i = locked; i.ended() {
			return nil
		}
		if i.ProviderIntentID != nil { // another request got through meanwhile
			return unavailable("provider_unavailable", "the payment is being created; retry with the same key")
		}
		i, err = scanIntent(tx.QueryRow(ctx, `UPDATE payment_intents SET status = 'failed', failure_code = $3, next_check_at = NULL
			WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING `+intentCols, tenantID, i.ID, code(why)))
		if err != nil {
			return err
		}
		return emit(ctx, tx, i, correlationID, TypeFailed, &paymentsv1.PaymentFailed{Payment: paymentMsg(i), FailureCode: deref(i.FailureCode), Terminal: true})
	})
	if err != nil {
		return i, provider.Intent{}, err
	}
	return i, provider.Intent{}, refuse(http.StatusUnprocessableEntity, deref(i.FailureCode), "the provider did not create this payment")
}

// Get returns an intent. With ask, the provider is asked first, so the answer is authoritative (PAY-1);
// when it cannot be asked the answer is a 503, never the last known status dressed as the current one.
func (s *Service) Get(ctx context.Context, tenantID, merchantID, id string, ask bool, correlationID string) (View, error) {
	i, returned, err := s.load(ctx, tenantID, id)
	if err == nil && merchantID != "" && merchantID != i.MerchantID {
		err = errNotFound
	}
	if err != nil {
		return View{}, err
	}
	if ask && !i.ended() && i.Status != captured && i.ProviderIntentID != nil {
		if i, _, err = s.ensureCreated(ctx, tenantID, i, correlationID); err != nil {
			return View{}, err
		}
	}
	return view(i, returned), nil
}

func (s *Service) load(ctx context.Context, tenantID, id string) (i Intent, returned bool, err error) {
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		if i, err = getIntent(ctx, tx, id); err != nil {
			return err
		}
		returned, err = isReturned(ctx, tx, i)
		return err
	})
	return i, returned, err
}

// isReturned: every captured unit of a cancelled payment is covered by refunds that are done or under
// way, whoever asked for them. One that definitely failed does not count.
func isReturned(ctx context.Context, tx store.Tx, i Intent) (bool, error) {
	if i.CancelRequestedAt == nil || i.Captured == 0 {
		return false, nil
	}
	var owed int64
	err := tx.QueryRow(ctx, `SELECT coalesce(sum(amount_minor), 0) FROM refunds WHERE tenant_id = $1::uuid
		AND payment_intent_id = $2::uuid AND status <> 'failed'`, tx.TenantID, i.ID).Scan(&owed)
	return owed >= i.Captured, err
}

// Cancel undoes a payment for a checkout that ends without an order: it cancels an unpaid intent, voids
// an authorisation, and refunds a capture (S9). The request is recorded first, so it is finished by the
// worker even if this call dies; "canceled" is answered only when nothing of the payment stands.
func (s *Service) Cancel(ctx context.Context, tenantID, id, reason, correlationID string) (View, error) {
	var i Intent
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) (err error) {
		if i, err = lockIntent(ctx, tx, id); err != nil {
			return err
		}
		if i.OrderID != nil {
			return refuse(http.StatusConflict, "order_exists", "an order stands on this payment; it is refunded through the order")
		}
		i, err = requestCancel(ctx, tx, i, reason)
		return err
	})
	if err != nil {
		return View{}, err
	}
	if _, err = s.finishCancel(ctx, tenantID, i, correlationID); err != nil {
		return View{}, err
	}
	i, returned, err := s.load(ctx, tenantID, id)
	return view(i, returned), err
}

func requestCancel(ctx context.Context, tx store.Tx, i Intent, reason string) (Intent, error) {
	if i.ended() && !i.settled() || i.CancelRequestedAt != nil {
		return i, nil
	}
	return scanIntent(tx.QueryRow(ctx, `UPDATE payment_intents SET cancel_requested_at = now(), cancel_reason = $3, checks = 0,
			next_check_at = now() + interval '10 seconds'
		 WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING `+intentCols, tx.TenantID, i.ID, reason))
}

// finishCancel carries out a cancel request as far as the provider lets it. An error means "not yet".
func (s *Service) finishCancel(ctx context.Context, tenantID string, i Intent, correlationID string) (Intent, error) {
	if i.settled() {
		return i, s.returnCapture(ctx, tenantID, i, correlationID)
	}
	if i.ended() {
		return i, nil
	}
	if i.ProviderIntentID == nil {
		// Nobody has the client secret, and Create gives none out once a cancel is requested: whatever the
		// provider may hold cannot be paid.
		i, _, err := s.failCreation(ctx, tenantID, i, "canceled_before_creation", correlationID)
		var refused *Error
		if errors.As(err, &refused) && refused.Status < http.StatusInternalServerError {
			err = nil
		}
		return i, err
	}
	i, _, err := s.ensureCreated(ctx, tenantID, i, correlationID)
	if err != nil {
		return i, err
	}
	if i.settled() {
		return i, s.returnCapture(ctx, tenantID, i, correlationID)
	}
	if i.ended() {
		return i, nil
	}
	p, err := s.provider(i)
	if err != nil {
		return i, err
	}
	var busy bool
	var tries int
	if err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		return tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM captures WHERE tenant_id = $1::uuid AND payment_intent_id = $2::uuid
				AND status IN ('requested', 'executing', 'outcome_unknown')),
			(SELECT count(*) FROM payment_attempts WHERE tenant_id = $1::uuid AND payment_intent_id = $2::uuid
				AND operation = 'void' AND outcome IN ('declined', 'unknown'))`, tenantID, i.ID).Scan(&busy, &tries)
	}); err != nil {
		return i, err
	}
	if busy {
		return i, unavailable("capture_in_progress", "a capture of this payment is in progress")
	}
	// Cancelling twice changes nothing, so every try gets a new key: under the old one the provider would
	// only replay its decline (it cannot cancel a payment it is processing) or its server error.
	key := "cos:" + i.ID + ":cancel:" + strconv.Itoa(tries)
	snap, err := call(ctx, s, tenantID, i, "void", key, 0, func(ctx context.Context) (provider.Intent, error) {
		return p.CancelIntent(ctx, key, *i.ProviderIntentID)
	})
	if err != nil {
		return i, unavailable("provider_unavailable", "the provider has not cancelled the payment yet")
	}
	i, err = s.record(ctx, tenantID, i, snap, correlationID)
	switch {
	case err != nil:
		return i, err
	case i.settled(): // it was captured first
		return i, s.returnCapture(ctx, tenantID, i, correlationID)
	case !i.ended():
		return i, unavailable("provider_unavailable", "the provider has not cancelled the payment yet")
	}
	return i, nil
}

// returnCapture owes the shopper everything captured and not already being refunded, then tries to pay it
// back at once. The refund worker finishes what this does not.
func (s *Service) returnCapture(ctx context.Context, tenantID string, i Intent, correlationID string) error {
	if i.OrderID != nil { // the order decides what goes back, and asks for a refund
		s.Log.Warn("a payment was captured before it was voided; its order must refund it", "payment_intent_id", i.ID)
		return nil
	}
	refundID := ""
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		i, err := lockIntent(ctx, tx, i.ID)
		if err != nil {
			return err
		}
		var live int64
		var tried, declined bool
		if err := tx.QueryRow(ctx, `SELECT coalesce(sum(amount_minor) FILTER (WHERE status <> 'failed'), 0),
				coalesce(bool_or(requester = $3), false), coalesce(bool_or(requester = $3 AND status = 'failed'), false)
			  FROM refunds WHERE tenant_id = $1::uuid AND payment_intent_id = $2::uuid`, tenantID, i.ID, requesterOrphan).Scan(&live, &tried, &declined); err != nil {
			return err
		}
		if i.OrderID != nil || declined || live >= i.Captured {
			return nil // a refund the provider declined is not repeated: it needs a person (refund.failed says so)
		}
		source := i.ID
		if tried { // the first covered the rest of a refund that has failed since; this one covers that
			source = uuid.NewString()
		}
		return tx.QueryRow(ctx, `INSERT INTO refunds (tenant_id, merchant_id, payment_intent_id, requester, source_id,
				provider_idempotency_key, amount_minor, currency, reason_code, next_attempt_at)
			VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $7::uuid, $8, $5, $6, $4, now())
			RETURNING id::text`, tenantID, i.MerchantID, i.ID, requesterOrphan, i.Captured-live, i.Currency,
			source, "cos:refund:"+requesterOrphan+":"+source+":1").Scan(&refundID)
	})
	if err != nil || refundID == "" {
		return err
	}
	if err := s.driveRefund(ctx, tenantID, refundID, correlationID); err != nil {
		s.Log.Warn("the refund of an orphaned payment will be retried", "refund_id", refundID, "error", err)
	}
	return nil
}

// linkOrder records which order the payment belongs to, once.
func linkOrder(ctx context.Context, tx store.Tx, i Intent, orderID string) (Intent, error) {
	switch {
	case orderID == "" || i.OrderID != nil && *i.OrderID == orderID:
		return i, nil
	case i.OrderID != nil:
		return i, refuse(http.StatusConflict, "order_mismatch", "the payment belongs to another order")
	}
	return scanIntent(tx.QueryRow(ctx, `UPDATE payment_intents SET order_id = $3::uuid
		WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING `+intentCols, tx.TenantID, i.ID, orderID))
}
