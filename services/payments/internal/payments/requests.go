package payments

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/provider"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

// Request is a captures or refunds row: one business decision, tried once per attempt number.
type Request struct {
	ID, IntentID, Requester, SourceID string
	Attempt                           int
	Key                               string
	Amount                            int64
	Currency                          string
	Final                             bool   // captures
	Reason                            string // refunds
	ProviderRefundID                  *string
	Status                            string
	Tries                             int        // provider rounds so far
	SentAt                            *time.Time // when the provider may first have received it
	Announced                         bool       // outcome_unknown was published
	ErrorCode                         *string
}

const captureCols = `id::text, payment_intent_id::text, requester, source_id::text, attempt, provider_idempotency_key,
	amount_minor, currency, final, status, attempts, first_sent_at, unknown_announced_at IS NOT NULL, last_error_code`

func scanCapture(row pgx.Row) (Request, error) {
	var c Request
	err := row.Scan(&c.ID, &c.IntentID, &c.Requester, &c.SourceID, &c.Attempt, &c.Key, &c.Amount, &c.Currency, &c.Final,
		&c.Status, &c.Tries, &c.SentAt, &c.Announced, &c.ErrorCode)
	return c, err
}

const refundCols = `id::text, payment_intent_id::text, requester, source_id::text, attempt, provider_idempotency_key,
	amount_minor, currency, reason_code, provider_refund_id, status, attempts, first_sent_at, unknown_announced_at IS NOT NULL,
	last_error_code`

func scanRefund(row pgx.Row) (Request, error) {
	var r Request
	err := row.Scan(&r.ID, &r.IntentID, &r.Requester, &r.SourceID, &r.Attempt, &r.Key, &r.Amount, &r.Currency, &r.Reason,
		&r.ProviderRefundID, &r.Status, &r.Tries, &r.SentAt, &r.Announced, &r.ErrorCode)
	return r, err
}

// RequestView is a capture or refund as other services see it.
type RequestView struct {
	ID              string  `json:"id"`
	PaymentIntentID string  `json:"payment_intent_id"`
	Requester       string  `json:"requester"`
	SourceID        string  `json:"source_id"`
	Attempt         int     `json:"attempt"`
	AmountMinor     string  `json:"amount_minor"`
	Currency        string  `json:"currency"`
	Status          string  `json:"status"`
	FailureCode     *string `json:"failure_code"`
}

func (r Request) view() RequestView {
	return RequestView{ID: r.ID, PaymentIntentID: r.IntentID, Requester: r.Requester, SourceID: r.SourceID, Attempt: r.Attempt,
		AmountMinor: minor(r.Amount), Currency: r.Currency, Status: r.Status, FailureCode: r.ErrorCode}
}

// Ask is a request to capture or refund.
type Ask struct {
	Requester  string // the calling service
	MerchantID string // when set, must own the payment
	IntentID   string
	SourceID   string
	Attempt    int
	Amount     int64
	Currency   string
	Reason     string
	Final      bool
	OrderID    string
	// CorrelationID ties the audit entry to the request.
	CorrelationID string
}

var currencyCode = regexp.MustCompile(`^[A-Z]{3}$`)

// check validates and normalises what the caller sent, before anything touches the database.
func (a *Ask) check() error {
	for _, id := range []struct {
		name     string
		value    *string
		optional bool
	}{{"payment_intent_id", &a.IntentID, false}, {"source_id", &a.SourceID, false}, {"order_id", &a.OrderID, true}} {
		if *id.value == "" && id.optional {
			continue
		}
		u, err := uuid.Parse(*id.value)
		if err != nil || len(*id.value) != 36 {
			return refuse(http.StatusBadRequest, "invalid_request", id.name+" must be a UUID")
		}
		*id.value = u.String()
	}
	switch {
	case a.Attempt < 1 || a.Attempt > 100:
		return refuse(http.StatusBadRequest, "invalid_request", "attempt must be from 1 to 100")
	case a.Amount < 1:
		return refuse(http.StatusBadRequest, "invalid_request", "amount_minor must be positive")
	case !currencyCode.MatchString(a.Currency):
		return refuse(http.StatusBadRequest, "invalid_request", "currency must be an ISO 4217 code")
	}
	return nil
}

