package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/libs/go/recon"
)

// Run is a reconciliation run, which is also the work-queue entry (Part 08 §8.6).
type Run struct {
	ID                  string
	ScopeID             string
	ScopeVersion        int
	Mode                string
	Status              string
	BaseRunID           *string
	RuleSetVersionID    string
	RuleSetVersionHash  []byte
	DirectiveSetHash    []byte
	InputSnapshotHashes [][]byte
	Watermark           int64
	BaseOpenItemsHash   []byte
	EngineVersion       string
	AsOf                time.Time
	Fingerprint         []byte
	ResultHash          []byte
	OpenItemsHash       []byte
	ResultsURI          *string
	FindingsURI         *string
	FindingsHash        []byte
	Counts              recon.Counts
	Attempt             int
	SupersedeCount      int
	FencingToken        *int64
	RequestedBy         string
	RequestedAt         time.Time
	NotBefore           time.Time
	StartedAt           *time.Time
	CompletedAt         *time.Time
	FailureCode         *string
	FailureDetail       *string
}

const runCols = `id::text, scope_id::text, scope_version, mode, status, base_run_id::text, rule_set_version_id::text,
	rule_set_version_hash, directive_set_hash, input_snapshot_hashes, input_commit_watermark, base_open_items_hash,
	engine_version, as_of, fingerprint, result_hash, open_items_hash, results_uri, findings_uri, findings_hash,
	coalesce(items_total, 0), coalesce(matched_count, 0), coalesce(variance_count, 0), coalesce(proposed_count, 0),
	coalesce(unmatched_count, 0), coalesce(duplicate_count, 0), coalesce(excluded_count, 0),
	attempt, supersede_count, fencing_token, requested_by, requested_at, not_before, started_at, completed_at,
	failure_code, failure_detail`

func scanRun(row pgx.Row) (Run, error) {
	var r Run
	c := &r.Counts
	err := row.Scan(&r.ID, &r.ScopeID, &r.ScopeVersion, &r.Mode, &r.Status, &r.BaseRunID, &r.RuleSetVersionID,
		&r.RuleSetVersionHash, &r.DirectiveSetHash, &r.InputSnapshotHashes, &r.Watermark, &r.BaseOpenItemsHash,
		&r.EngineVersion, &r.AsOf, &r.Fingerprint, &r.ResultHash, &r.OpenItemsHash, &r.ResultsURI, &r.FindingsURI,
		&r.FindingsHash, &c.Items, &c.Matched, &c.Variance, &c.Proposed, &c.Unmatched, &c.Duplicate, &c.Excluded,
		&r.Attempt, &r.SupersedeCount, &r.FencingToken, &r.RequestedBy, &r.RequestedAt, &r.NotBefore, &r.StartedAt,
		&r.CompletedAt, &r.FailureCode, &r.FailureDetail)
	return r, notFound(err)
}

// GetRun reads a run; lock takes its row lock.
func (tx Tx) GetRun(ctx context.Context, id string, lock bool) (Run, error) {
	q := `SELECT ` + runCols + ` FROM reconciliation_runs WHERE id = $1::uuid`
	if lock {
		q += ` FOR UPDATE`
	}
	return scanRun(tx.QueryRow(ctx, q, id))
}

// ListRuns lists a scope's latest runs, newest first.
func (tx Tx) ListRuns(ctx context.Context, scopeID string, limit int) ([]Run, error) {
	rows, err := tx.Query(ctx, `SELECT `+runCols+` FROM reconciliation_runs WHERE scope_id = $1::uuid
	                            ORDER BY requested_at DESC, id DESC LIMIT $2`, scopeID, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Run, error) { return scanRun(r) })
}

// RequestOptions shape a run request.
type RequestOptions struct {
	By             string
	Debounce       time.Duration // a requested run waits this long for more inputs
	MaxWait        time.Duration // but never longer than this after it was first requested
	SupersedeCount int
}

// Request outcomes.
const (
	RequestCreated  = "created"  // a new run was queued
	RequestUpdated  = "updated"  // the queued run now covers the new inputs
	RequestDeferred = "deferred" // a run is executing; a follow-up is queued when it completes
	RequestInactive = "inactive" // the scope is paused or has no active rule set
)

