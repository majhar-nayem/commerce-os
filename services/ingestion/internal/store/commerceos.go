package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The commerceos connector's tables (db/ingestion/0004, Part 05 §5.14.12).

// OrderVersion is one version of a store order, as it was announced.
type OrderVersion struct {
	OrderID        string
	Version        int
	MerchantID     string
	EventID        string
	Payload        []byte   // JSON; the connector's own format
	PaymentIntents []string // what the tenders name
	StoredValues   []string
}

// StageOrder keeps an order version until it is imported; false means it was already known.
func (tx Tx) StageOrder(ctx context.Context, v OrderVersion) (bool, error) {
	tag, err := tx.Exec(ctx, `
		INSERT INTO commerceos_order_versions (tenant_id, order_id, version, merchant_id, event_id, payload,
		                                       payment_intents, stored_values)
		VALUES (app_current_tenant(), $1, $2, $3, $4, $5::jsonb, $6::uuid[], $7::uuid[])
		ON CONFLICT (tenant_id, order_id, version) DO NOTHING`,
		v.OrderID, v.Version, v.MerchantID, v.EventID, string(v.Payload), nonNil(v.PaymentIntents), nonNil(v.StoredValues))
	return tag.RowsAffected() == 1, err
}

// StageIntent keeps which provider account a payment intent belongs to.
func (tx Tx) StageIntent(ctx context.Context, intentID, merchantID, accountID string) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO commerceos_payment_intents (tenant_id, payment_intent_id, merchant_id, provider_account_id)
		VALUES (app_current_tenant(), $1, $2, $3) ON CONFLICT DO NOTHING`, intentID, merchantID, accountID)
	return err
}

// StageStoredValue keeps what kind of instrument a stored-value account is.
func (tx Tx) StageStoredValue(ctx context.Context, accountID, kind string) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO commerceos_stored_values (tenant_id, account_id, account_kind)
		VALUES (app_current_tenant(), $1, $2) ON CONFLICT DO NOTHING`, accountID, kind)
	return err
}

// usable holds for an account a the connector may write its merchant's orders to.
const usable = `a.provider = 'commerceos' AND a.account_kind = 'order_source' AND a.status = 'active'
		   AND NOT EXISTS (SELECT 1 FROM commerceos_sources s WHERE s.tenant_id = a.tenant_id
		                      AND s.merchant_id = a.merchant_id AND s.provider_account_id <> a.id)`

// OrderSource is a merchant's `commerceos` account: where its own orders are recorded.
type OrderSource struct{ TenantID, MerchantID, AccountID string }

// WaitingSources lists the active commerceos accounts whose merchant has orders waiting, in (tenant,
// merchant) order after the given one. It reads across tenants, so it runs on the maintenance pool. A
// merchant stays on the account of its first import (BindSource); before that, its oldest one is taken (IDs
// are time-ordered).
func WaitingSources(ctx context.Context, maint *pgxpool.Pool, after OrderSource, limit int) ([]OrderSource, error) {
	const zero = "00000000-0000-0000-0000-000000000000"
	if after.TenantID == "" {
		after.TenantID, after.MerchantID = zero, zero
	}
	rows, err := maint.Query(ctx, `
		SELECT DISTINCT ON (a.tenant_id, a.merchant_id) a.tenant_id::text, a.merchant_id::text, a.id::text
		  FROM replica_provider_accounts a
		 WHERE `+usable+`
		   AND (a.tenant_id, a.merchant_id) > ($1::uuid, $2::uuid)
		   AND EXISTS (SELECT 1 FROM commerceos_order_versions v
		                WHERE v.tenant_id = a.tenant_id AND v.merchant_id = a.merchant_id AND v.status = 'pending')
		 ORDER BY a.tenant_id, a.merchant_id, a.id
		 LIMIT $3`, after.TenantID, after.MerchantID, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (OrderSource, error) {
		var s OrderSource
		return s, r.Scan(&s.TenantID, &s.MerchantID, &s.AccountID)
	})
}

// Stranded lists merchants whose orders have waited longer than age with no account to go to: it was never
// created, or it is disabled (AccountID is then the account they were recorded on). Across tenants.
func Stranded(ctx context.Context, maint *pgxpool.Pool, age time.Duration, limit int) ([]OrderSource, error) {
	rows, err := maint.Query(ctx, `
		SELECT w.tenant_id::text, w.merchant_id::text, coalesce(b.provider_account_id::text, '')
		  FROM (SELECT DISTINCT tenant_id, merchant_id FROM commerceos_order_versions
		         WHERE status = 'pending' AND received_at < now() - $1::interval) w
		  LEFT JOIN commerceos_sources b ON b.tenant_id = w.tenant_id AND b.merchant_id = w.merchant_id
		 WHERE NOT EXISTS (SELECT 1 FROM replica_provider_accounts a
		                    WHERE a.tenant_id = w.tenant_id AND a.merchant_id = w.merchant_id AND `+usable+`)
		 ORDER BY w.tenant_id, w.merchant_id LIMIT $2`, age.String(), limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (OrderSource, error) {
		var s OrderSource
		return s, r.Scan(&s.TenantID, &s.MerchantID, &s.AccountID)
	})
}

