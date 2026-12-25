package payments

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

const (
	workBatch = 50
	workers   = 8
	// An intent nobody paid within this time is cancelled, so an old browser tab cannot pay it.
	abandonAfter = 48 * time.Hour
)

// Run drives due work until ctx ends. Several instances may run: a claim gives each row to one of them,
// and a row whose worker died is claimed again when its time comes round.
func (s *Service) Run(ctx context.Context, every time.Duration) {
	for ctx.Err() == nil {
		n := s.Pass(ctx)
		if n >= workBatch {
			continue
		}
		t := time.NewTimer(every + rand.N(every/4+1))
		select {
		case <-ctx.Done():
		case <-s.wake:
		case <-t.C:
		}
		t.Stop()
	}
}

// Pass drives everything due now, a few rows at a time, and returns the longest list it saw. Accounts
// share the slots, so a slow provider slows every account down, by at most its timeout per row [OPEN: a
// breaker per account].
func (s *Service) Pass(ctx context.Context) int {
	most := 0
	slots := make(chan struct{}, workers)
	var wg sync.WaitGroup
	for _, kind := range []string{store.WorkRefund, store.WorkCapture, store.WorkIntent} {
		due, err := s.Store.Due(ctx, kind, workBatch)
		if err != nil {
			if ctx.Err() == nil {
				s.Log.Warn("looking for due work failed", "kind", kind, "error", err)
			}
			continue
		}
		most = max(most, len(due))
		for _, w := range due {
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				wg.Wait()
				return 0
			}
			wg.Go(func() {
				defer func() { <-slots }()
				if err := s.drive(ctx, w); err != nil && ctx.Err() == nil {
					s.Log.Warn("due work not finished", "kind", w.Kind, "id", w.ID, "error", err, "sqlstate", store.SQLState(err))
				}
			})
		}
	}
	wg.Wait()
	return most
}

func (s *Service) drive(ctx context.Context, w store.Work) error {
	correlationID := uuid.NewString()
	switch w.Kind {
	case store.WorkCapture:
		return s.driveCapture(ctx, w.TenantID, w.ID, correlationID)
	case store.WorkRefund:
		return s.driveRefund(ctx, w.TenantID, w.ID, correlationID)
	}
	return s.driveIntent(ctx, w.TenantID, w.ID, correlationID)
}

// driveIntent moves one intent on: finish a cancel, or ask the provider where it stands; tell checkout
// when that changed; and return money whose checkout ended without an order (S9).
func (s *Service) driveIntent(ctx context.Context, tenantID, id, correlationID string) error {
	var i Intent
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) (err error) {
		i, err = scanIntent(tx.QueryRow(ctx, `UPDATE payment_intents SET next_check_at = now() + $3::interval, checks = checks + 1
			 WHERE tenant_id = $1::uuid AND id = $2::uuid AND next_check_at <= now() RETURNING `+intentCols, tenantID, id, claimFor.String()))
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	claimed := i
	i, err = s.advance(ctx, tenantID, i, correlationID)
	if i.Status != claimed.Status && i.CheckoutID != nil && i.OrderID == nil && i.CancelRequestedAt == nil {
		// A nudge only: checkout asks for the status itself, and polls anyway if this is lost.
		if nerr := s.Checkout.PaymentChanged(ctx, tenantID, *i.CheckoutID, correlationID); nerr != nil {
			s.Log.Warn("checkout was not told of a payment change; it will poll", "checkout_id", *i.CheckoutID, "error", nerr)
		}
	}
	// If anything touched the schedule meanwhile (a webhook, a status change), that newer time stands.
	wctx, cancel := afterCall(ctx)
	defer cancel()
	serr := s.Store.InTenant(wctx, tenantID, func(tx store.Tx) error {
		_, err := tx.Exec(wctx, `UPDATE payment_intents SET next_check_at = now() + $4::interval
			 WHERE tenant_id = $1::uuid AND id = $2::uuid AND next_check_at = $3`, tenantID, claimed.ID, claimed.NextCheckAt, nextCheck(i, err != nil))
		return err
	})
	return errors.Join(err, serr)
}