// RequestRun queues a live run of the scope, or folds the request into the one already queued
// (debounce), or marks a follow-up when a run is executing (WF-09 A2). Never two active live runs
// per scope. The run's inputs, as_of and fingerprint are fixed here: a worker executes exactly
// what the fingerprint describes.
//
// Lock order everywhere: a worker holds its run, then takes the scope; a requester holds the scope
// and never waits for a run (SKIP LOCKED: a run it cannot lock is being claimed or executed, and
// gets a follow-up instead). So the two can never wait on each other.
func (tx Tx) RequestRun(ctx context.Context, scopeID string, o RequestOptions) (string, string, error) {
	sc, err := tx.GetScope(ctx, scopeID, true)
	if err != nil {
		return "", "", err
	}
	if sc.Status != "active" || sc.ActiveRuleSetVersion == nil {
		// Keep the request pending: whoever resumes the scope or activates its rules serves it
		// (FollowUp), so work deferred while a run executed is not lost by a pause.
		_, err := tx.Exec(ctx, `UPDATE scopes SET rerun_requested_at = coalesce(rerun_requested_at, clock_timestamp())
		                        WHERE id = $1::uuid`, scopeID)
		return "", RequestInactive, err
	}
	var activeID, activeStatus string
	err = tx.QueryRow(ctx, `SELECT id::text, status FROM reconciliation_runs
	                         WHERE scope_id = $1::uuid AND mode = 'live' AND status IN ('requested', 'running', 'completing')`,
		scopeID).Scan(&activeID, &activeStatus)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", "", err
	}
	if activeStatus == "requested" {
		// Re-check under the row lock; a worker claiming it right now wins.
		err := tx.QueryRow(ctx, `SELECT status FROM reconciliation_runs WHERE id = $1::uuid FOR UPDATE SKIP LOCKED`,
			activeID).Scan(&activeStatus)
		if errors.Is(err, pgx.ErrNoRows) {
			activeStatus = "running"
		} else if err != nil {
			return "", "", err
		}
	}
	if activeStatus == "running" || activeStatus == "completing" {
		_, err := tx.Exec(ctx, `UPDATE scopes SET rerun_requested_at = clock_timestamp() WHERE id = $1::uuid`, scopeID)
		return activeID, RequestDeferred, err
	}
	if activeStatus != "" && activeStatus != "requested" {
		activeID = "" // it ended between the two reads
	}

	var baseWM int64
	var baseOpen []byte
	if sc.HeadRunID != nil {
		if err := tx.QueryRow(ctx, `SELECT input_commit_watermark, open_items_hash FROM reconciliation_runs WHERE id = $1::uuid`,
			*sc.HeadRunID).Scan(&baseWM, &baseOpen); err != nil {
			return "", "", fmt.Errorf("store: head run: %w", err)
		}
	}
	top, err := tx.MaxCommitSeq(ctx, sc.AccountIDs)
	if err != nil {
		return "", "", err
	}
	wm := max(baseWM, top)
	inputs, err := tx.InputsAbove(ctx, sc.AccountIDs, baseWM, wm)
	if err != nil {
		return "", "", err
	}
	rsv, err := tx.GetRuleSetVersion(ctx, *sc.ActiveRuleSetVersion, false)
	if err != nil {
		return "", "", err
	}
	// The clock now, with the scope locked: directives take the same lock and stamp themselves with
	// the clock too, so every directive is either before as_of and visible here, or after it.
	var asOf time.Time
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&asOf); err != nil {
		return "", "", err
	}
	asOf = asOf.UTC().Truncate(time.Microsecond)
	ds, err := tx.ActiveDirectives(ctx, scopeID, asOf)
	if err != nil {
		return "", "", err
	}
	dh, err := recon.DirectiveSetHash(ds)
	if err != nil {
		return "", "", err
	}
	hashes := make([][]byte, len(inputs))
	fpIn := recon.FingerprintInput{ScopeID: sc.ID, ScopeVersion: sc.Version, RuleSetHash: [32]byte(rsv.Hash),
		DirectiveSetHash: dh, AsOf: asOf}
	if len(baseOpen) == 32 {
		fpIn.BaseOpenItems = [32]byte(baseOpen)
	}
	for i, in := range inputs {
		hashes[i] = in.SnapshotHash
		fpIn.InputSnapshots = append(fpIn.InputSnapshots, [32]byte(in.SnapshotHash))
	}
	fp := recon.Fingerprint(fpIn)

	if activeID != "" {
		_, err := tx.Exec(ctx, `
			UPDATE reconciliation_runs
			   SET scope_version = $2, rule_set_version_id = $3, rule_set_version_hash = $4, directive_set_hash = $5,
			       input_snapshot_hashes = $6, input_commit_watermark = $7, as_of = $8, fingerprint = $9, engine_version = $12,
			       -- debounce, but a retry's backoff stands (attempt > 0): imports must not hurry it
			       not_before = CASE WHEN attempt > 0
			                         THEN greatest(not_before, least(requested_at + $10::interval, now() + $11::interval))
			                         ELSE least(requested_at + $10::interval, now() + $11::interval) END,
			       version = version + 1
			 WHERE id = $1::uuid`, activeID, sc.Version, rsv.ID, rsv.Hash, dh[:], hashes, wm, asOf, fp[:],
			o.MaxWait, o.Debounce, recon.EngineVersion)
		if err != nil {
			return "", "", err
		}
		_, err = tx.Exec(ctx, `UPDATE scopes SET rerun_requested_at = NULL WHERE id = $1::uuid`, scopeID)
		return activeID, RequestUpdated, err
	}
	var id string
	err = tx.QueryRow(ctx, `
		INSERT INTO reconciliation_runs (tenant_id, scope_id, scope_version, mode, base_run_id, rule_set_version_id,
		    rule_set_version_hash, directive_set_hash, input_snapshot_hashes, input_commit_watermark,
		    base_open_items_hash, engine_version, as_of, fingerprint, requested_by, not_before, supersede_count)
		VALUES ($1, $2, $3, 'live', $4::uuid, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now() + $15::interval, $16)
		RETURNING id::text`, tx.TenantID, scopeID, sc.Version, sc.HeadRunID, rsv.ID, rsv.Hash, dh[:], hashes, wm,
		nilIfEmpty(baseOpen), recon.EngineVersion, asOf, fp[:], o.By, o.Debounce, o.SupersedeCount).Scan(&id)
	if err != nil {
		return "", "", err
	}
	// The new run covers every input so far: a pending follow-up is served.
	_, err = tx.Exec(ctx, `UPDATE scopes SET rerun_requested_at = NULL WHERE id = $1::uuid`, scopeID)
	return id, RequestCreated, err
}

