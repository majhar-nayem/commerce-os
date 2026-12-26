// Package store is the Postgres adapter of the dispatcher (schema: db/dispatcher, db/shared). Tenant work
// runs in transactions that set app.tenant_id locally, so row-level security decides what the service
// sees; the workers find due work across tenants on a separate svc_maintenance pool.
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

// EnsurePartitions keeps last month's to the month after next's partitions in place
// (db/dispatcher/0003_runtime.sql).
func (s *Store) EnsurePartitions(ctx context.Context) (int, error) {
	var n int
	err := s.app.QueryRow(ctx, `SELECT ensure_dispatcher_partitions()`).Scan(&n)
	return n, err
}

// Work is one row whose time has come. EndpointID is set for webhook deliveries.
type Work struct{ TenantID, ID, EndpointID string }

func work(rows pgx.Rows, err error) ([]Work, error) {
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Work, error) {
		var w Work
		err := r.Scan(&w.TenantID, &w.ID, &w.EndpointID)
		return w, err
	})
}

// Lane says which due deliveries a worker has room for.
type Lane struct {
	Troubled      bool     // endpoints that failed last time or are in Slow; otherwise all the others
	Slow          []string // endpoints
	BusyEndpoints []string // left out
	Tenants       []string // tenants with requests open in this lane
	Open          []int    // and how many each has
	PerEndpoint   int
	PerTenant     int
	Limit         int
}

// DueDeliveries lists due deliveries of active endpoints across tenants, with a bound for each endpoint and
// tenant. Whoever has the fewest requests open comes first, so however many tenants have a backlog, one
// without gets the next free slot. It steps through the endpoints that have something waiting
// and never visits the idle ones, which are nearly all of them.
func (s *Store) DueDeliveries(ctx context.Context, l Lane) ([]Work, error) {
	return work(s.maint.Query(ctx, `
		WITH RECURSIVE waiting AS (
		  (SELECT tenant_id, endpoint_id FROM webhook_deliveries
		    WHERE status IN ('pending', 'failed', 'delivering') ORDER BY tenant_id, endpoint_id LIMIT 1)
		  UNION ALL
		  SELECT n.tenant_id, n.endpoint_id FROM waiting p CROSS JOIN LATERAL (
		    SELECT w.tenant_id, w.endpoint_id FROM webhook_deliveries w
		     WHERE w.status IN ('pending', 'failed', 'delivering') AND (w.tenant_id, w.endpoint_id) > (p.tenant_id, p.endpoint_id)
		     ORDER BY w.tenant_id, w.endpoint_id LIMIT 1) n
		), due AS (
		  SELECT d.tenant_id, d.id, e.id AS endpoint_id, d.next_attempt_at,
		         row_number() OVER (PARTITION BY d.tenant_id ORDER BY d.next_attempt_at) AS turn
		    FROM waiting p
		    JOIN webhook_endpoints e ON e.tenant_id = p.tenant_id AND e.id = p.endpoint_id
		   CROSS JOIN LATERAL (
		         SELECT w.tenant_id, w.id, w.next_attempt_at FROM webhook_deliveries w
		          WHERE w.tenant_id = e.tenant_id AND w.endpoint_id = e.id
		            AND w.status IN ('pending', 'failed', 'delivering') AND w.next_attempt_at <= now()
		          ORDER BY w.next_attempt_at LIMIT $5) d
		   WHERE e.status = 'active' AND (e.failure_streak > 0 OR e.id = ANY($2::uuid[])) = $1
		     AND e.id <> ALL ($3::uuid[])
		)
		SELECT due.tenant_id::text, due.id::text, due.endpoint_id::text
		  FROM due LEFT JOIN unnest($4::uuid[], $8::int[]) AS o (tenant_id, open) ON o.tenant_id = due.tenant_id
		 WHERE due.turn + coalesce(o.open, 0) <= $6
		 ORDER BY due.turn + coalesce(o.open, 0), due.next_attempt_at LIMIT $7`,
		l.Troubled, l.Slow, l.BusyEndpoints, l.Tenants, l.PerEndpoint, l.PerTenant, l.Limit, l.Open))
}

// DueMessages lists messages to send, and sends whose worker never came back, longest waiting first.
func (s *Store) DueMessages(ctx context.Context, limit int) ([]Work, error) {
	return work(s.maint.Query(ctx, `
		SELECT tenant_id::text, id::text, '' FROM customer_messages
		 WHERE status IN ('pending', 'failed', 'sending') AND next_attempt_at <= now()
		 ORDER BY next_attempt_at LIMIT $1`, limit))
}

