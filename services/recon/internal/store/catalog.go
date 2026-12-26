package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/majhar-nayem/commerce-os/libs/go/recon"
)

// Scope is a reconciliation scope at its current version (D1).
type Scope struct {
	ID                   string     `json:"id"`
	MerchantID           string     `json:"merchant_id"`
	Name                 string     `json:"name"`
	Version              int        `json:"version"`
	AccountIDs           []string   `json:"account_ids"`
	HeadRunID            *string    `json:"head_run_id"`
	HeadOpenItemsHash    []byte     `json:"-"`
	ActiveRuleSetVersion *string    `json:"active_rule_set_version_id"`
	Status               string     `json:"status"`
	RerunRequestedAt     *time.Time `json:"-"`
}

const scopeCols = `s.id::text, s.merchant_id::text, s.name, s.current_version, v.member_account_ids::text[],
	s.head_run_id::text, s.head_open_items_hash, s.active_rule_set_version_id::text, s.status, s.rerun_requested_at`

func scanScope(row pgx.Row) (Scope, error) {
	var s Scope
	err := row.Scan(&s.ID, &s.MerchantID, &s.Name, &s.Version, &s.AccountIDs, &s.HeadRunID, &s.HeadOpenItemsHash,
		&s.ActiveRuleSetVersion, &s.Status, &s.RerunRequestedAt)
	return s, notFound(err)
}

// GetScope reads a scope; lock takes the row lock that serialises run requests on the scope.
func (tx Tx) GetScope(ctx context.Context, id string, lock bool) (Scope, error) {
	q := `SELECT ` + scopeCols + ` FROM scopes s
	      JOIN scope_versions v ON v.tenant_id = s.tenant_id AND v.scope_id = s.id AND v.version = s.current_version
	      WHERE s.id = $1::uuid`
	if lock {
		q += ` FOR UPDATE OF s`
	}
	return scanScope(tx.QueryRow(ctx, q, id))
}

// ListScopes reads a merchant's scopes by name.
func (tx Tx) ListScopes(ctx context.Context, merchantID string) ([]Scope, error) {
	rows, err := tx.Query(ctx, `SELECT `+scopeCols+` FROM scopes s
	      JOIN scope_versions v ON v.tenant_id = s.tenant_id AND v.scope_id = s.id AND v.version = s.current_version
	      WHERE s.merchant_id = $1::uuid ORDER BY s.name, s.id LIMIT 200`, merchantID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Scope, error) { return scanScope(r) })
}

// HasStoreAccount reports whether one of the accounts is fed by the store's own orders.
func (tx Tx) HasStoreAccount(ctx context.Context, accountIDs []string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM replica_provider_accounts
		WHERE id = ANY($1::uuid[]) AND provider = 'commerceos')`, accountIDs).Scan(&ok)
	return ok, err
}

// ErrInvalid is a request the data refuses (unknown accounts, wrong merchant).
var ErrInvalid = errors.New("store: invalid")

// CreateScope creates a scope and its version 1 over provider accounts of one merchant.
func (tx Tx) CreateScope(ctx context.Context, merchantID, name string, accountIDs []string, by string) (Scope, error) {
	var n int
	if err := tx.QueryRow(ctx, `
		SELECT count(*) FROM replica_provider_accounts
		 WHERE id = ANY($1::uuid[]) AND merchant_id = $2::uuid AND status = 'active'`,
		accountIDs, merchantID).Scan(&n); err != nil {
		return Scope{}, err
	}
	if n != len(accountIDs) {
		return Scope{}, fmt.Errorf("%w: every account must be an active account of the merchant", ErrInvalid)
	}
	var id string
	err := tx.QueryRow(ctx, `INSERT INTO scopes (tenant_id, merchant_id, name) VALUES ($1, $2, $3) RETURNING id::text`,
		tx.TenantID, merchantID, name).Scan(&id)
	if IsUniqueViolation(err) {
		return Scope{}, fmt.Errorf("%w: the merchant already has a scope named %q", ErrConflict, name)
	}
	if err != nil {
		return Scope{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO scope_versions (tenant_id, scope_id, version, member_account_ids, created_by)
	                           VALUES ($1, $2, 1, $3::uuid[], $4)`, tx.TenantID, id, accountIDs, by); err != nil {
		return Scope{}, err
	}
	return tx.GetScope(ctx, id, false)
}