// FollowUp serves a follow-up that was deferred while a run executed, after that run ended without
// completing (failed, cancelled, superseded past the limit). It takes the scope lock, so call it
// after the run's own lock in the same transaction, or on its own.
func (tx Tx) FollowUp(ctx context.Context, scopeID string, o RequestOptions) error {
	var pending bool
	if err := tx.QueryRow(ctx, `SELECT rerun_requested_at IS NOT NULL FROM scopes WHERE id = $1::uuid FOR UPDATE`,
		scopeID).Scan(&pending); err != nil {
		return notFound(err)
	}
	if !pending {
		return nil
	}
	_, _, err := tx.RequestRun(ctx, scopeID, o)
	return err
}

func nilIfEmpty(b []byte) any {
	if len(b) == 0 {
		return nil
	}
	return b
}

// Claim is a run a worker leased.
type Claim struct {
	TenantID string
	RunID    string
	Token    int64
}

// ErrNoWork means nothing is claimable now.
var ErrNoWork = errors.New("store: no claimable run")

// ClaimRun leases the next due run of any tenant with a fresh fencing token (WF-09). It runs on
// the maintenance pool: the queue is global, the work that follows is tenant-scoped.
func (s *Store) ClaimRun(ctx context.Context, owner string, lease time.Duration) (Claim, error) {
	var c Claim
	// Runs of a paused or archived scope wait in the queue, and so do runs requested by a newer version of
	// the service: only a worker of that version can compute them.
	err := s.maint.QueryRow(ctx, `
		WITH next AS (
		  SELECT r.tenant_id, r.id FROM reconciliation_runs r
		   WHERE r.status = 'requested' AND r.not_before <= now()
		     AND r.engine_version::int <= $3::int
		     AND EXISTS (SELECT 1 FROM scopes s WHERE s.tenant_id = r.tenant_id AND s.id = r.scope_id AND s.status = 'active')
		   ORDER BY r.not_before, r.requested_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED)
		UPDATE reconciliation_runs r
		   SET status = 'running', lease_owner = $1, lease_expires_at = now() + $2::interval,
		       fencing_token = nextval('fencing_token_seq'), attempt = least(r.attempt + 1, 10),
		       started_at = coalesce(r.started_at, now()), version = r.version + 1
		  FROM next WHERE r.tenant_id = next.tenant_id AND r.id = next.id
		RETURNING r.tenant_id::text, r.id::text, r.fencing_token`, owner, lease, recon.EngineVersion).Scan(&c.TenantID, &c.RunID, &c.Token)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, ErrNoWork
	}
	return c, err
}

