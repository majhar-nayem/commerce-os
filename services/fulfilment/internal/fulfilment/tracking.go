package fulfilment

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	fulfilmentv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/fulfilment/v1"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/carrier"
	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

const (
	// A webhook about a parcel nobody knows is kept this long: the label's answer may still be on its way.
	unknownParcelFor = 7 * 24 * time.Hour
	// Unverified deliveries kept per account and hour; more only make a log line, so nobody can fill the table.
	maxUnverified    = 100
	unverifiedFor    = 30 * 24 * time.Hour
	unverifiedPrefix = "unverified:"
)

// CarrierAccountTenant says whose account a webhook names, before its body is read.
func (s *Service) CarrierAccountTenant(ctx context.Context, accountID string) (string, error) {
	id, err := canonical(accountID, "account")
	if err != nil {
		return "", err
	}
	tenant, err := s.Store.CarrierAccountTenant(ctx, id)
	if err == nil && tenant == "" {
		err = notFound("account")
	}
	return tenant, err
}

// Webhook takes a carrier's notification (INV-F-3). A verified one is recorded once and then applied; one
// that fails verification is recorded and never applied.
func (s *Service) Webhook(ctx context.Context, tenantID, accountID string, body []byte, signature, correlationID string) error {
	accountID, err := canonical(accountID, "account")
	if err != nil {
		return err
	}
	var key, merchant string
	var ref *string
	if err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		return tx.QueryRow(ctx, `SELECT carrier, merchant_id::text, webhook_secret_ref FROM carrier_accounts WHERE tenant_id = $1 AND id = $2::uuid`,
			tx.TenantID, accountID).Scan(&key, &merchant, &ref)
	}); err != nil {
		return err
	}
	adapter, ok := s.Carriers[key]
	if !ok || ref == nil {
		return notFound("account") // this account takes no webhooks
	}
	secret, ok := s.Secrets.Resolve(tenantID, merchant, *ref)
	if !ok {
		return &problem{code: "carrier.webhook_secret_missing"}
	}
	sum := sha256.Sum256(body)
	ev, err := adapter.VerifyWebhook(secret, body, signature, time.Now())
	switch {
	case errors.Is(err, carrier.ErrSignature):
		s.Log.Warn("carrier webhook refused", "account_id", accountID, "reason", "signature")
		if err := s.recordUnverified(ctx, tenantID, accountID, sum[:]); err != nil {
			return err
		}
		return refuse(http.StatusBadRequest, "invalid_webhook", "the webhook could not be verified")
	case err != nil, strings.HasPrefix(ev.ID, unverifiedPrefix):
		s.Log.Error("a genuine carrier webhook cannot be read", "account_id", accountID)
		return refuse(http.StatusBadRequest, "invalid_webhook", "the webhook could not be read")
	}
	// The body can name people, so it is kept sealed, outside the database.
	id := hex.EncodeToString(sum[:])
	sealed, err := s.Sealer.Seal(tenantID, "webhook", id, body)
	if err != nil {
		return err
	}
	object := "webhooks/" + tenantID + "/" + accountID + "/" + id
	if _, err := s.Objects.Put(ctx, object, bytes.NewReader(sealed)); err != nil {
		return err
	}
	fresh := false
	if err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		tag, err := tx.Exec(ctx, `
			INSERT INTO carrier_webhook_inbox (tenant_id, carrier_account_id, carrier_event_id, event_type, signature_verified, payload_sha256,
			       payload_object_key, tracking_number, carrier_status, mapped_status, reason_code, occurred_at, next_attempt_at)
			VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8, nullif($9, ''), nullif($10, ''), $11, now() + $12::interval) ON CONFLICT DO NOTHING`,
			tx.TenantID, accountID, ev.ID, ev.Type, sum[:], object, ev.TrackingNumber, ev.Status, ev.Mapped, ev.ReasonCode, ev.OccurredAt, claimFor.String())
		fresh = err == nil && tag.RowsAffected() == 1
		return err
	}); err != nil {
		return err
	}
	if fresh {
		s.finish(ctx, store.Work{Kind: store.WorkWebhook, TenantID: tenantID, ID: ev.ID, AccountID: accountID}, correlationID)
	}
	return nil // recorded: whatever is left is the worker's
}

