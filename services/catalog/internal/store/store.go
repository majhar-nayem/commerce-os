// Package store is the Postgres adapter of the catalog service (schema: db/catalog, db/shared). Tenant
// work runs in transactions that set app.tenant_id locally, so row-level security decides what the
// service sees; the schedule's cross-tenant read uses a separate svc_maintenance pool.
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

// Store runs tenant-scoped transactions on the app pool (app_rw) and the schedule's lookups on the
// maintenance pool (svc_maintenance, BYPASSRLS).
type Store struct {
	app   *pgxpool.Pool
	maint *pgxpool.Pool
}

// New wraps the pools. maint may be nil for processes that do not run the schedule.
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

// Due is one scheduled product whose publish time has come.
type Due struct{ TenantID, ProductID string }

// DueToPublish lists scheduled products of active merchants whose publish time has passed, oldest
// first, across tenants. A suspended merchant's products wait (they would only fail) instead of filling
// every batch and starving other tenants. It reads only the scheduling columns it is granted
// (db/catalog/0002_runtime.sql) and the tenancy replica.
func (s *Store) DueToPublish(ctx context.Context, limit int) ([]Due, error) {
	rows, err := s.maint.Query(ctx, `
		SELECT p.tenant_id::text, p.id::text
		  FROM products p JOIN replica_merchants r
		    ON r.tenant_id = p.tenant_id AND r.id = p.merchant_id AND r.status = 'active'
		 WHERE p.status = 'scheduled' AND p.publish_at <= now()
		 ORDER BY p.publish_at LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Due, error) {
		var d Due
		err := r.Scan(&d.TenantID, &d.ProductID)
		return d, err
	})
}

// HasRole reports whether a principal holds one of roles for the merchant or tenant-wide. An empty
// roles list means any role.
func (tx Tx) HasRole(ctx context.Context, principalType, principalID, merchantID string, roles []string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
		  SELECT 1 FROM replica_role_bindings
		   WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked
		     AND (coalesce(cardinality($3::text[]), 0) = 0 OR role = ANY($3)) -- a nil slice arrives as NULL
		     AND (merchant_id IS NULL OR merchant_id = $4::uuid))`,
		principalType, principalID, roles, merchantID).Scan(&ok)
	return ok, err
}

// MerchantStatus is the merchant's status in the tenancy replica, or "" when it is unknown.
func (tx Tx) MerchantStatus(ctx context.Context, merchantID string) (string, error) {
	var status string
	err := tx.QueryRow(ctx, `SELECT status FROM replica_merchants WHERE id = $1::uuid`, merchantID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return status, err
}

// HasAnyRole reports whether a principal still holds any role in the tenant.
func (tx Tx) HasAnyRole(ctx context.Context, principalType, principalID string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM replica_role_bindings
		                WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked)`,
		principalType, principalID).Scan(&ok)
	return ok, err
}

// LockCategories serialises everything that changes which category paths a merchant's products carry:
// creating, moving or deleting categories, and filing products into them. Taken before any product row,
// it keeps a category change from missing a product filed meanwhile (whose event would carry the old
// path) and keeps the deferred parent/child checks free of write skew.
func (tx Tx) LockCategories(ctx context.Context, merchantID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 1))`,
		"catalog.categories\n"+tx.TenantID+"\n"+merchantID)
	return err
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

// Response is a stored HTTP outcome.
type Response struct {
	Status int
	Body   []byte
}

// ErrKeyReused means an idempotency key came back with a different request.
var ErrKeyReused = errors.New("store: idempotency key reused with a different request")

const idempotencyTTL = 24 * time.Hour

// Idempotent runs fn once per (scope, key) within the TTL: a repeat with the same request hash
// replays the stored response instead of running fn again. The record is written in fn's transaction,
// so it exists exactly when fn's effects do; two concurrent first attempts serialise on the key and
// the loser replays the winner's response. Only successful (2xx) outcomes are stored: a refused
// request can be corrected and retried with the same key. An empty key runs fn without a record.
//
// mayReplay runs before a stored response is replayed: a caller who has since lost access must not get
// the stored body back.
func (s *Store) Idempotent(ctx context.Context, tenantID, scope, key string, requestHash []byte,
	mayReplay func(Tx) error, fn func(Tx) (Response, error)) (res Response, replayed bool, err error) {
	if key == "" {
		err = s.InTenant(ctx, tenantID, func(tx Tx) error {
			res, err = fn(tx)
			return err
		})
		return res, false, err
	}
	for attempt := 0; attempt < 2; attempt++ {
		var stored *Response
		err = s.InTenant(ctx, tenantID, func(tx Tx) error {
			// Concurrent attempts with one key queue here, so the second sees the first's record
			// instead of running fn and failing on what the first created (a handle, a SKU).
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
				tx.TenantID+"\n"+scope+"\n"+key); err != nil { // text cannot hold NUL; keys are printable
				return err
			}
			stored, err = lookup(ctx, tx, scope, key, requestHash)
			if err != nil {
				return err
			}
			if stored != nil {
				if mayReplay != nil {
					return mayReplay(tx)
				}
				return nil
			}
			if res, err = fn(tx); err != nil || res.Status >= 300 {
				return err
			}
			tag, err := tx.Exec(ctx, `
				INSERT INTO idempotency_records (tenant_id, scope, idempotency_key, request_hash, status,
				                                 response_status, response_body, expires_at)
				VALUES ($1, $2, $3, $4, 'completed', $5, $6, now() + $7::interval)
				ON CONFLICT (tenant_id, scope, idempotency_key) DO UPDATE
				   SET request_hash = EXCLUDED.request_hash, status = 'completed', response_status = EXCLUDED.response_status,
				       response_body = EXCLUDED.response_body, created_at = now(), expires_at = EXCLUDED.expires_at
				 WHERE idempotency_records.expires_at <= now()`,
				tx.TenantID, scope, key, requestHash, res.Status, res.Body, idempotencyTTL.String())
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return errRaced // a live record appeared meanwhile: undo fn and replay it
			}
			return nil
		})
		switch {
		case errors.Is(err, errRaced) || IsUniqueViolation(err) && isIdempotencyConflict(err):
			continue
		case err != nil:
			return Response{}, false, err
		case stored != nil:
			return *stored, true, nil
		default:
			return res, false, nil
		}
	}
	return Response{}, false, errors.New("store: idempotency record kept changing")
}

var errRaced = errors.New("store: idempotency race")

func lookup(ctx context.Context, tx Tx, scope, key string, requestHash []byte) (*Response, error) {
	var hash []byte
	var r Response
	err := tx.QueryRow(ctx, `
		SELECT request_hash, response_status, response_body FROM idempotency_records
		 WHERE tenant_id = $3 AND scope = $1 AND idempotency_key = $2 AND status = 'completed' AND expires_at > now()`,
		scope, key, tx.TenantID).Scan(&hash, &r.Status, &r.Body)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(hash, requestHash) {
		return nil, ErrKeyReused
	}
	return &r, nil
}

// IsUniqueViolation reports SQLSTATE 23505.
func IsUniqueViolation(err error) bool { return SQLState(err) == "23505" }

func isIdempotencyConflict(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.TableName == "idempotency_records"
}

// SQLState returns the error's SQLSTATE, or "".
func SQLState(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.Code
	}
	return ""
}

// Constraint returns the name of the constraint a database error names, or "".
func Constraint(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.ConstraintName
	}
	return ""
}