var reasonCode = regexp.MustCompile(`^[a-z][a-z0-9_.]{0,63}$`)

// CheckReason accepts a machine-readable reason: free text could carry personal data into events.
func CheckReason(r string) error {
	if !reasonCode.MatchString(r) {
		return refuse(http.StatusBadRequest, "invalid_request", "the reason must be a lower_case code of at most 64 characters")
	}
	return nil
}

// kind is what differs between the two tables.
type kind struct {
	table, cols, name string
	scan              func(pgx.Row) (Request, error)
}

var (
	captures = kind{"captures", captureCols, "capture", scanCapture}
	refunds  = kind{"refunds", refundCols, "refund", scanRefund}
)

// admit applies the rules both requests share under the intent's lock: the same decision and attempt
// replays, and a later attempt is possible only after the last one definitely failed (S3).
func admit(ctx context.Context, tx store.Tx, k kind, a Ask) (i Intent, replay *Request, err error) {
	if i, err = lockIntent(ctx, tx, a.IntentID); err != nil {
		return i, nil, err
	}
	if a.MerchantID != "" && a.MerchantID != i.MerchantID {
		return i, nil, errNotFound
	}
	if i, err = linkOrder(ctx, tx, i, a.OrderID); err != nil {
		return i, nil, err
	}
	rows, err := tx.Query(ctx, `SELECT `+k.cols+` FROM `+k.table+`
		WHERE tenant_id = $1::uuid AND requester = $2 AND source_id = $3::uuid ORDER BY attempt`, tx.TenantID, a.Requester, a.SourceID)
	if err != nil {
		return i, nil, err
	}
	all, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Request, error) { return k.scan(r) })
	if err != nil {
		return i, nil, err
	}
	for _, r := range all {
		if r.Attempt == a.Attempt {
			if r.IntentID != a.IntentID || r.Amount != a.Amount || r.Currency != a.Currency || r.Final != a.Final {
				return i, nil, refuse(http.StatusConflict, "source_reused", "this source and attempt asked for something else")
			}
			return i, &r, nil
		}
	}
	if len(all) > 0 && all[len(all)-1].Status != failed {
		return i, nil, refuse(http.StatusConflict, k.name+"_in_progress", "the last attempt has not definitely failed")
	}
	// The requester numbers its attempts, and one refused here left no row: a gap is normal, going back is not.
	if n := len(all); n > 0 && a.Attempt < all[n-1].Attempt {
		return i, nil, refuse(http.StatusConflict, "attempt_out_of_order", "attempt "+strconv.Itoa(all[n-1].Attempt)+" was already made")
	}
	if a.Currency != i.Currency {
		return i, nil, refuse(http.StatusUnprocessableEntity, "currency_mismatch", "the payment is in another currency")
	}
	return i, nil, nil
}

func (a Ask) key(k kind) string {
	return "cos:" + k.name + ":" + a.Requester + ":" + a.SourceID + ":" + strconv.Itoa(a.Attempt)
}

