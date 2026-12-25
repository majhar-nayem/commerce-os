package payments

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

// step is one move along payment_status_transitions.
type step struct {
	status               string
	authorised, captured int64
}

// plan lists the moves that bring the intent to what the provider reports. Nobody may have looked for a
// while, so it can take several: an intent last seen `created` may since have been authorised and partly
// captured. A snapshot older than what is recorded plans nothing, because the graph only runs forward.
func plan(i Intent, s provider.Intent) []step {
	if i.ended() {
		return nil
	}
	fresh := i.Status == created || i.Status == requiresAction
	var steps []step
	add := func(status string, a, c int64) { steps = append(steps, step{status, a, c}) }
	switch s.Status {
	case provider.RequiresAction:
		if i.Status == created {
			add(requiresAction, 0, 0)
		}
	case provider.Authorised:
		a := max(i.Authorised, min(s.Capturable+s.Received, i.Amount))
		if a <= 0 {
			return nil
		}
		if fresh {
			add(authorised, a, 0)
		}
		if c := min(s.Received, i.Amount); c > i.Captured {
			if c == i.Amount {
				add(captured, a, c)
			} else {
				add(partiallyCaptured, a, c)
			}
		}
	case provider.Captured:
		c := min(s.Received, i.Amount)
		a := max(i.Authorised, c)
		switch {
		case c <= 0 || i.Status == captured:
		case c == i.Amount:
			add(captured, a, c)
		default: // part was taken and the rest released: nothing more will come
			if fresh {
				add(authorised, a, 0)
			}
			if c > i.Captured {
				add(partiallyCaptured, a, c)
			}
			if c >= i.Captured {
				add(closed, a, max(c, i.Captured))
			}
		}
	case provider.Canceled:
		switch {
		case fresh:
			add(failed, 0, 0)
		case i.Status == authorised && s.Expired:
			add(failed, i.Authorised, 0)
		case i.Status == authorised:
			add(voided, i.Authorised, 0)
		case i.Status == partiallyCaptured:
			add(closed, i.Authorised, i.Captured)
		}
	}
	return steps
}

// apply brings a locked intent to the provider's snapshot, announcing every move in the same
// transaction. asked is the intent as it was when the provider was asked.
func (s *Service) apply(ctx context.Context, tx store.Tx, i, asked Intent, snap provider.Intent, correlationID string) (Intent, error) {
	if snap.IntentRef != i.ID || snap.Currency != i.Currency || snap.Amount != i.Amount ||
		i.ProviderIntentID != nil && *i.ProviderIntentID != snap.ID {
		return i, fmt.Errorf("payments: the provider's object %s does not match payment intent %s", snap.ID, i.ID)
	}
	if i.ended() {
		return i, nil
	}
	// Another answer was recorded while the provider was asked, so this one may be older. It may still move
	// the payment forward; it may not overwrite the shopper-facing status.
	newer := i.Status != asked.Status || i.Captured != asked.Captured ||
		deref(i.ProviderStatus) != deref(asked.ProviderStatus) || deref(i.FailureCode) != deref(asked.FailureCode)
	if newer && i.ProviderIntentID != nil && len(plan(i, snap)) == 0 {
		return i, nil
	}
	before := i
	declined := snap.FailureCode != "" && snap.Status == provider.RequiresPaymentMethod &&
		(deref(i.FailureCode) != snap.FailureCode || deref(i.ProviderStatus) != snap.Status)
	i, err := scanIntent(tx.QueryRow(ctx, `UPDATE payment_intents
		   SET provider_intent_id = $3, provider_status = $4, failure_code = coalesce($5, failure_code)
		 WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING `+intentCols,
		tx.TenantID, i.ID, snap.ID, snap.Status, code(snap.FailureCode)))
	if err != nil {
		return i, err
	}
	if before.ProviderIntentID == nil {
		if err := emit(ctx, tx, i, correlationID, TypeIntentCreated, &paymentsv1.PaymentIntentCreated{Payment: paymentMsg(i)}); err != nil {
			return i, err
		}
	}
	if declined {
		if err := emit(ctx, tx, i, correlationID, TypeFailed, &paymentsv1.PaymentFailed{Payment: paymentMsg(i), FailureCode: deref(i.FailureCode)}); err != nil {
			return i, err
		}
	}
	for _, st := range plan(i, snap) {
		if i, err = s.move(ctx, tx, i, st, snap, correlationID); err != nil {
			return i, err
		}
	}
	return i, nil
}