func (s *Service) advance(ctx context.Context, tenantID string, i Intent, correlationID string) (Intent, error) {
	var err error
	waiting := i.Status == created || i.Status == requiresAction
	if waiting && i.CancelRequestedAt == nil && i.OrderID == nil && time.Since(i.CreatedAt) > abandonAfter {
		if err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
			now, err := lockIntent(ctx, tx, i.ID)
			if err != nil {
				return err
			}
			if i = now; i.Status == created || i.Status == requiresAction { // still nobody paid
				i, err = requestCancel(ctx, tx, i, "abandoned")
			}
			return err
		}); err != nil {
			return i, err
		}
	}
	if i.CancelRequestedAt != nil {
		return s.finishCancel(ctx, tenantID, i, correlationID)
	}
	if !i.ended() && i.Status != captured {
		if i.ProviderIntentID == nil && time.Since(i.CreatedAt) < keyLife {
			return i, nil // checkout repeats the creation, or cancels it
		}
		if i, _, err = s.ensureCreated(ctx, tenantID, i, correlationID); err != nil {
			var refused *Error
			if errors.As(err, &refused) && refused.Status < 500 {
				err = nil // it ended: nothing was created
			}
			return i, err
		}
	}
	if i.holdsMoney() && i.CheckoutID != nil && i.OrderID == nil {
		return s.checkOrphan(ctx, tenantID, i, correlationID)
	}
	return i, nil
}

// checkOrphan asks checkout whether an order stands on this money (S9). Only "none, and none will come"
// sends it back; a checkout still at work, unreachable or unknown leaves the money where it is.
func (s *Service) checkOrphan(ctx context.Context, tenantID string, i Intent, correlationID string) (Intent, error) {
	o, err := s.Checkout.OrderFor(ctx, tenantID, *i.CheckoutID, correlationID)
	if err != nil {
		return i, err
	}
	if o.OrderID == "" && !o.Final {
		return i, nil
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		if i, err = lockIntent(ctx, tx, i.ID); err != nil {
			return err
		}
		if o.OrderID != "" {
			i, err = linkOrder(ctx, tx, i, o.OrderID)
			return err
		}
		if i.OrderID != nil || i.CancelRequestedAt != nil || !i.holdsMoney() {
			return nil
		}
		if i, err = requestCancel(ctx, tx, i, requesterOrphan); err != nil {
			return err
		}
		return emit(ctx, tx, i, correlationID, TypeOrphaned, &paymentsv1.PaymentOrphaned{Payment: paymentMsg(i)})
	})
	if err != nil || i.CancelRequestedAt == nil {
		return i, err
	}
	s.Log.Warn("returning money whose checkout ended without an order", "payment_intent_id", i.ID, "checkout_id", *i.CheckoutID)
	return s.finishCancel(ctx, tenantID, i, correlationID)
}

// nextCheck is when to look at the intent again; nil is never. Tries grow the wait, a change resets them.
func nextCheck(i Intent, unfinished bool) *string {
	in := func(d time.Duration) *string { s := d.String(); return &s }
	switch {
	case unfinished:
		return in(backoff(i.Checks, 5*time.Second, 10*time.Minute))
	case i.ended() && !i.settled(), i.settled() && (i.OrderID != nil || i.CheckoutID == nil || i.CancelRequestedAt != nil && i.Refunded >= i.Captured):
		return nil
	case i.settled() && i.CancelRequestedAt != nil: // until the money is really back
		return in(backoff(i.Checks, time.Minute, 6*time.Hour))
	case i.Status == created || i.Status == requiresAction:
		return in(backoff(i.Checks, 30*time.Second, time.Hour))
	case i.CheckoutID != nil && i.OrderID == nil:
		return in(backoff(i.Checks, 10*time.Second, 10*time.Minute))
	}
	return in(6 * time.Hour) // authorised for an order: watch for the authorisation expiring
}
