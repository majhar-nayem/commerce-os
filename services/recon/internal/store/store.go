// Package store is the Postgres adapter of the recon service (schema: db/recon, db/shared). Tenant
// work runs in transactions that set app.tenant_id locally, so row-level security decides what the
// service sees; the worker's cross-tenant queue operations use a separate svc_maintenance pool.
package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
)

// ErrNotFound is returned when a row does not exist or is not visible to the tenant.
var ErrNotFound = errors.New("store: not found")

// ErrConflict is a state conflict: the row exists but is not in a state that allows the change.
var ErrConflict = errors.New("store: conflict")

// Store runs tenant-scoped transactions on the app pool (app_rw) and queue operations on the
// maintenance pool (svc_maintenance, BYPASSRLS).
type Store struct {
	app   *pgxpool.Pool
	maint *pgxpool.Pool
}

// New wraps the pools. maint may be nil for processes that do not run the worker.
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

// IsUniqueViolation reports SQLSTATE 23505.
func IsUniqueViolation(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "23505"
}

// HasRole reports whether a principal holds one of the roles for the merchant (or tenant-wide).
func (tx Tx) HasRole(ctx context.Context, principalType, principalID, merchantID string, roles []string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
		  SELECT 1 FROM replica_role_bindings
		   WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked
		     AND role = ANY($3) AND (merchant_id IS NULL OR merchant_id = $4::uuid))`,
		principalType, principalID, roles, merchantID).Scan(&ok)
	return ok, err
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

func notFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}