// BindSource fixes the merchant's orders to this account. ErrConflict means they belong to another one.
func (tx Tx) BindSource(ctx context.Context, merchantID, accountID string) error {
	if _, err := tx.Exec(ctx, `
		INSERT INTO commerceos_sources (tenant_id, merchant_id, provider_account_id)
		VALUES (app_current_tenant(), $1, $2) ON CONFLICT DO NOTHING`, merchantID, accountID); err != nil {
		return err
	}
	var bound string
	if err := tx.QueryRow(ctx, `SELECT provider_account_id::text FROM commerceos_sources
		 WHERE tenant_id = app_current_tenant() AND merchant_id = $1`, merchantID).Scan(&bound); err != nil {
		return err
	}
	if bound != accountID {
		return ErrConflict
	}
	return nil
}

// everythingKnown holds for an order version whose tenders name only intents and accounts we have heard of.
const everythingKnown = `
	NOT EXISTS (SELECT 1 FROM unnest(v.payment_intents) AS i(id) WHERE NOT EXISTS (
	  SELECT 1 FROM commerceos_payment_intents p WHERE p.tenant_id = v.tenant_id AND p.payment_intent_id = i.id))
	AND NOT EXISTS (SELECT 1 FROM unnest(v.stored_values) AS i(id) WHERE NOT EXISTS (
	  SELECT 1 FROM commerceos_stored_values s WHERE s.tenant_id = v.tenant_id AND s.account_id = i.id))`

// ReadyOrders returns up to limit waiting versions whose tenders are all known, by order and version. That is
// the natural-key order imports write in only per order; the account lock is what prevents deadlocks.
func (tx Tx) ReadyOrders(ctx context.Context, merchantID string, limit int) ([]OrderVersion, error) {
	rows, err := tx.Query(ctx, `
		SELECT v.order_id::text, v.version, v.merchant_id::text, v.event_id::text, v.payload::text,
		       v.payment_intents::text[], v.stored_values::text[]
		  FROM commerceos_order_versions v
		 WHERE v.tenant_id = app_current_tenant() AND v.merchant_id = $1 AND v.status = 'pending' AND `+everythingKnown+`
		 ORDER BY v.order_id, v.version LIMIT $2`, merchantID, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (OrderVersion, error) {
		var v OrderVersion
		var payload string
		err := r.Scan(&v.OrderID, &v.Version, &v.MerchantID, &v.EventID, &payload, &v.PaymentIntents, &v.StoredValues)
		v.Payload = []byte(payload)
		return v, err
	})
}

// HeldOrders counts the versions that have waited longer than age for an event that names what paid them.
func (tx Tx) HeldOrders(ctx context.Context, merchantID string, age time.Duration) (int, error) {
	var n int
	err := tx.QueryRow(ctx, `
		SELECT count(*) FROM commerceos_order_versions v
		 WHERE v.tenant_id = app_current_tenant() AND v.merchant_id = $1 AND v.status = 'pending'
		   AND v.received_at < now() - $2::interval AND NOT (`+everythingKnown+`)`, merchantID, age.String()).Scan(&n)
	return n, err
}

// Intent is what payments said about a payment intent.
type Intent struct{ MerchantID, AccountID string }

// Known is what the other topics said about the tenders of a batch, by ID.
type Known struct {
	Intents      map[string]Intent
	StoredValues map[string]string // account ID -> gift_card | store_credit
}

// KnownTenders reads it.
func (tx Tx) KnownTenders(ctx context.Context, vs []OrderVersion) (Known, error) {
	k := Known{Intents: map[string]Intent{}, StoredValues: map[string]string{}}
	var intents, accounts []string
	for _, v := range vs {
		intents, accounts = append(intents, v.PaymentIntents...), append(accounts, v.StoredValues...)
	}
	rows, err := tx.Query(ctx, `
		SELECT payment_intent_id::text, merchant_id::text, provider_account_id::text FROM commerceos_payment_intents
		 WHERE tenant_id = app_current_tenant() AND payment_intent_id = ANY($1::uuid[])`, nonNil(intents))
	if err != nil {
		return k, err
	}
	var id string
	var in Intent
	if _, err := pgx.ForEachRow(rows, []any{&id, &in.MerchantID, &in.AccountID}, func() error {
		k.Intents[id] = in
		return nil
	}); err != nil {
		return k, err
	}
	rows, err = tx.Query(ctx, `
		SELECT account_id::text, account_kind FROM commerceos_stored_values
		 WHERE tenant_id = app_current_tenant() AND account_id = ANY($1::uuid[])`, nonNil(accounts))
	if err != nil {
		return k, err
	}
	var kind string
	_, err = pgx.ForEachRow(rows, []any{&id, &kind}, func() error {
		k.StoredValues[id] = kind
		return nil
	})
	return k, err
}