// ScopesForAccount lists the active scopes whose current version reconciles the account.
func (tx Tx) ScopesForAccount(ctx context.Context, accountID string) ([]string, error) {
	rows, err := tx.Query(ctx, `
		SELECT s.id::text FROM scopes s
		  JOIN scope_versions v ON v.tenant_id = s.tenant_id AND v.scope_id = s.id AND v.version = s.current_version
		 WHERE s.status = 'active' AND $1::uuid = ANY (v.member_account_ids)
		 ORDER BY s.id`, accountID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// RuleSetVersion is one immutable rule-set version.
type RuleSetVersion struct {
	ID         string          `json:"id"`
	RuleSetID  string          `json:"rule_set_id"`
	ScopeID    string          `json:"scope_id"`
	Name       string          `json:"rule_set_name"`
	Version    int             `json:"version"`
	Status     string          `json:"status"`
	Definition json.RawMessage `json:"definition"`
	Hash       []byte          `json:"-"`
}

const rsvCols = `v.id::text, v.rule_set_id::text, r.scope_id::text, r.name, v.version, v.status, v.definition, v.version_hash`

// GetRuleSetVersion reads a version; lock takes its row lock.
func (tx Tx) GetRuleSetVersion(ctx context.Context, id string, lock bool) (RuleSetVersion, error) {
	q := `SELECT ` + rsvCols + ` FROM rule_set_versions v
	      JOIN rule_sets r ON r.tenant_id = v.tenant_id AND r.id = v.rule_set_id WHERE v.id = $1::uuid`
	if lock {
		q += ` FOR UPDATE OF v`
	}
	var v RuleSetVersion
	err := tx.QueryRow(ctx, q, id).Scan(&v.ID, &v.RuleSetID, &v.ScopeID, &v.Name, &v.Version, &v.Status, &v.Definition, &v.Hash)
	return v, notFound(err)
}

// CreateRuleSetVersion adds a draft version (creating the named rule set on first use) and its
// queryable rule projection, in the caller's transaction.
func (tx Tx) CreateRuleSetVersion(ctx context.Context, scopeID, name string, rs recon.RuleSet, canonical []byte,
	hash [32]byte, by string) (RuleSetVersion, error) {
	// rule_sets is insert-only for the runtime role; a transaction lock on the (scope, name) pair
	// serialises creating the set and numbering its versions.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('recon.rule_set:' || $1 || ':' || $2, 0))`,
		scopeID, name); err != nil {
		return RuleSetVersion{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO rule_sets (tenant_id, scope_id, name) VALUES ($1, $2, $3)
	                           ON CONFLICT (tenant_id, scope_id, name) DO NOTHING`, tx.TenantID, scopeID, name); err != nil {
		return RuleSetVersion{}, err
	}
	var setID string
	if err := tx.QueryRow(ctx, `SELECT id::text FROM rule_sets WHERE scope_id = $1::uuid AND name = $2`, scopeID, name).
		Scan(&setID); err != nil {
		return RuleSetVersion{}, err
	}
	var id string
	if err := tx.QueryRow(ctx, `
		INSERT INTO rule_set_versions (tenant_id, rule_set_id, version, definition, version_hash, created_by)
		SELECT $1, $2, coalesce(max(version), 0) + 1, $3, $4, $5 FROM rule_set_versions WHERE rule_set_id = $2::uuid
		RETURNING id::text`, tx.TenantID, setID, canonical, hash[:], by).Scan(&id); err != nil {
		return RuleSetVersion{}, err
	}
	b := &pgx.Batch{}
	for _, r := range rs.Rules {
		def, err := json.Marshal(r)
		if err != nil {
			return RuleSetVersion{}, err
		}
		b.Queue(`INSERT INTO matching_rules (tenant_id, rule_set_version_id, rule_key, priority, kind, left_source,
		         right_source, confidence_class, tolerance_abs_minor, tolerance_bps, definition)
		         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
			tx.TenantID, id, r.Key, r.Priority, r.Kind, r.Left.Record, r.Right.Record, r.Confidence,
			r.Amount.AbsMinor, r.Amount.Bps, def)
	}
	if err := tx.SendBatch(ctx, b).Close(); err != nil {
		var pg *pgconn.PgError
		if errors.As(err, &pg) && (pg.Code == "23505" || pg.Code == "23514") {
			return RuleSetVersion{}, fmt.Errorf("%w: a rule breaks a schema constraint (%s)", ErrInvalid, pg.ConstraintName)
		}
		return RuleSetVersion{}, err
	}
	return tx.GetRuleSetVersion(ctx, id, false)
}

// ActivateRuleSetVersion makes a draft the scope's active version and retires the one it replaces.
func (tx Tx) ActivateRuleSetVersion(ctx context.Context, v RuleSetVersion, by string) error {
	if v.Status != "draft" {
		return fmt.Errorf("%w: version is %s", ErrConflict, v.Status)
	}
	if _, err := tx.Exec(ctx, `
		UPDATE rule_set_versions SET status = 'retired', retired_at = now()
		 WHERE status = 'active' AND rule_set_id IN (SELECT id FROM rule_sets WHERE scope_id = $1::uuid)`, v.ScopeID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE rule_set_versions SET status = 'active', activated_by = $2, activated_at = now()
	                           WHERE id = $1::uuid`, v.ID, by); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE scopes SET active_rule_set_version_id = $2::uuid, updated_at = now() WHERE id = $1::uuid`,
		v.ScopeID, v.ID)
	return err
}

// Ceiling reads the tenant's tolerance ceiling (INV-R-5). Without the tenancy replica the ceiling is
// zero: fail closed, no tolerance at all.
func (tx Tx) Ceiling(ctx context.Context) (recon.Ceiling, error) {
	var c recon.Ceiling
	err := tx.QueryRow(ctx, `SELECT tolerance_ceiling_abs_minor, tolerance_ceiling_bps FROM replica_tenant_settings
	                         WHERE tenant_id = $1::uuid`, tx.TenantID).Scan(&c.AbsMinor, &c.Bps)
	if errors.Is(err, pgx.ErrNoRows) {
		return recon.Ceiling{}, nil
	}
	return c, err
}

// Directive is a stored manual directive.
type Directive struct {
	ID       string   `json:"id"`
	ScopeID  string   `json:"scope_id"`
	Kind     string   `json:"kind"`
	Subjects []string `json:"subjects"`
	// Revisions are the subject revisions that were decided on, by record id.
	Revisions     map[string]int `json:"subject_revisions,omitempty"`
	Justification string         `json:"justification"`
	Author        string         `json:"author"`
	ResolutionID  *string        `json:"resolution_id"`
	Revokes       *string        `json:"revokes_directive_id"`
	CreatedAt     time.Time      `json:"created_at"`
}

type subject struct {
	RecordID string `json:"record_id"`
	Revision int    `json:"revision,omitempty"`
}

// RecordDirective appends a directive. A repeated resolution id returns the directive it created
// first (idempotency for the exceptions service's retries) with created false.
func (tx Tx) RecordDirective(ctx context.Context, d Directive) (Directive, bool, error) {
	subs := make([]subject, len(d.Subjects))
	for i, s := range d.Subjects {
		subs[i] = subject{s, d.Revisions[s]}
	}
	body, err := json.Marshal(subs)
	if err != nil {
		return Directive{}, false, err
	}
	var id string
	err = tx.QueryRow(ctx, `
		INSERT INTO manual_directives (tenant_id, scope_id, kind, subjects, justification, author, resolution_id,
		                               revokes_directive_id, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp())
		ON CONFLICT DO NOTHING
		RETURNING id::text`, tx.TenantID, d.ScopeID, d.Kind, body, d.Justification, d.Author, d.ResolutionID, d.Revokes).Scan(&id)
	created := err == nil
	if errors.Is(err, pgx.ErrNoRows) {
		// A replay of the same resolution, or a second revoke of one directive: return the row that
		// is there; the caller decides whether it is the same request.
		if d.Kind == "revoke" {
			err = tx.QueryRow(ctx, `SELECT id::text FROM manual_directives WHERE revokes_directive_id = $1::uuid`, d.Revokes).Scan(&id)
		} else if d.ResolutionID != nil {
			err = tx.QueryRow(ctx, `SELECT id::text FROM manual_directives WHERE resolution_id = $1::uuid AND kind <> 'revoke'`,
				*d.ResolutionID).Scan(&id)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return Directive{}, false, fmt.Errorf("%w: the directive conflicts with an existing one", ErrConflict)
		}
	}
	if err != nil {
		return Directive{}, false, err
	}
	out, err := tx.GetDirective(ctx, id)
	return out, created, err
}

// GetDirective reads one directive.
func (tx Tx) GetDirective(ctx context.Context, id string) (Directive, error) {
	var d Directive
	var body []byte
	err := tx.QueryRow(ctx, `SELECT id::text, scope_id::text, kind, subjects, justification, author, resolution_id::text,
	                         revokes_directive_id::text, created_at FROM manual_directives WHERE id = $1::uuid`, id).
		Scan(&d.ID, &d.ScopeID, &d.Kind, &body, &d.Justification, &d.Author, &d.ResolutionID, &d.Revokes, &d.CreatedAt)
	if err != nil {
		return Directive{}, notFound(err)
	}
	var subs []subject
	if err := json.Unmarshal(body, &subs); err != nil {
		return Directive{}, err
	}
	d.Subjects = make([]string, 0, len(subs))
	d.Revisions = map[string]int{}
	for _, s := range subs {
		d.Subjects = append(d.Subjects, s.RecordID)
		if s.Revision > 0 {
			d.Revisions[s.RecordID] = s.Revision
		}
	}
	return d, nil
}

// ActiveDirectives are the scope's directives in effect at asOf: created by then and not revoked by
// a revocation created by then. A run reads exactly the set its fingerprint covered (D4, D5).
func (tx Tx) ActiveDirectives(ctx context.Context, scopeID string, asOf time.Time) ([]recon.Directive, error) {
	rows, err := tx.Query(ctx, `
		SELECT d.id::text, d.kind, d.subjects FROM manual_directives d
		 WHERE d.scope_id = $1::uuid AND d.kind <> 'revoke' AND d.created_at <= $2
		   AND NOT EXISTS (SELECT 1 FROM manual_directives r
		                    WHERE r.revokes_directive_id = d.id AND r.created_at <= $2)
		 ORDER BY d.id`, scopeID, asOf)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []recon.Directive
	for rows.Next() {
		var d recon.Directive
		var body []byte
		if err := rows.Scan(&d.ID, &d.Kind, &body); err != nil {
			return nil, err
		}
		var subs []subject
		if err := json.Unmarshal(body, &subs); err != nil {
			return nil, err
		}
		for _, s := range subs {
			d.Subjects = append(d.Subjects, s.RecordID)
			if s.Revision > 0 {
				if d.Revisions == nil {
					d.Revisions = map[string]int{}
				}
				d.Revisions[s.RecordID] = s.Revision
			}
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// Input is one received ImportCommitted fact.
type Input struct {
	ImportID     string
	MerchantID   string
	AccountID    string
	SourceKind   string
	CommitSeq    int64
	SnapshotHash []byte
	SnapshotURI  string
	CommittedAt  time.Time
}

// InsertInput records an input snapshot; a redelivery inserts nothing and reports false.
func (tx Tx) InsertInput(ctx context.Context, in Input) (bool, error) {
	tag, err := tx.Exec(ctx, `
		INSERT INTO input_snapshots (tenant_id, import_id, merchant_id, account_id, source_kind, commit_seq,
		                             snapshot_hash, snapshot_uri, committed_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (tenant_id, import_id) DO NOTHING`,
		tx.TenantID, in.ImportID, in.MerchantID, in.AccountID, in.SourceKind, in.CommitSeq, in.SnapshotHash,
		in.SnapshotURI, in.CommittedAt)
	if err != nil || tag.RowsAffected() == 1 {
		return err == nil, err
	}
	// Already recorded: a redelivery must describe the same import, or the event is corrupt.
	var same bool
	err = tx.QueryRow(ctx, `SELECT account_id = $2::uuid AND merchant_id = $3::uuid AND commit_seq = $4 AND snapshot_hash = $5
	                         FROM input_snapshots WHERE import_id = $1::uuid`,
		in.ImportID, in.AccountID, in.MerchantID, in.CommitSeq, in.SnapshotHash).Scan(&same)
	if err != nil {
		return false, err
	}
	if !same {
		return false, fmt.Errorf("%w: import %s was recorded with other facts", ErrInvalid, in.ImportID)
	}
	return false, nil
}

// InputsAbove lists the input snapshots of the accounts with base < commit_seq <= upTo, in commit order.
func (tx Tx) InputsAbove(ctx context.Context, accountIDs []string, base, upTo int64) ([]Input, error) {
	rows, err := tx.Query(ctx, `
		SELECT import_id::text, merchant_id::text, account_id::text, source_kind, commit_seq, snapshot_hash,
		       snapshot_uri, committed_at
		  FROM input_snapshots
		 WHERE account_id = ANY($1::uuid[]) AND commit_seq > $2 AND commit_seq <= $3
		 ORDER BY commit_seq`, accountIDs, base, upTo)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Input, error) {
		var in Input
		err := r.Scan(&in.ImportID, &in.MerchantID, &in.AccountID, &in.SourceKind, &in.CommitSeq, &in.SnapshotHash,
			&in.SnapshotURI, &in.CommittedAt)
		return in, err
	})
}

// AccountMerchant returns the merchant an account belongs to, from the tenancy replica.
func (tx Tx) AccountMerchant(ctx context.Context, accountID string) (string, error) {
	var m string
	err := tx.QueryRow(ctx, `SELECT merchant_id::text FROM replica_provider_accounts WHERE id = $1::uuid`, accountID).Scan(&m)
	return m, notFound(err)
}

// Covered reports whether a run of one of the scopes already took a watermark at or above seq: its
// head, or a run executing now. An input at seq would then never be read by any later run.
func (tx Tx) Covered(ctx context.Context, scopeIDs []string, seq int64) (bool, error) {
	if len(scopeIDs) == 0 {
		return false, nil
	}
	var covered bool
	// Two probes, each on an index: the heads by primary key, the executing runs by the one-active-
	// run partial index. Never a scan of a scope's run history.
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (
		         SELECT 1 FROM scopes s JOIN reconciliation_runs r ON r.tenant_id = s.tenant_id AND r.id = s.head_run_id
		          WHERE s.id = ANY($1::uuid[]) AND r.input_commit_watermark >= $2)
		    OR EXISTS (
		         SELECT 1 FROM reconciliation_runs r
		          WHERE r.scope_id = ANY($1::uuid[]) AND r.mode = 'live' AND r.status IN ('running', 'completing')
		            AND r.input_commit_watermark >= $2)`, scopeIDs, seq).Scan(&covered)
	return covered, err
}

// MaxCommitSeq is the highest input commit sequence of the accounts (0 if none).
func (tx Tx) MaxCommitSeq(ctx context.Context, accountIDs []string) (int64, error) {
	var n int64
	// One index probe per account (max over an array predicate would scan every row).
	err := tx.QueryRow(ctx, `
		SELECT coalesce(max(x.seq), 0) FROM unnest($1::uuid[]) AS a(id),
		  LATERAL (SELECT commit_seq AS seq FROM input_snapshots WHERE account_id = a.id
		            ORDER BY commit_seq DESC LIMIT 1) x`, accountIDs).Scan(&n)
	return n, err
}
