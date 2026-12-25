// Package store is the Postgres adapter of the fulfilment service (schema: db/fulfilment, db/shared).
// Tenant work runs in transactions that set app.tenant_id locally, so row-level security decides what
// the service sees; the worker finds due work across tenants on a separate svc_maintenance pool.
package store

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
)

// Store runs tenant-scoped transactions on the app pool (app_rw) and cross-tenant lookups on the
// maintenance pool (svc_maintenance, BYPASSRLS).
type Store struct {
	app   *pgxpool.Pool
	maint *pgxpool.Pool
}

// New wraps the pools.
func New(app, maint *pgxpool.Pool) *Store { return &Store{app: app, maint: maint} }

// Tx is a transaction scoped to one tenant.
type Tx struct {
	pgx.Tx
	TenantID string
}

// InTenant runs fn in a transaction with app.tenant_id set for that transaction only.
func (s *Store) InTenant(ctx context.Context, tenantID string, fn func(Tx) error) error {
	return pgx.BeginFunc(ctx, s.app, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
			return fmt.Errorf("store: set tenant: %w", err)
		}
		return fn(Tx{Tx: tx, TenantID: tenantID})
	})
}

// Ping checks the database for readiness probes.
func (s *Store) Ping(ctx context.Context) error { return s.app.Ping(ctx) }

// Work kinds.
const (
	WorkOrder    = "order"
	WorkShipment = "shipment"
	WorkPickup   = "pickup"
	WorkWebhook  = "webhook"
)

// Work is one row whose time has come. AccountID is set for a webhook only.
type Work struct{ Kind, TenantID, ID, AccountID string }

var dueSQL = map[string]string{
	WorkOrder: `SELECT tenant_id::text, order_id::text, '' FROM orders_seen
	             WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1`,
	WorkShipment: `SELECT tenant_id::text, id::text, '' FROM shipments
	                WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1`,
	WorkPickup: `SELECT tenant_id::text, id::text, '' FROM pickups
	              WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1`,
	WorkWebhook: `SELECT tenant_id::text, carrier_event_id, carrier_account_id::text FROM carrier_webhook_inbox
	               WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1`,
}

// Due lists due work of one kind, longest waiting first, across tenants. It reads only the columns it is
// granted (db/fulfilment/0002_runtime.sql). A claim pushes a row's time ahead, so stuck rows rotate to
// the back instead of starving the rest.
func (s *Store) Due(ctx context.Context, kind string, limit int) ([]Work, error) {
	rows, err := s.maint.Query(ctx, dueSQL[kind], limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Work, error) {
		w := Work{Kind: kind}
		err := r.Scan(&w.TenantID, &w.ID, &w.AccountID)
		return w, err
	})
}

// CarrierAccountTenant finds whose carrier account a webhook names; "" when there is none.
func (s *Store) CarrierAccountTenant(ctx context.Context, accountID string) (string, error) {
	var tenant string
	err := s.maint.QueryRow(ctx, `SELECT tenant_id::text FROM carrier_accounts WHERE id = $1::uuid LIMIT 1`, accountID).Scan(&tenant)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return tenant, err
}

// ForgetUnverified deletes the notes about webhooks that failed verification and are older than keep.
func (s *Store) ForgetUnverified(ctx context.Context, keep time.Duration) error {
	_, err := s.maint.Exec(ctx, `DELETE FROM carrier_webhook_inbox WHERE NOT signature_verified AND received_at < now() - $1::interval`, keep.String())
	return err
}

// Roles lists the roles a principal holds over the merchant, tenant-wide ones included. A merchant this tenant
// does not have gives none.
func (tx Tx) Roles(ctx context.Context, principalType, principalID, merchantID string) ([]string, error) {
	rows, err := tx.Query(ctx, `
		SELECT DISTINCT role FROM replica_role_bindings
		 WHERE tenant_id = $1 AND principal_type = $2 AND principal_id = $3::uuid AND NOT revoked
		   AND (merchant_id = $4::uuid
		        OR merchant_id IS NULL AND EXISTS (SELECT 1 FROM replica_merchants WHERE tenant_id = $1 AND id = $4::uuid))`, tx.TenantID, principalType, principalID, merchantID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// AppendOutbox writes events in one round trip; the relay publishes them after commit.
func (tx Tx) AppendOutbox(ctx context.Context, rows ...outbox.Row) error {
	if len(rows) == 0 {
		return nil
	}
	b := &pgx.Batch{}
	for _, r := range rows {
		b.Queue(`INSERT INTO outbox_events (tenant_id, topic, partition_key, event_type, payload)
		         VALUES ($1, $2, $3, $4, $5)`, tx.TenantID, r.Topic, r.PartitionKey, r.EventType, r.Payload)
	}
	return tx.SendBatch(ctx, b).Close()
}

// ErrKeyReused means an idempotency key came back with a different request.
var ErrKeyReused = errors.New("store: idempotency key reused with a different request")

const idempotencyTTL = 24 * time.Hour

// Once runs create at most once per (scope, key) within a day and returns the ID of what it made. The
// record is written in create's transaction, so it exists exactly when the thing does; two first attempts
// at once queue on the key and the second gets the first's ID. A refused request leaves no record, so it
// can be corrected and sent again under the same key.
func (tx Tx) Once(ctx context.Context, scope, key string, requestHash []byte, create func() (string, error)) (id string, replayed bool, err error) {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, tx.TenantID+"\n"+scope+"\n"+key); err != nil {
		return "", false, err
	}
	var hash []byte
	err = tx.QueryRow(ctx, `SELECT request_hash, resource_ref FROM idempotency_records
		 WHERE tenant_id = $1 AND scope = $2 AND idempotency_key = $3 AND expires_at > now()`, tx.TenantID, scope, key).Scan(&hash, &id)
	switch {
	case err == nil && !bytes.Equal(hash, requestHash):
		return "", false, ErrKeyReused
	case err == nil:
		return id, true, nil
	case !errors.Is(err, pgx.ErrNoRows):
		return "", false, err
	}
	if id, err = create(); err != nil {
		return "", false, err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO idempotency_records (tenant_id, scope, idempotency_key, request_hash, status, response_status, resource_ref, expires_at)
		VALUES ($1, $2, $3, $4, 'completed', 201, $5, now() + $6::interval)
		ON CONFLICT (tenant_id, scope, idempotency_key) DO UPDATE  -- only an expired one is left to meet here
		   SET request_hash = EXCLUDED.request_hash, resource_ref = EXCLUDED.resource_ref, created_at = now(), expires_at = EXCLUDED.expires_at`,
		tx.TenantID, scope, key, requestHash, id, idempotencyTTL.String())
	return id, false, err
}

// SQLState returns the error's SQLSTATE, or "".
func SQLState(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.Code
	}
	return ""
}

// Constraint returns the name of the constraint an error broke, or "".
func Constraint(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.ConstraintName
	}
	return ""
}