func (s *Service) move(ctx context.Context, tx store.Tx, was Intent, st step, snap provider.Intent, correlationID string) (Intent, error) {
	why := ""
	if st.status == failed {
		if why = "canceled"; snap.Expired {
			why = "authorisation_expired"
		}
	}
	// Money that just became held is looked at again soon: its checkout may have ended meanwhile (S9).
	i, err := scanIntent(tx.QueryRow(ctx, `UPDATE payment_intents
		   SET status = $3, authorised_minor = $4, captured_minor = $5, failure_code = coalesce($6, failure_code),
		       checks = 0, next_check_at = now() + interval '10 seconds'
		 WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING `+intentCols,
		tx.TenantID, was.ID, st.status, st.authorised, st.captured, code(why)))
	if err != nil {
		return i, err
	}
	switch st.status {
	case requiresAction:
		return i, emit(ctx, tx, i, correlationID, TypeActionRequired, &paymentsv1.PaymentActionRequired{Payment: paymentMsg(i)})
	case authorised:
		return i, emit(ctx, tx, i, correlationID, TypeAuthorised, &paymentsv1.PaymentAuthorised{Payment: paymentMsg(i)})
	case failed:
		return i, emit(ctx, tx, i, correlationID, TypeFailed, &paymentsv1.PaymentFailed{Payment: paymentMsg(i), FailureCode: why, Terminal: true})
	case voided, closed:
		reason := deref(i.CancelReason)
		switch {
		case reason != "":
		case snap.Status == provider.Captured:
			reason = "final_capture"
		case snap.Expired:
			reason = "authorisation_expired"
		default:
			reason = "canceled_at_provider"
		}
		return i, emit(ctx, tx, i, correlationID, TypeVoided, &paymentsv1.PaymentVoided{Payment: paymentMsg(i), ReasonCode: reason})
	case captured, partiallyCaptured:
		amount := st.captured - was.Captured
		c, err := s.settleCapture(ctx, tx, i.ID, amount)
		if err != nil {
			return i, err
		}
		return i, emit(ctx, tx, i, correlationID, TypeCaptured, capturedMsg(i, amount, c))
	}
	return i, nil
}

// settleCapture finishes the one capture in flight when the provider's captured total grew by exactly
// its amount. Any other growth is money captured at the provider directly, or automatically: nil.
func (s *Service) settleCapture(ctx context.Context, tx store.Tx, intentID string, amount int64) (*Request, error) {
	c, err := scanCapture(tx.QueryRow(ctx, `UPDATE captures SET status = 'succeeded', last_error_code = NULL
		 WHERE tenant_id = $1::uuid AND payment_intent_id = $2::uuid AND status IN ('executing', 'outcome_unknown')
		   AND amount_minor = $3 RETURNING `+captureCols, tx.TenantID, intentID, amount))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err == nil {
		err = nextCapture(ctx, tx, intentID)
	}
	return &c, err
}

// nextCapture makes captures that waited for the one in flight due now.
func nextCapture(ctx context.Context, tx store.Tx, intentID string) error {
	_, err := tx.Exec(ctx, `UPDATE captures SET next_attempt_at = now()
		 WHERE tenant_id = $1::uuid AND payment_intent_id = $2::uuid AND status = 'requested'`, tx.TenantID, intentID)
	return err
}

// record applies a provider reply in its own transaction. It ignores the caller's cancellation: once the
// provider answered, its answer must reach the database.
func (s *Service) record(ctx context.Context, tenantID string, i Intent, snap provider.Intent, correlationID string) (Intent, error) {
	ctx, cancel := afterCall(ctx)
	defer cancel()
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		locked, err := lockIntent(ctx, tx, i.ID)
		if err != nil {
			return err
		}
		i, err = s.apply(ctx, tx, locked, i, snap, correlationID)
		return err
	})
	return i, err
}

func afterCall(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
}

var outcomes = map[provider.Kind]string{provider.Unknown: "unknown", provider.Declined: "declined",
	provider.NotFound: "declined", provider.NotExecuted: "error", provider.Auth: "error"}

// call makes one provider call under the service's deadline and appends it to the call log.
func call[T any](ctx context.Context, s *Service, tenantID string, i Intent, op, key string, amount int64,
	fn func(context.Context) (T, error)) (T, error) {
	cctx, cancel := context.WithTimeout(ctx, s.Timeout)
	start := time.Now()
	out, err := fn(cctx)
	cancel()
	outcome, reason, requestID := "succeeded", "", ""
	if err != nil {
		kind := provider.KindOf(err)
		outcome, reason = outcomes[kind], provider.CodeOf(err)
		var e *provider.Error
		if errors.As(err, &e) {
			requestID = e.RequestID
		}
		if kind == provider.Auth {
			s.Log.Error("the provider refused this account's credentials", "account_id", i.AccountID, "operation", op)
		}
		s.Log.Warn("provider call did not succeed", "payment_intent_id", i.ID, "operation", op, "outcome", outcome,
			"code", reason, "provider_request_id", requestID)
	}
	lctx, done := afterCall(ctx)
	defer done()
	if lerr := s.Store.InTenant(lctx, tenantID, func(tx store.Tx) error {
		_, err := tx.Exec(lctx, `INSERT INTO payment_attempts (tenant_id, payment_intent_id, operation, provider_idempotency_key,
				amount_minor, outcome, provider_request_id, error_code, latency_ms)
			VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9)`,
			tenantID, i.ID, op, null(key), nullInt(amount), outcome, null(requestID), code(reason), time.Since(start).Milliseconds())
		return err
	}); lerr != nil {
		// The call happened and its result is still acted on below; only its log line is missing.
		s.Log.Error("a provider call could not be logged", "payment_intent_id", i.ID, "operation", op, "outcome", outcome,
			"sqlstate", store.SQLState(lerr))
	}
	return out, err
}

func null(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func nullInt(n int64) *int64 {
	if n == 0 {
		return nil
	}
	return &n
}

// code bounds a provider's code before it is stored.
func code(s string) *string {
	if len(s) > maxFailureCodeLength {
		s = s[:maxFailureCodeLength]
	}
	return null(s)
}
