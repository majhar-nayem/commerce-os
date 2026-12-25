package payments

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/services/payments/internal/store"
)

// PayloadStore keeps raw webhook bodies outside the database: they can hold personal data.
type PayloadStore interface {
	PutHashed(ctx context.Context, prefix string, r io.Reader, limit int64) (objectstore.Object, error)
}

// withoutSecrets drops every client_secret from a webhook body: a payment event carries the one that
// completes the payment, and it is never stored (INV-PAY-3). The signature was checked on the original.
func withoutSecrets(body []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	var strip func(v any)
	strip = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			delete(v, "client_secret")
			for _, x := range v {
				strip(x)
			}
		case []any:
			for _, x := range v {
				strip(x)
			}
		}
	}
	strip(v)
	return json.Marshal(v)
}

// KnowsAccount reports whether webhooks for the account are taken at all, before a body is read.
func (s *Service) KnowsAccount(id string) bool { _, ok := s.Accounts[id]; return ok }

// Webhook takes a provider's notification. A verified one is recorded once and brings the next look at
// its payment forward; nothing in it is believed (PAY-1), so a forged, late or repeated webhook can at
// most cause a retrieve. An unverified one leaves no trace but a log line.
func (s *Service) Webhook(ctx context.Context, accountID string, body []byte, signature string) error {
	a, ok := s.Accounts[accountID]
	if !ok {
		return refuse(http.StatusNotFound, "not_found", "no such account")
	}
	ev, err := a.Provider.VerifyWebhook(body, signature, time.Now())
	if err != nil {
		s.Log.Warn("webhook refused", "account_id", accountID, "error", err)
		return refuse(http.StatusBadRequest, "invalid_webhook", "the webhook could not be verified")
	}
	if body, err = withoutSecrets(body); err != nil {
		return err
	}
	obj, err := s.Webhooks.PutHashed(ctx, "webhooks/"+a.TenantID+"/"+a.AccountID, bytes.NewReader(body), 0)
	if err != nil {
		return err
	}
	err = s.Store.InTenant(ctx, a.TenantID, func(tx store.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO provider_webhook_inbox (tenant_id, provider_account_id, provider_event_id, event_type,
				signature_verified, payload_sha256, payload_object_key)
			VALUES ($1::uuid, $2::uuid, $3, $4, true, $5, $6) ON CONFLICT DO NOTHING`,
			a.TenantID, a.AccountID, ev.ID, ev.Type, obj.SHA256, obj.Key)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		status := "ignored"
		// A dispute is recorded and nothing more (PAY-4).
		if ev.ProviderIntentID != "" && !strings.HasPrefix(ev.Type, "charge.dispute.") {
			tag, err := tx.Exec(ctx, `UPDATE payment_intents SET next_check_at = now(), checks = 0
				 WHERE tenant_id = $1::uuid AND provider_account_id = $2::uuid AND provider_intent_id = $3`, a.TenantID, a.AccountID, ev.ProviderIntentID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() > 0 {
				status = "processed"
			}
			// Refunds the provider accepted and had not finished.
			if _, err := tx.Exec(ctx, `UPDATE refunds r SET next_attempt_at = now() FROM payment_intents i
				 WHERE i.tenant_id = $1::uuid AND i.provider_account_id = $2::uuid AND i.provider_intent_id = $3
				   AND r.tenant_id = i.tenant_id AND r.payment_intent_id = i.id AND r.provider_refund_id IS NOT NULL
				   AND r.status IN ('executing', 'outcome_unknown')`, a.TenantID, a.AccountID, ev.ProviderIntentID); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE provider_webhook_inbox SET status = $4, processed_at = now()
			 WHERE tenant_id = $1::uuid AND provider_account_id = $2::uuid AND provider_event_id = $3`, a.TenantID, a.AccountID, ev.ID, status)
		return err
	})
	if err == nil {
		s.Wake()
	}
	return err
}