// RequestRefund records a refund; the worker carries it out. The answer to a repeat is the refund as it
// stands now.
func (s *Service) RequestRefund(ctx context.Context, tenantID string, a Ask) (RequestView, error) {
	var out Request
	if err := errors.Join(a.check(), CheckReason(a.Reason)); err != nil {
		return RequestView{}, err
	}
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		i, replay, err := admit(ctx, tx, refunds, a)
		if err != nil {
			return err
		}
		if replay != nil {
			out = *replay
			return nil
		}
		var live int64
		if err := tx.QueryRow(ctx, `SELECT coalesce(sum(amount_minor), 0) FROM refunds
			WHERE tenant_id = $1::uuid AND payment_intent_id = $2::uuid AND status <> 'failed'`, tenantID, i.ID).Scan(&live); err != nil {
			return err
		}
		if a.Amount > i.Captured-live { // the deferred trigger decides again at commit (INV-PAY-1)
			return refuse(http.StatusUnprocessableEntity, "exceeds_captured", "more than what is captured and not already being refunded")
		}
		out, err = scanRefund(tx.QueryRow(ctx, `INSERT INTO refunds (tenant_id, merchant_id, payment_intent_id, requester, source_id,
				attempt, provider_idempotency_key, amount_minor, currency, reason_code, next_attempt_at)
			VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7, $8, $9, $10, now()) RETURNING `+refundCols,
			tenantID, i.MerchantID, i.ID, a.Requester, a.SourceID, a.Attempt, a.key(refunds), a.Amount, a.Currency, a.Reason))
		if err != nil {
			return err
		}
		return auditRequest(ctx, tx, refunds, i, a, out)
	})
	if err == nil {
		s.Wake()
	}
	return out.view(), err
}

// RequestCapture records a capture of part of an authorisation; the worker carries it out (S7).
func (s *Service) RequestCapture(ctx context.Context, tenantID string, a Ask) (RequestView, error) {
	var out Request
	if err := a.check(); err != nil {
		return RequestView{}, err
	}
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		i, replay, err := admit(ctx, tx, captures, a)
		if err != nil {
			return err
		}
		if replay != nil {
			out = *replay
			return nil
		}
		if i.CaptureMethod != "manual" || i.Status != authorised && i.Status != partiallyCaptured || i.CancelRequestedAt != nil {
			return refuse(http.StatusConflict, "not_capturable", "the payment has nothing left to capture")
		}
		if a.Amount > i.Authorised { // the trigger also counts what is being captured
			return refuse(http.StatusUnprocessableEntity, "exceeds_authorised", "more than what is authorised")
		}
		out, err = scanCapture(tx.QueryRow(ctx, `INSERT INTO captures (tenant_id, merchant_id, payment_intent_id, requester, source_id,
				attempt, provider_idempotency_key, amount_minor, currency, final)
			VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7, $8, $9, $10) RETURNING `+captureCols,
			tenantID, i.MerchantID, i.ID, a.Requester, a.SourceID, a.Attempt, a.key(captures), a.Amount, a.Currency, a.Final))
		if store.SQLState(err) == "23514" { // captures_within_authorised
			return refuse(http.StatusUnprocessableEntity, "exceeds_authorised", "more than what is authorised and not already being captured")
		}
		if err != nil {
			return err
		}
		return auditRequest(ctx, tx, captures, i, a, out)
	})
	if err == nil {
		s.Wake()
	}
	return out.view(), err
}

// RequestVoid releases what is authorised and not captured, for a cancelled order (S5).
func (s *Service) RequestVoid(ctx context.Context, tenantID string, a Ask) (View, error) {
	// A void has no amount, source or attempt of its own: the payment is the decision.
	a.SourceID, a.Attempt, a.Amount, a.Currency = a.IntentID, 1, 1, "XXX"
	if err := errors.Join(a.check(), CheckReason(a.Reason)); err != nil {
		return View{}, err
	}
	var i Intent
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) (err error) {
		if i, err = lockIntent(ctx, tx, a.IntentID); err != nil {
			return err
		}
		if a.MerchantID != "" && a.MerchantID != i.MerchantID {
			return errNotFound
		}
		if i, err = linkOrder(ctx, tx, i, a.OrderID); err != nil {
			return err
		}
		switch i.Status {
		case voided, failed:
			return nil
		case captured, closed:
			return refuse(http.StatusConflict, "already_captured", "captured money is returned with a refund")
		}
		if i.OrderID == nil { // a payment without an order is cancelled, and refunded, by Cancel
			return refuse(http.StatusConflict, "no_order", "name the order this payment belongs to")
		}
		if i.CancelRequestedAt == nil { // asked again, nothing changes
			if err := audit(ctx, tx, i, a, "payment_intent.void_requested", "payment_intent", i.ID, map[string]any{"order_id": i.OrderID,
				"reason_code": a.Reason, "authorised_minor": minor(i.Authorised), "captured_minor": minor(i.Captured), "currency": i.Currency}); err != nil {
				return err
			}
		}
		if i, err = requestCancel(ctx, tx, i, a.Reason); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE payment_intents SET next_check_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, tenantID, i.ID)
		return err
	})
	if err == nil {
		s.Wake()
	}
	return view(i, false), err
}