// LastImported returns the highest imported version of each order that has one.
func (tx Tx) LastImported(ctx context.Context, orderIDs []string) (map[string]int, error) {
	rows, err := tx.Query(ctx, `
		SELECT order_id::text, max(version) FROM commerceos_order_versions
		 WHERE tenant_id = app_current_tenant() AND order_id = ANY($1::uuid[]) AND status = 'imported'
		 GROUP BY order_id`, nonNil(orderIDs))
	if err != nil {
		return nil, err
	}
	last := map[string]int{}
	var id string
	var version int
	_, err = pgx.ForEachRow(rows, []any{&id, &version}, func() error {
		last[id] = version
		return nil
	})
	return last, err
}

// StillWaiting reports whether none of an import's versions was settled since they were read.
func (tx Tx) StillWaiting(ctx context.Context, vs []OrderVersion) (bool, error) {
	ids, versions := make([]string, len(vs)), make([]int, len(vs))
	for i, v := range vs {
		ids[i], versions[i] = v.OrderID, v.Version
	}
	var n int
	err := tx.QueryRow(ctx, `
		SELECT count(*) FROM commerceos_order_versions v
		  JOIN unnest($1::uuid[], $2::int[]) AS d(order_id, version) ON v.order_id = d.order_id AND v.version = d.version
		 WHERE v.tenant_id = app_current_tenant() AND v.status = 'pending'`, ids, versions).Scan(&n)
	return n == len(vs), err
}

// Settled is what became of one order version.
type Settled struct {
	OrderID string
	Version int
	Refused bool
}

// SettleOrders ends the wait of an import's versions. ErrConflict means another replica settled one first.
func (tx Tx) SettleOrders(ctx context.Context, importID string, done []Settled) error {
	ids, versions, statuses := make([]string, len(done)), make([]int, len(done)), make([]string, len(done))
	for i, d := range done {
		ids[i], versions[i], statuses[i] = d.OrderID, d.Version, "imported"
		if d.Refused {
			statuses[i] = "refused"
		}
	}
	tag, err := tx.Exec(ctx, `
		UPDATE commerceos_order_versions v SET status = d.status, import_id = $1, payload = NULL
		  FROM unnest($2::uuid[], $3::int[], $4::text[]) AS d(order_id, version, status)
		 WHERE v.tenant_id = app_current_tenant() AND v.order_id = d.order_id AND v.version = d.version
		   AND v.status = 'pending'`, importID, ids, versions, statuses)
	if err == nil && int(tag.RowsAffected()) != len(done) {
		return ErrConflict
	}
	return err
}

// CheckTendersNow makes the tenders of each order balance at the end of their own statement instead of at
// commit, so that one bad order can be refused without losing the import it is part of.
func (tx Tx) CheckTendersNow(ctx context.Context) error {
	_, err := tx.Exec(ctx, `SET CONSTRAINTS order_tenders_balance IMMEDIATE`)
	return err
}

// Attempt runs fn in a savepoint: its error undoes only what fn did.
func (tx Tx) Attempt(ctx context.Context, fn func(Tx) error) error {
	return pgx.BeginFunc(ctx, tx.Tx, func(sp pgx.Tx) error { return fn(Tx{Tx: sp, TenantID: tx.TenantID}) })
}

// TenderRefusal reports that the database refused an order because of its content: a rule between the
// revisions of one order, or something wrong with a single row (named: a constraint, or the SQLSTATE of a
// value out of range). Any other failure, a missing partition say, is not about the order.
func TenderRefusal(err error) (constraint string, ok bool) {
	var pg *pgconn.PgError
	switch {
	case errors.Is(err, ErrTendersDropped):
		return "", true
	case !errors.As(err, &pg):
		return "", false
	case strings.HasPrefix(pg.Code, "22"):
		return "sqlstate_" + pg.Code, true
	case pg.Code != "23514":
		return "", false
	}
	return pg.ConstraintName, pg.ConstraintName != "" || strings.Contains(pg.Where, "order_tenders_")
}

// nonNil keeps an empty list from being sent as NULL.
func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}
