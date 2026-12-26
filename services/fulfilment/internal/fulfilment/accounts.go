package fulfilment

import (
	"context"
	"regexp"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/store"
)

// CarrierAccount is a merchant's connection to a carrier, with references to its secrets, never the secrets.
type CarrierAccount struct {
	ID               string    `json:"id"`
	Carrier          string    `json:"carrier"`
	Mode             string    `json:"mode"`
	CredentialsRef   string    `json:"credentials_ref"`
	WebhookSecretRef *string   `json:"webhook_secret_ref"`
	Status           string    `json:"status"`
	CreatedAt        time.Time `json:"created_at"`
}

const accountCols = `id::text, carrier, mode, credentials_ref, webhook_secret_ref, status, created_at`

// ConnectCarrier is a new connection.
type ConnectCarrier struct {
	Carrier          string `json:"carrier"`
	Mode             string `json:"mode"`
	CredentialsRef   string `json:"credentials_ref"`
	WebhookSecretRef string `json:"webhook_secret_ref"`
}

var refRE = regexp.MustCompile(`^(vault|kms|sm)://[A-Za-z0-9/_.-]{1,200}$`)

// ConnectCarrier adds a connection. A reference is taken only if it was issued to this merchant, so nobody
// can point an account at somebody else's secret.
func (s *Service) ConnectCarrier(ctx context.Context, tenantID string, p Principal, merchantID string, in ConnectCarrier, key string, hash []byte) (a CarrierAccount, replayed bool, err error) {
	if merchantID, err = canonical(merchantID, "merchant"); err != nil {
		return a, false, err
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		if err := authorize(ctx, tx, p, merchantID, "merchant", admins); err != nil {
			return err
		}
		id, again, err := tx.Once(ctx, "connect-carrier "+p.ID, key, hash, func() (id string, err error) {
			adapter, ok := s.Carriers[in.Carrier]
			if !ok || !slices.Contains(adapter.Modes(), in.Mode) {
				return "", invalid("no such carrier in that mode")
			}
			for _, ref := range []string{in.CredentialsRef, in.WebhookSecretRef} {
				if ref == "" && in.CredentialsRef != "" { // a carrier without webhooks
					continue
				}
				if !refRE.MatchString(ref) { // not quoted: it may be a pasted secret
					return "", invalid("credentials_ref and webhook_secret_ref are secret-store references (vault://, kms:// or sm://)")
				}
				if _, ok := s.Secrets.Resolve(tenantID, merchantID, ref); !ok {
					return "", invalid("a reference names no secret of this merchant")
				}
			}
			if err := tx.QueryRow(ctx, `INSERT INTO carrier_accounts (tenant_id, merchant_id, carrier, mode, credentials_ref, webhook_secret_ref)
				VALUES ($1, $2, $3, $4, $5, nullif($6, '')) RETURNING id::text`, tx.TenantID, merchantID, in.Carrier, in.Mode, in.CredentialsRef,
				in.WebhookSecretRef).Scan(&id); err != nil {
				return "", err
			}
			return id, audit(ctx, tx, p, merchantID, "carrier_account.connected", "carrier_account", id,
				map[string]any{"carrier": in.Carrier, "mode": in.Mode, "webhooks": in.WebhookSecretRef != ""})
		})
		if err != nil {
			return err
		}
		replayed = again
		rows, err := tx.Query(ctx, `SELECT `+accountCols+` FROM carrier_accounts WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, id)
		if err != nil {
			return err
		}
		a, err = pgx.CollectExactlyOneRow(rows, pgx.RowToStructByPos[CarrierAccount])
		return err
	})
	return a, replayed, err
}

// ListCarriers reads a merchant's connections.
func (s *Service) ListCarriers(ctx context.Context, tenantID string, p Principal, merchantID string) (list []CarrierAccount, err error) {
	if merchantID, err = canonical(merchantID, "merchant"); err != nil {
		return nil, err
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		if err := authorize(ctx, tx, p, merchantID, "merchant", anyRole); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT `+accountCols+` FROM carrier_accounts WHERE tenant_id = $1 AND merchant_id = $2::uuid ORDER BY id LIMIT 200`,
			tx.TenantID, merchantID)
		if err != nil {
			return err
		}
		list, err = pgx.CollectRows(rows, pgx.RowToStructByPos[CarrierAccount])
		return err
	})
	return list, err
}

// SetCarrierStatus starts or stops new labels on a connection. Parcels already labelled go on: they can
// still ship, be voided and be tracked.
func (s *Service) SetCarrierStatus(ctx context.Context, tenantID string, p Principal, id, status string) (a CarrierAccount, err error) {
	if id, err = canonical(id, "carrier account"); err != nil {
		return a, err
	}
	if status != "active" && status != "disabled" {
		return a, invalid("status is active or disabled")
	}
	err = s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		merchants, err := idsOf(tx.Query(ctx, `SELECT merchant_id::text FROM carrier_accounts WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, id))
		if err != nil {
			return err
		}
		if len(merchants) == 0 {
			return notFound("carrier account")
		}
		if err := authorize(ctx, tx, p, merchants[0], "carrier account", admins); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `UPDATE carrier_accounts SET status = $3 WHERE tenant_id = $1 AND id = $2::uuid RETURNING `+accountCols+`, old.status`,
			tx.TenantID, id, status)
		if err != nil {
			return err
		}
		changed, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByPos[struct {
			CarrierAccount
			Was string
		}])
		if a = changed.CarrierAccount; err != nil || changed.Was == a.Status {
			return err
		}
		return audit(ctx, tx, p, merchants[0], "carrier_account.status_changed", "carrier_account", a.ID,
			map[string]any{"status": a.Status, "previous_status": changed.Was})
	})
	return a, err
}