// HasRole reports whether a principal holds one of roles for the merchant or tenant-wide. An empty
// merchant asks for a tenant-wide role; an empty roles list means any role.
func (tx Tx) HasRole(ctx context.Context, principalType, principalID, merchantID string, roles []string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
		  SELECT 1 FROM replica_role_bindings
		   WHERE tenant_id = $5 AND principal_type = $1 AND principal_id = $2::uuid AND NOT revoked
		     AND (coalesce(cardinality($3::text[]), 0) = 0 OR role = ANY($3)) -- a nil slice arrives as NULL
		     AND (merchant_id IS NULL OR merchant_id = nullif($4, '')::uuid))`,
		principalType, principalID, roles, merchantID, tx.TenantID).Scan(&ok)
	return ok, err
}

// MerchantStatus is the merchant's status in the tenancy replica, or "" when it is unknown.
func (tx Tx) MerchantStatus(ctx context.Context, merchantID string) (string, error) {
	var status string
	err := tx.QueryRow(ctx, `SELECT status FROM replica_merchants WHERE tenant_id = $1 AND id = $2::uuid`, tx.TenantID, merchantID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return status, err
}

// FirstDelivery records a consumed message in the transaction of its effects; false means it was
// already applied.
func (tx Tx) FirstDelivery(ctx context.Context, consumer, messageID string) (bool, error) {
	tag, err := tx.Exec(ctx, `INSERT INTO inbox_messages (consumer, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
		consumer, messageID)
	return tag.RowsAffected() == 1, err
}

// AppendOutbox writes an event; the relay publishes it after commit.
func (tx Tx) AppendOutbox(ctx context.Context, r outbox.Row) error {
	_, err := tx.Exec(ctx, `INSERT INTO outbox_events (tenant_id, topic, partition_key, event_type, payload)
		VALUES ($1, $2, $3, $4, $5)`, tx.TenantID, r.Topic, r.PartitionKey, r.EventType, r.Payload)
	return err
}

// Response is a stored HTTP outcome.
type Response struct {
	Status int
	Body   []byte
	// Replay is what a repeat of the request gets when it differs from Body: a secret is shown once, so it
	// is not in the stored answer.
	Replay []byte
}

// ErrKeyReused means an idempotency key came back with a different request.
var ErrKeyReused = errors.New("store: idempotency key reused with a different request")

const idempotencyTTL = 24 * time.Hour

// Idempotent runs fn once per (scope, key) within the TTL: a repeat with the same request hash replays the
// stored response instead of running fn again. The record is written in fn's transaction, so it exists
// exactly when fn's effects do; two concurrent first attempts serialise on the key. Only successful
// outcomes are stored: a refused request can be corrected and retried with the same key. An empty key runs
// fn without a record. mayReplay judges a stored response before it is replayed: a caller who has since lost
// access must not get it back.
func (s *Store) Idempotent(ctx context.Context, tenantID, scope, key string, requestHash []byte,
	mayReplay func(Tx, []byte) error, fn func(Tx) (Response, error)) (res Response, replayed bool, err error) {
	err = s.InTenant(ctx, tenantID, func(tx Tx) (err error) {
		if key == "" {
			res, err = fn(tx)
			return err
		}
		// The lock is held to the end of the transaction, so nobody else can write this key's record.
		if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, tenantID+"\n"+scope+"\n"+key); err != nil {
			return err
		}
		var hash []byte
		err = tx.QueryRow(ctx, `
			SELECT request_hash, response_status, response_body FROM idempotency_records
			 WHERE tenant_id = $1 AND scope = $2 AND idempotency_key = $3 AND status = 'completed' AND expires_at > now()`,
			tenantID, scope, key).Scan(&hash, &res.Status, &res.Body)
		if err == nil {
			if !bytes.Equal(hash, requestHash) {
				return ErrKeyReused
			}
			replayed = true
			return mayReplay(tx, res.Body)
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if res, err = fn(tx); err != nil {
			return err
		}
		stored := res.Body
		if res.Replay != nil {
			stored = res.Replay
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO idempotency_records (tenant_id, scope, idempotency_key, request_hash, status,
			                                 response_status, response_body, expires_at)
			VALUES ($1, $2, $3, $4, 'completed', $5, $6, now() + $7::interval)
			ON CONFLICT (tenant_id, scope, idempotency_key) DO UPDATE -- an expired record
			   SET request_hash = EXCLUDED.request_hash, status = 'completed', response_status = EXCLUDED.response_status,
			       response_body = EXCLUDED.response_body, created_at = now(), expires_at = EXCLUDED.expires_at`,
			tenantID, scope, key, requestHash, res.Status, stored, idempotencyTTL.String())
		return err
	})
	return res, replayed, err
}

// SQLState returns the error's SQLSTATE, or "".
func SQLState(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.Code
	}
	return ""
}

// LogError is an error as it may be logged: a database error can quote row values, so only its codes.
func LogError(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return "database error " + pg.Code + " " + pg.ConstraintName
	}
	return err.Error()
}