// recordUnverified notes the attempt under the body's hash, never under the event ID it claims: a forged
// delivery must not take the place of the real one.
func (s *Service) recordUnverified(ctx context.Context, tenantID, accountID string, sum []byte) error {
	return s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO carrier_webhook_inbox (tenant_id, carrier_account_id, carrier_event_id, event_type, signature_verified, payload_sha256,
			       payload_object_key, status)
			SELECT $1::uuid, $2::uuid, $3::text, 'unverified', false, $4::bytea, 'not-kept', 'ignored'
			 WHERE (SELECT count(*) FROM (SELECT 1 FROM carrier_webhook_inbox WHERE tenant_id = $1 AND carrier_account_id = $2::uuid
			          AND NOT signature_verified AND received_at > now() - interval '1 hour' LIMIT $5) x) < $5
			ON CONFLICT DO NOTHING`, tx.TenantID, accountID, unverifiedPrefix+hex.EncodeToString(sum), sum, maxUnverified)
		return err
	})
}

// driveWebhook adds a notification to its parcel's history and moves the parcel on.
func (s *Service) driveWebhook(ctx context.Context, w store.Work, correlationID string) error {
	return s.Store.InTenant(ctx, w.TenantID, func(tx store.Tx) error {
		var tracking string
		var tooOld bool
		err := tx.QueryRow(ctx, `SELECT tracking_number, received_at < now() - $4::interval FROM carrier_webhook_inbox
			 WHERE tenant_id = $1 AND carrier_account_id = $2::uuid AND carrier_event_id = $3 AND status = 'received' AND signature_verified
			   FOR UPDATE`, tx.TenantID, w.AccountID, w.ID, unknownParcelFor.String()).Scan(&tracking, &tooOld)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var id string
		status := "processed"
		err = tx.QueryRow(ctx, `SELECT id::text FROM shipments WHERE tenant_id = $1 AND carrier_account_id = $2::uuid AND tracking_number = $3`,
			tx.TenantID, w.AccountID, tracking).Scan(&id)
		switch {
		case errors.Is(err, pgx.ErrNoRows) && !tooOld:
			return &problem{code: "carrier.unknown_parcel"} // tried again
		case errors.Is(err, pgx.ErrNoRows):
			status = "ignored"
		case err != nil:
			return err
		default:
			f, _, err := lockShipment(ctx, tx, id)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO tracking_events (tenant_id, shipment_id, carrier_event_id, carrier_status, mapped_status, reason_code, occurred_at)
				SELECT tenant_id, $4::uuid, carrier_event_id, carrier_status, mapped_status, reason_code, occurred_at FROM carrier_webhook_inbox
				 WHERE tenant_id = $1 AND carrier_account_id = $2::uuid AND carrier_event_id = $3
				ON CONFLICT DO NOTHING`, tx.TenantID, w.AccountID, w.ID, id); err != nil {
				return err
			}
			if err := applyTracking(ctx, tx, f, id, correlationID); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE carrier_webhook_inbox SET status = $4, processed_at = now(), next_attempt_at = NULL
			 WHERE tenant_id = $1 AND carrier_account_id = $2::uuid AND carrier_event_id = $3`, tx.TenantID, w.AccountID, w.ID, status)
		return err
	})
}

type tracked struct {
	Mapped, Reason string
	At             time.Time
}

// target is where the history says the parcel is, whatever order it arrived in: delivered, else returned,
// else the latest thing the carrier saw. "" leaves the status alone.
func target(history []tracked) (status, reason string) {
	var latest tracked
	for _, e := range history {
		switch {
		case e.Mapped == delivered:
			return delivered, ""
		case latest.Mapped == returned && e.Mapped != returned:
		case e.Mapped == returned && latest.Mapped != returned, latest.Mapped == "", e.At.After(latest.At):
			latest = e
		}
	}
	return latest.Mapped, latest.Reason
}

// route lists the statuses a parcel passes through on its way (shipment_transitions). Delivered and
// returned are final.
func route(from, to string) []string {
	switch {
	case from == to, to == "", from != shipped && from != inTransit && from != exception:
		return nil
	case from == shipped && to == returned:
		return []string{inTransit, returned}
	}
	return []string{to}
}

// applyTracking moves a parcel to where its history says it is. Before the handover is finished the
// history only waits. The caller holds the locks.
func applyTracking(ctx context.Context, tx store.Tx, f Order, id, correlationID string) error {
	p, err := loadShipment(ctx, tx, id, false)
	if err != nil {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT mapped_status, coalesce(reason_code, ''), occurred_at FROM tracking_events
		 WHERE tenant_id = $1 AND shipment_id = $2::uuid AND mapped_status IS NOT NULL ORDER BY occurred_at, carrier_event_id`, tx.TenantID, id)
	if err != nil {
		return err
	}
	history, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (e tracked, err error) {
		err = r.Scan(&e.Mapped, &e.Reason, &e.At)
		return e, err
	})
	if err != nil {
		return err
	}
	to, reason := target(history)
	steps := route(p.Status, to)
	for _, status := range steps {
		if _, err := tx.Exec(ctx, `UPDATE shipments SET status = $3 WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, id, status); err != nil {
			return err
		}
	}
	if len(steps) == 0 || to == inTransit {
		return nil
	}
	msg, err := shipmentMsg(ctx, tx, f, id)
	if err != nil {
		return err
	}
	if to == delivered {
		return emit(ctx, tx, f, correlationID, TypeShipmentDelivered, &fulfilmentv1.ShipmentDelivered{Shipment: msg})
	}
	return emit(ctx, tx, f, correlationID, TypeShipmentException, &fulfilmentv1.ShipmentException{Shipment: msg, ReasonCode: reason})
}