// ------------------------------------------------------------------ carrying requests out

const (
	claimFor      = time.Minute // how long a claimed row is left alone; the provider call is far shorter
	announceAfter = 8           // provider rounds before "nobody knows" goes to a person (S3)
)

// claim takes a due request for this worker. nil: someone else has it, it is finished, or (captures) the
// intent already has one in flight.
func (s *Service) claim(ctx context.Context, tenantID string, k kind, id string) (i Intent, r *Request, err error) {
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		got, err := k.scan(tx.QueryRow(ctx, `UPDATE `+k.table+`
			   SET status = CASE status WHEN 'requested' THEN 'executing' ELSE status END, attempts = attempts + 1,
			       next_attempt_at = now() + $3::interval
			 WHERE tenant_id = $1::uuid AND id = $2::uuid AND status IN ('requested', 'executing', 'outcome_unknown')
			   AND next_attempt_at <= now() RETURNING `+k.cols, tenantID, id, claimFor.String()))
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		r = &got
		i, err = getIntent(ctx, tx, got.IntentID)
		return err
	})
	if store.Constraint(err) == "captures_one_in_flight" { // nextCapture wakes this one when that one is done
		err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
			_, err := tx.Exec(ctx, `UPDATE captures SET next_attempt_at = now() + interval '5 minutes'
				WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'requested'`, tenantID, id)
			return err
		})
		return i, nil, err
	}
	return i, r, err
}

var errSuperseded = errors.New("this worker's claim lapsed and another took the request")

// markSent records, before a request first goes out, that the provider may have it from now on. After
// that it is looked up before it is sent again, even if this process dies in between. A worker whose claim
// lapsed cannot mark, so it does not send.
func (s *Service) markSent(ctx context.Context, tenantID string, k kind, r Request) error {
	if r.SentAt != nil {
		return nil
	}
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE `+k.table+` SET first_sent_at = now()
			WHERE tenant_id = $1::uuid AND id = $2::uuid AND first_sent_at IS NULL AND attempts = $3`, tenantID, r.ID, r.Tries)
		if err == nil && tag.RowsAffected() == 0 {
			err = errSuperseded
		}
		return err
	})
	if err != nil {
		s.Log.Error("a request was not sent: it could not be marked first", "id", r.ID, "error", err)
		return &provider.Error{Kind: provider.NotExecuted, Code: "not_sent"}
	}
	return nil
}

// neverSent takes the mark back when the first send was definitely not executed: a refund held up for
// days by a refused key can still go out. Only while nobody has claimed it since: they may have sent it.
func neverSent(ctx context.Context, tx store.Tx, k kind, before Request) error {
	if before.SentAt != nil {
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE `+k.table+` SET first_sent_at = NULL
		WHERE tenant_id = $1::uuid AND id = $2::uuid AND attempts = $3`, tx.TenantID, before.ID, before.Tries)
	return err
}

