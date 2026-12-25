// Package store is the Postgres adapter of the payments service (schema: db/payments, db/shared).
// Tenant work runs in transactions that set app.tenant_id locally, so row-level security decides what
// the service sees; the workers find due work across tenants on a separate svc_maintenance pool.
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

// Store runs tenant-scoped transactions on the app pool (app_rw) and the workers' lookups on the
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
	WorkIntent  = "intent"
	WorkCapture = "capture"
	WorkRefund  = "refund"
)

// Work is one row whose time has come.
type Work struct{ Kind, TenantID, ID string }

var dueSQL = map[string]string{
	WorkIntent: `SELECT tenant_id::text, id::text FROM payment_intents
	              WHERE next_check_at <= now() ORDER BY next_check_at LIMIT $1`,
	WorkCapture: `SELECT tenant_id::text, id::text FROM captures
	               WHERE status IN ('requested', 'executing', 'outcome_unknown') AND next_attempt_at <= now()
	               ORDER BY next_attempt_at LIMIT $1`,
	WorkRefund: `SELECT tenant_id::text, id::text FROM refunds
	              WHERE status IN ('requested', 'executing', 'outcome_unknown') AND next_attempt_at <= now()
	              ORDER BY next_attempt_at LIMIT $1`,
}

// Due lists due work of one kind, longest waiting first, across tenants. It reads only the columns it is
// granted (db/payments/0002_runtime.sql). A claim pushes a row's time ahead, so stuck rows rotate to the
// back instead of starving the rest.
func (s *Store) Due(ctx context.Context, kind string, limit int) ([]Work, error) {
	rows, err := s.maint.Query(ctx, dueSQL[kind], limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Work, error) {
		w := Work{Kind: kind}
		err := r.Scan(&w.TenantID, &w.ID)
		return w, err
	})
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

// FirstDelivery records a consumed message in the transaction of its effects; false means it was
// already applied.
func (tx Tx) FirstDelivery(ctx context.Context, consumer, messageID string) (bool, error) {
	tag, err := tx.Exec(ctx, `INSERT INTO inbox_messages (consumer, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
		consumer, messageID)
	return tag.RowsAffected() == 1, err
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