// MaxAttempts bounds the claims of one run: a run that keeps crashing its worker fails, with
// FailAttemptsCode.
const (
	MaxAttempts      = 5
	FailAttemptsCode = "attempts_exhausted"
)

// ExpiredLeases lists runs whose worker stopped renewing its lease (WF-09: worker crash), across
// tenants. It only reads: each one is then expired in its tenant's transaction (ExpireRun), so the
// status change, its event and any follow-up commit together.
func (s *Store) ExpiredLeases(ctx context.Context, limit int) ([]Claim, error) {
	rows, err := s.maint.Query(ctx, `
		SELECT tenant_id::text, id::text, fencing_token FROM reconciliation_runs
		 WHERE status IN ('running', 'completing') AND lease_expires_at < now()
		 ORDER BY lease_expires_at LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Claim, error) {
		var c Claim
		return c, r.Scan(&c.TenantID, &c.RunID, &c.Token)
	})
}

// ExpireRun returns a run whose lease expired to the queue with backoff; the next claim issues a
// new fencing token, so the old worker's late writes are refused. A run that has used its attempts
// fails instead (a run that kills its worker must not loop forever). It reports the new status, or
// "" when the run was renewed or taken meanwhile.
func (tx Tx) ExpireRun(ctx context.Context, runID string) (Run, string, error) {
	var status string
	err := tx.QueryRow(ctx, `
		UPDATE reconciliation_runs
		   SET status = CASE WHEN attempt >= $2 THEN 'failed' ELSE 'requested' END,
		       failure_code = CASE WHEN attempt >= $2 THEN $3 END,
		       failure_detail = CASE WHEN attempt >= $2 THEN 'the worker stopped renewing its lease on every attempt' END,
		       completed_at = CASE WHEN attempt >= $2 THEN now() END,
		       not_before = now() + make_interval(secs => power(2, attempt)),
		       lease_owner = NULL, lease_expires_at = NULL, version = version + 1
		 WHERE id = $1::uuid AND status IN ('running', 'completing') AND lease_expires_at < now()
		RETURNING status`, runID, MaxAttempts, FailAttemptsCode).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return Run{}, "", nil
	}
	if err != nil {
		return Run{}, "", err
	}
	r, err := tx.GetRun(ctx, runID, false)
	return r, status, err
}

// ErrLeaseLost means the run is no longer this worker's: its lease expired and another worker
// holds it, or it was cancelled. Nothing the worker computed may be written.
var ErrLeaseLost = errors.New("store: run lease lost")

// LockLeased locks a run and checks that this worker still holds it.
func (tx Tx) LockLeased(ctx context.Context, runID string, token int64) (Run, error) {
	r, err := tx.GetRun(ctx, runID, true)
	if err != nil {
		return Run{}, err
	}
	if r.Status != "running" || r.FencingToken == nil || *r.FencingToken != token {
		return Run{}, ErrLeaseLost
	}
	return r, nil
}

// Heartbeat extends the lease; false means it is lost.
func (tx Tx) Heartbeat(ctx context.Context, runID string, token int64, lease time.Duration) (bool, error) {
	tag, err := tx.Exec(ctx, `UPDATE reconciliation_runs SET lease_expires_at = now() + $3::interval
	                          WHERE id = $1::uuid AND fencing_token = $2 AND status = 'running'`, runID, token, lease)
	return tag.RowsAffected() == 1, err
}

// MoveHead is the head compare-and-set (D3, INV-R-8): it succeeds only while the head is still the
// run's base.
//
// The flag is read with FOR UPDATE in its own statement first: a sub-select in the UPDATE's
// RETURNING would read the statement's starting snapshot and miss a deferral committed while the
// UPDATE waited for the row, then clear it, losing the follow-up.
func (tx Tx) MoveHead(ctx context.Context, r Run, openItemsHash []byte) (bool, time.Time, error) {
	var head *string
	var rerun *time.Time
	if err := tx.QueryRow(ctx, `SELECT head_run_id::text, rerun_requested_at FROM scopes WHERE id = $1::uuid FOR UPDATE`,
		r.ScopeID).Scan(&head, &rerun); err != nil {
		return false, time.Time{}, notFound(err)
	}
	if !equalID(head, r.BaseRunID) {
		return false, time.Time{}, nil
	}
	if _, err := tx.Exec(ctx, `UPDATE scopes SET head_run_id = $2::uuid, head_open_items_hash = $3, rerun_requested_at = NULL,
	                           updated_at = now() WHERE id = $1::uuid`, r.ScopeID, r.ID, openItemsHash); err != nil {
		return false, time.Time{}, err
	}
	if rerun == nil {
		return true, time.Time{}, nil
	}
	return true, *rerun, nil
}

func equalID(a, b *string) bool { return (a == nil) == (b == nil) && (a == nil || *a == *b) }

// Completion is what a completed run records.
type Completion struct {
	ResultHash, OpenItemsHash, FindingsHash []byte
	ResultsURI, FindingsURI, OpenItemsURI   string
	OpenItemsCount                          int
	Counts                                  recon.Counts
}

// CompleteRun marks a leased run completed with its hashes and counts, and registers the open-items
// snapshot it produced.
func (tx Tx) CompleteRun(ctx context.Context, r Run, token int64, c Completion) error {
	if _, err := tx.Exec(ctx, `
		INSERT INTO open_items_snapshots (tenant_id, hash, scope_id, run_id, uri, record_count)
		VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, hash) DO NOTHING`,
		tx.TenantID, c.OpenItemsHash, r.ScopeID, r.ID, c.OpenItemsURI, c.OpenItemsCount); err != nil {
		return err
	}
	n := c.Counts
	tag, err := tx.Exec(ctx, `
		UPDATE reconciliation_runs
		   SET status = 'completed', result_hash = $3, open_items_hash = $4, findings_hash = $5, results_uri = $6,
		       findings_uri = $7, items_total = $8, matched_count = $9, variance_count = $10, proposed_count = $11,
		       unmatched_count = $12, duplicate_count = $13, excluded_count = $14, partitions_total = 1,
		       completed_at = now(), lease_owner = NULL, lease_expires_at = NULL, version = version + 1
		 WHERE id = $1::uuid AND fencing_token = $2 AND status = 'running'`,
		r.ID, token, c.ResultHash, c.OpenItemsHash, c.FindingsHash, c.ResultsURI, c.FindingsURI, n.Items, n.Matched,
		n.Variance, n.Proposed, n.Unmatched, n.Duplicate, n.Excluded)
	if err == nil && tag.RowsAffected() != 1 {
		err = ErrLeaseLost
	}
	return err
}

// EndRun moves a leased run to a terminal or waiting state: failed (with a code), superseded, or
// back to requested after backoff (a transient failure).
func (tx Tx) EndRun(ctx context.Context, runID string, token int64, status, code, detail string, backoff time.Duration) error {
	tag, err := tx.Exec(ctx, `
		UPDATE reconciliation_runs
		   SET status = $3, failure_code = nullif($4, ''), failure_detail = nullif(left($5, 500), ''),
		       completed_at = CASE WHEN $3 = 'requested' THEN NULL ELSE now() END,
		       not_before = now() + $6::interval, lease_owner = NULL, lease_expires_at = NULL, version = version + 1
		 WHERE id = $1::uuid AND fencing_token = $2 AND status = 'running'`, runID, token, status, code, detail, backoff)
	if err == nil && tag.RowsAffected() != 1 {
		err = ErrLeaseLost
	}
	return err
}

// CancelRun cancels a queued or executing run (cooperative: a worker notices at completion).
func (tx Tx) CancelRun(ctx context.Context, runID string) error {
	tag, err := tx.Exec(ctx, `
		UPDATE reconciliation_runs SET status = 'cancelled', completed_at = now(), lease_owner = NULL,
		       lease_expires_at = NULL, version = version + 1
		 WHERE id = $1::uuid AND status IN ('requested', 'running')`, runID)
	if err == nil && tag.RowsAffected() != 1 {
		if _, gerr := tx.GetRun(ctx, runID, false); gerr != nil {
			return gerr
		}
		err = fmt.Errorf("%w: the run has already ended", ErrConflict)
	}
	return err
}

// OpenItemsURI finds where a scope's carried-forward state is stored.
func (tx Tx) OpenItemsURI(ctx context.Context, hash []byte) (string, error) {
	var uri string
	err := tx.QueryRow(ctx, `SELECT uri FROM open_items_snapshots WHERE hash = $1`, hash).Scan(&uri)
	return uri, notFound(err)
}

// MerchantOf returns a scope's merchant (event partition key).
func (tx Tx) MerchantOf(ctx context.Context, scopeID string) (string, error) {
	var m string
	err := tx.QueryRow(ctx, `SELECT merchant_id::text FROM scopes WHERE id = $1::uuid`, scopeID).Scan(&m)
	return m, notFound(err)
}