func (s *Service) driveRefund(ctx context.Context, tenantID, id, correlationID string) error {
	i, r, err := s.claim(ctx, tenantID, refunds, id)
	if err != nil || r == nil {
		return err
	}
	p, err := s.provider(i)
	if err != nil || i.ProviderIntentID == nil {
		return err
	}
	got, err := s.tryRefund(ctx, tenantID, p, i, *r)
	if err == nil && (got.Amount != r.Amount || got.Currency != r.Currency || got.RefundRef != r.ID) {
		s.Log.Error("the provider's refund does not match the request", "refund_id", r.ID, "provider_refund_id", got.ID)
		err = &provider.Error{Kind: provider.Unknown, Code: "refund_mismatch"}
	}
	wctx, cancel := afterCall(ctx)
	defer cancel()
	return s.Store.InTenant(wctx, tenantID, func(tx store.Tx) error {
		return s.settleRefund(wctx, tx, *r, got, err, correlationID)
	})
}

// tryRefund asks about a refund already sent before it sends one: under the same key the provider would
// replay its first answer, a stored server error included, so a look is the only way to learn more.
func (s *Service) tryRefund(ctx context.Context, tenantID string, p provider.Provider, i Intent, r Request) (provider.Refund, error) {
	if r.ProviderRefundID != nil {
		return call(ctx, s, tenantID, i, "retrieve", "", 0, func(ctx context.Context) (provider.Refund, error) {
			return p.RetrieveRefund(ctx, *r.ProviderRefundID)
		})
	}
	if r.SentAt != nil {
		found, err := call(ctx, s, tenantID, i, "retrieve", "", 0, func(ctx context.Context) (*provider.Refund, error) {
			return p.FindRefund(ctx, *i.ProviderIntentID, r.ID)
		})
		if err != nil {
			return provider.Refund{}, &provider.Error{Kind: provider.Unknown, Code: provider.CodeOf(err)}
		}
		if found != nil {
			return *found, nil
		}
		if age := time.Since(*r.SentAt); age > gone {
			return provider.Refund{}, &provider.Error{Kind: provider.Declined, Code: "never_executed"}
		} else if age > keyLife {
			return provider.Refund{}, &provider.Error{Kind: provider.Unknown, Code: "key_expired"}
		}
	}
	if err := s.markSent(ctx, tenantID, refunds, r); err != nil {
		return provider.Refund{}, err
	}
	return call(ctx, s, tenantID, i, "refund", r.Key, r.Amount, func(ctx context.Context) (provider.Refund, error) {
		return p.CreateRefund(ctx, r.Key, provider.CreateRefund{ProviderIntentID: *i.ProviderIntentID, IntentRef: i.ID,
			RefundRef: r.ID, Amount: r.Amount})
	})
}

