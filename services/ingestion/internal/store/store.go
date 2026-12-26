// Package store is the Postgres adapter of the ingestion service (schema: db/ingestion, db/shared).
// Every query runs in a transaction that first sets app.tenant_id locally, so row-level security
// decides what the service can see and write; an unset tenant matches no rows (fail closed).
package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
)

// ErrNotFound is returned when a row does not exist or is not visible to the tenant.
var ErrNotFound = errors.New("store: not found")

// Store runs tenant-scoped transactions on the runtime pool (role app_rw).
type Store struct {
	pool *pgxpool.Pool
}

// New wraps a pool whose login role is a member of app_rw.
func New(pool *pgxpool.Pool) *Store { return &Store{pool: pool} }

// Tx is a transaction scoped to one tenant.
type Tx struct {
	pgx.Tx
	TenantID string
}

// InTenant runs fn in a transaction with app.tenant_id set for that transaction only. An error from
// fn rolls the transaction back.
func (s *Store) InTenant(ctx context.Context, tenantID string, fn func(Tx) error) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, tenantID); err != nil {
			return fmt.Errorf("store: set tenant: %w", err)
		}
		return fn(Tx{Tx: tx, TenantID: tenantID})
	})
}

// Ping checks the database for readiness probes.
func (s *Store) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }

// Month is the first day of a calendar month (UTC).
type Month struct{ time.Time }

// MonthOf returns the month an instant falls in, in UTC: partitions are bounded at 00:00 UTC.
func MonthOf(t time.Time) Month {
	u := t.UTC()
	return Month{time.Date(u.Year(), u.Month(), 1, 0, 0, 0, 0, time.UTC)}
}

func (m Month) String() string { return m.Format(time.DateOnly) }

// MaxPartitionMonths is how many months ensure_record_partitions takes per call: each call is its
// own short transaction, so a parent table's lock is held only briefly.
const MaxPartitionMonths = 12

// PartitionedTable is the record table of each partitioned kind; payouts are not partitioned.
var PartitionedTable = map[parse.RecordKind]string{
	parse.KindOrder:               "orders",
	parse.KindProviderTransaction: "provider_transactions",
	parse.KindBankStatementLine:   "bank_statement_lines",
}

// EnsurePartitions creates the record partitions of the given months through the bounded SECURITY
// DEFINER function of migration 0003, each call in its own short transaction: creating a partition
// locks the parent table, and the commit transaction must not hold that lock. The function gives
// up after its lock_timeout instead of queueing other writers; Retryable reports that error.
func (s *Store) EnsurePartitions(ctx context.Context, tenantID, table string, months []Month) error {
	for len(months) > 0 {
		n := min(len(months), MaxPartitionMonths)
		chunk := make([]string, n)
		for i, m := range months[:n] {
			chunk[i] = m.String()
		}
		if err := s.InTenant(ctx, tenantID, func(tx Tx) error {
			_, err := tx.Exec(ctx, `SELECT ensure_record_partitions($1, $2::date[])`, table, chunk)
			return err
		}); err != nil {
			return err
		}
		months = months[n:]
	}
	return nil
}

// Retryable reports a transient failure that a whole-transaction retry resolves: a deadlock, a
// serialization failure or a lock timeout.
func Retryable(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && (pg.Code == "40P01" || pg.Code == "40001" || pg.Code == "55P03")
}

// RefusesData reports a refusal of the data itself (SQLSTATE class 22 or 23): sending it again changes nothing.
func RefusesData(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && (strings.HasPrefix(pg.Code, "22") || strings.HasPrefix(pg.Code, "23"))
}

// IsCheckViolation reports a CHECK-style refusal (SQLSTATE 23514).
func IsCheckViolation(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "23514"
}

// LockAccount serialises the commits of one account until the transaction ends. Two imports that
// touch overlapping natural keys in different orders would otherwise deadlock on record_keys.
func (tx Tx) LockAccount(ctx context.Context, accountID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('ingestion.account:' || $1, 0))`, accountID)
	return err
}

// LockCommitTail serialises the last statements of every commit, from taking the commit sequence
// number to the transaction's end. Sequence numbers then become visible in order, so a consumer
// that has seen commit_seq n has seen every import below n (the reconciliation watermark), and
// outbox rows are written in commit order. Hold it for as short a time as possible.
func (tx Tx) LockCommitTail(ctx context.Context) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('ingestion.commit_tail', 0))`)
	return err
}

// isUniqueViolation reports whether err is a unique violation on the named constraint or index.
func isUniqueViolation(err error, name string) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "23505" && (name == "" || pg.ConstraintName == name)
}

func notFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}
