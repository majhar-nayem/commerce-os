package payments

import (
	"context"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	paymentsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/payments/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

// Topic and event types of payments.v1 (contracts/proto/commerceos/payments/v1/events.proto).
const (
	Topic  = "payments.v1"
	Source = "payments"

	TypeIntentCreated    = "commerceos.payments.intent.created.v1"
	TypeActionRequired   = "commerceos.payments.intent.action_required.v1"
	TypeAuthorised       = "commerceos.payments.intent.authorised.v1"
	TypeFailed           = "commerceos.payments.intent.failed.v1"
	TypeVoided           = "commerceos.payments.intent.voided.v1"
	TypeOrphaned         = "commerceos.payments.intent.orphaned.v1"
	TypeCaptured         = "commerceos.payments.capture.succeeded.v1"
	TypeCaptureFailed    = "commerceos.payments.capture.failed.v1"
	TypeCaptureUnknown   = "commerceos.payments.capture.outcome_unknown.v1"
	TypeRefundSucceeded  = "commerceos.payments.refund.succeeded.v1"
	TypeRefundFailed     = "commerceos.payments.refund.failed.v1"
	TypeRefundUnknown    = "commerceos.payments.refund.outcome_unknown.v1"
	maxFailureCodeLength = 100
)

// emit writes one event of the intent to the outbox, in the transaction of the change it announces.
func emit(ctx context.Context, tx store.Tx, i Intent, correlationID, typ string, msg proto.Message) error {
	row, err := outbox.Event(Source, outbox.Meta{TenantID: tx.TenantID, MerchantID: i.MerchantID,
		CorrelationID: correlationID, OccurredAt: time.Now(), PartitionKey: i.ID}, Topic, typ, msg)
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

// audit records what another service asked for, in the transaction that writes the request down (WF-15).
func audit(ctx context.Context, tx store.Tx, i Intent, a Ask, action, subject, id string, details map[string]any) error {
	row, err := outbox.AuditEvent(Source, outbox.Meta{TenantID: tx.TenantID, MerchantID: i.MerchantID, CorrelationID: a.CorrelationID},
		outbox.Audit{ActorType: "service", ActorID: a.Requester, Action: action, Subject: subject, SubjectID: id, Details: details})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

// auditRequest records a new capture or refund.
func auditRequest(ctx context.Context, tx store.Tx, k kind, i Intent, a Ask, r Request) error {
	details := map[string]any{"payment_intent_id": i.ID, "order_id": i.OrderID, "source_id": r.SourceID, "attempt": r.Attempt,
		"amount_minor": minor(r.Amount), "currency": r.Currency}
	if k.name == captures.name {
		details["final"] = r.Final
	} else {
		details["reason_code"] = r.Reason
	}
	return audit(ctx, tx, i, a, k.name+".requested", k.name, r.ID, details)
}

func paymentMsg(i Intent) *paymentsv1.Payment {
	return &paymentsv1.Payment{PaymentIntentId: i.ID, CheckoutId: deref(i.CheckoutID), OrderId: deref(i.OrderID),
		ProviderAccountId: i.AccountID, ProviderIntentId: deref(i.ProviderIntentID), Currency: i.Currency,
		AmountMinor: i.Amount, AuthorisedMinor: i.Authorised, CapturedMinor: i.Captured, RefundedMinor: i.Refunded,
		Status: i.Status, CaptureMethod: i.CaptureMethod, Version: i.Version}
}

func capturedMsg(i Intent, amount int64, c *Request) *paymentsv1.PaymentCaptured {
	m := &paymentsv1.PaymentCaptured{Payment: paymentMsg(i), AmountMinor: amount, CapturedAt: timestamppb.Now()}
	if c != nil {
		m.CaptureId, m.SourceId = c.ID, c.SourceID
	}
	return m
}

func refundMsg(r Request) *paymentsv1.Refund {
	return &paymentsv1.Refund{RefundId: r.ID, Requester: r.Requester, SourceId: r.SourceID, Attempt: int32(r.Attempt),
		AmountMinor: r.Amount, ReasonCode: r.Reason, ProviderRefundId: deref(r.ProviderRefundID)}
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