func (s *Service) settleRefund(ctx context.Context, tx store.Tx, r Request, got provider.Refund, cause error, correlationID string) error {
	i, err := lockIntent(ctx, tx, r.IntentID)
	if err != nil {
		return err
	}
	now, err := scanRefund(tx.QueryRow(ctx, `SELECT `+refundCols+` FROM refunds WHERE tenant_id = $1::uuid AND id = $2::uuid FOR UPDATE`, tx.TenantID, r.ID))
	if err != nil || now.Status == succeeded || now.Status == failed {
		return err // a slower copy of this work got here first
	}
	before := r
	r = now
	set := func(status string, reason string) error {
		r, err = scanRefund(tx.QueryRow(ctx, `UPDATE refunds SET status = $3, provider_refund_id = coalesce($4, provider_refund_id),
				last_error_code = $5, next_attempt_at = now() + $6::interval
			 WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING `+refundCols,
			tx.TenantID, r.ID, status, null(got.ID), code(reason), backoff(r.Tries, 5*time.Second, time.Hour).String()))
		return err
	}
	fail := func(reason string) error {
		if err := set(failed, reason); err != nil {
			return err
		}
		if i.CancelRequestedAt != nil { // this money was counted as returned: look again
			if _, err := tx.Exec(ctx, `UPDATE payment_intents SET next_check_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, tx.TenantID, i.ID); err != nil {
				return err
			}
		}
		if r.Requester == requesterOrphan {
			s.Log.Error("an orphaned payment could not be refunded: a person must return this money", "payment_intent_id", i.ID, "refund_id", r.ID)
		}
		return emit(ctx, tx, i, correlationID, TypeRefundFailed, &paymentsv1.RefundFailed{Payment: paymentMsg(i), Refund: refundMsg(r), FailureCode: deref(r.ErrorCode)})
	}
	if cause == nil {
		switch got.Status {
		case provider.RefundSucceeded:
			if err := set(succeeded, ""); err != nil {
				return err
			}
			i, err = scanIntent(tx.QueryRow(ctx, `UPDATE payment_intents SET refunded_minor = refunded_minor + $3
				WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING `+intentCols, tx.TenantID, i.ID, r.Amount))
			if err != nil {
				return err
			}
			return emit(ctx, tx, i, correlationID, TypeRefundSucceeded, &paymentsv1.RefundSucceeded{Payment: paymentMsg(i), Refund: refundMsg(r)})
		case provider.RefundFailed:
			return fail(got.FailureCode)
		default: // the provider has it and is not done
			return set(executing, "")
		}
	}
	switch provider.KindOf(cause) {
	case provider.Declined, provider.NotFound:
		if r.ProviderRefundID != nil { // a refund that exists was not declined by a failed lookup
			return set(outcomeUnknown, provider.CodeOf(cause))
		}
		return fail(provider.CodeOf(cause))
	case provider.NotExecuted, provider.Auth:
		if err := neverSent(ctx, tx, refunds, before); err != nil {
			return err
		}
		return set(r.Status, provider.CodeOf(cause))
	}
	if err := set(outcomeUnknown, provider.CodeOf(cause)); err != nil || r.Announced || r.Tries < announceAfter {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE refunds SET unknown_announced_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, tx.TenantID, r.ID); err != nil {
		return err
	}
	s.Log.Error("nobody knows whether a refund happened", "refund_id", r.ID, "payment_intent_id", i.ID)
	return emit(ctx, tx, i, correlationID, TypeRefundUnknown, &paymentsv1.RefundOutcomeUnknown{Payment: paymentMsg(i), Refund: refundMsg(r)})
}

func (s *Service) driveCapture(ctx context.Context, tenantID, id, correlationID string) error {
	i, c, err := s.claim(ctx, tenantID, captures, id)
	if err != nil || c == nil {
		return err
	}
	p, err := s.provider(i)
	if err != nil {
		return err
	}
	defer s.Wake() // the next capture may have been waiting for this one
	cause := s.tryCapture(ctx, tenantID, p, i, *c, correlationID)
	wctx, cancel := afterCall(ctx)
	defer cancel()
	return s.Store.InTenant(wctx, tenantID, func(tx store.Tx) error {
		return s.settleFailedCapture(wctx, tx, *c, cause, correlationID)
	})
}

// tryCapture captures, or finds out that an earlier try did. A success is recorded by apply, which sees
// the provider's captured total grow by this amount; the error says why that has not happened.
func (s *Service) tryCapture(ctx context.Context, tenantID string, p provider.Provider, i Intent, c Request, correlationID string) error {
	if c.SentAt != nil {
		snap, err := call(ctx, s, tenantID, i, "retrieve", "", 0, func(ctx context.Context) (provider.Intent, error) {
			return p.RetrieveIntent(ctx, *i.ProviderIntentID)
		})
		if err != nil {
			return &provider.Error{Kind: provider.Unknown, Code: provider.CodeOf(err)}
		}
		if i, err = s.record(ctx, tenantID, i, snap, correlationID); err != nil {
			return err
		}
		age := time.Since(*c.SentAt)
		if over := i.ended() || i.Status == captured; over || age > gone {
			// It will not happen any more. Did it? Only if the provider captured money no request explains.
			extra, err := s.unexplained(ctx, tenantID, i.ID)
			switch {
			case err != nil:
				return err
			case extra >= c.Amount:
				return &provider.Error{Kind: provider.Unknown, Code: "captured_total_unexplained"}
			case over:
				return &provider.Error{Kind: provider.Declined, Code: "payment_ended"}
			}
			return &provider.Error{Kind: provider.Declined, Code: "never_executed"}
		}
		if age > keyLife {
			return &provider.Error{Kind: provider.Unknown, Code: "key_expired"}
		}
	}
	if err := s.markSent(ctx, tenantID, captures, c); err != nil {
		return err
	}
	snap, err := call(ctx, s, tenantID, i, "capture", c.Key, c.Amount, func(ctx context.Context) (provider.Intent, error) {
		return p.Capture(ctx, c.Key, *i.ProviderIntentID, c.Amount, c.Final)
	})
	if err != nil {
		return err
	}
	if _, err = s.record(ctx, tenantID, i, snap, correlationID); err != nil {
		return err
	}
	return &provider.Error{Kind: provider.Unknown, Code: "captured_total_unchanged"}
}

// unexplained is what the provider captured beyond the captures known to have succeeded.
func (s *Service) unexplained(ctx context.Context, tenantID, intentID string) (n int64, err error) {
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		return tx.QueryRow(ctx, `SELECT i.captured_minor - (SELECT coalesce(sum(c.amount_minor), 0)::bigint FROM captures c
				WHERE c.tenant_id = i.tenant_id AND c.payment_intent_id = i.id AND c.status = 'succeeded')
			FROM payment_intents i WHERE i.tenant_id = $1::uuid AND i.id = $2::uuid`, tenantID, intentID).Scan(&n)
	})
	return n, err
}

// settleFailedCapture records why a capture is not done yet. One that apply already finished is left alone.
func (s *Service) settleFailedCapture(ctx context.Context, tx store.Tx, c Request, cause error, correlationID string) error {
	i, err := lockIntent(ctx, tx, c.IntentID)
	if err != nil {
		return err
	}
	now, err := scanCapture(tx.QueryRow(ctx, `SELECT `+captureCols+` FROM captures WHERE tenant_id = $1::uuid AND id = $2::uuid FOR UPDATE`, tx.TenantID, c.ID))
	if err != nil || now.Status == succeeded || now.Status == failed {
		return err
	}
	before := c
	c = now
	set := func(status string) error {
		_, err := tx.Exec(ctx, `UPDATE captures SET status = $3, last_error_code = $4, next_attempt_at = now() + $5::interval
			WHERE tenant_id = $1::uuid AND id = $2::uuid`, tx.TenantID, c.ID, status, code(provider.CodeOf(cause)),
			backoff(c.Tries, 5*time.Second, time.Hour).String())
		return err
	}
	switch provider.KindOf(cause) {
	case provider.Declined, provider.NotFound:
		if err := errors.Join(set(failed), nextCapture(ctx, tx, i.ID)); err != nil {
			return err
		}
		// The authorisation may have expired: only a retrieve can say so (INV-PAY-4).
		if _, err := tx.Exec(ctx, `UPDATE payment_intents SET next_check_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, tx.TenantID, i.ID); err != nil {
			return err
		}
		return emit(ctx, tx, i, correlationID, TypeCaptureFailed, &paymentsv1.CaptureFailed{Payment: paymentMsg(i), CaptureId: c.ID,
			SourceId: c.SourceID, Attempt: int32(c.Attempt), AmountMinor: c.Amount, ReasonCode: provider.CodeOf(cause)})
	case provider.NotExecuted, provider.Auth:
		if err := neverSent(ctx, tx, captures, before); err != nil {
			return err
		}
		return set(c.Status)
	}
	if err := set(outcomeUnknown); err != nil || c.Announced || c.Tries < announceAfter {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE captures SET unknown_announced_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, tx.TenantID, c.ID); err != nil {
		return err
	}
	s.Log.Error("nobody knows whether a capture happened", "capture_id", c.ID, "payment_intent_id", i.ID)
	return emit(ctx, tx, i, correlationID, TypeCaptureUnknown, &paymentsv1.CaptureOutcomeUnknown{Payment: paymentMsg(i), CaptureId: c.ID,
		SourceId: c.SourceID, Attempt: int32(c.Attempt), AmountMinor: c.Amount})
}

// Activity is every capture and refund of a payment, for the evidence panel (SUP-1).
type Activity struct {
	Captures []RequestView `json:"captures"`
	Refunds  []RequestView `json:"refunds"`
}

// Activity lists the payment's captures and refunds, oldest first.
func (s *Service) Activity(ctx context.Context, tenantID, merchantID, intentID string) (Activity, error) {
	out := Activity{Captures: []RequestView{}, Refunds: []RequestView{}}
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		if i, err := getIntent(ctx, tx, intentID); err != nil {
			return err
		} else if merchantID != "" && merchantID != i.MerchantID {
			return errNotFound
		}
		for _, l := range []struct {
			k   kind
			out *[]RequestView
		}{{captures, &out.Captures}, {refunds, &out.Refunds}} {
			rows, err := tx.Query(ctx, `SELECT `+l.k.cols+` FROM `+l.k.table+`
				WHERE tenant_id = $1::uuid AND payment_intent_id = $2::uuid ORDER BY id LIMIT 500`, tenantID, intentID)
			if err != nil {
				return err
			}
			if *l.out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (RequestView, error) {
				req, err := l.k.scan(r)
				return req.view(), err
			}); err != nil {
				return err
			}
		}
		return nil
	})
	return out, err
}

const commandInbox = "payments.commands"

// WasRefused reports whether a command was already refused and answered.
func (s *Service) WasRefused(ctx context.Context, tenantID, commandID string) (was bool, err error) {
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		return tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM inbox_messages WHERE consumer = $1 AND message_id = $2)`,
			commandInbox, commandID).Scan(&was)
	})
	return was, err
}

// Refuse answers a command that was not accepted, once: nothing was sent to the provider, so the
// refund or capture has failed and has no ID. A refused void has no answer to give [OPEN]. Nor has a
// command that reuses a source and attempt for something else: "failed" would read as the fate of the
// first request, which may have succeeded. One that names no payment has no key to answer under.
//
// The command may have been refused because its fields are malformed, so only well-formed ones are
// repeated: anything else could carry personal data, or be more than the broker takes.
func (s *Service) Refuse(ctx context.Context, tenantID, commandID, correlationID string, isRefund, isCapture bool, a Ask, why string) error {
	for _, id := range []*string{&a.IntentID, &a.SourceID, &a.OrderID} {
		if u, err := uuid.Parse(*id); err != nil || len(*id) != 36 {
			*id = ""
		} else {
			*id = u.String()
		}
	}
	if CheckReason(a.Reason) != nil {
		a.Reason = ""
	}
	if !currencyCode.MatchString(a.Currency) {
		a.Currency = ""
	}
	return s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		first, err := tx.FirstDelivery(ctx, commandInbox, commandID)
		if err != nil || !first || why == "source_reused" || a.IntentID == "" {
			return err
		}
		i := Intent{ID: a.IntentID, MerchantID: a.MerchantID, Currency: a.Currency}
		p := &paymentsv1.Payment{PaymentIntentId: a.IntentID, OrderId: a.OrderID, Currency: a.Currency}
		switch {
		case isRefund:
			return emit(ctx, tx, i, correlationID, TypeRefundFailed, &paymentsv1.RefundFailed{Payment: p, FailureCode: why,
				Refund: &paymentsv1.Refund{Requester: a.Requester, SourceId: a.SourceID, Attempt: int32(a.Attempt), AmountMinor: a.Amount, ReasonCode: a.Reason}})
		case isCapture:
			return emit(ctx, tx, i, correlationID, TypeCaptureFailed, &paymentsv1.CaptureFailed{Payment: p, SourceId: a.SourceID,
				Attempt: int32(a.Attempt), AmountMinor: a.Amount, ReasonCode: why})
		}
		return nil
	})
}
