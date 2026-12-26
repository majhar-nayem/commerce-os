// Package runner holds the recon service's use cases: recording input snapshots, requesting runs,
// and executing them (WF-09). Execution is a pure function of the run's fingerprinted inputs; the
// worker re-derives and checks every input before it trusts it, and its writes are fenced.
package runner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	reconv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/recon/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/libs/go/recon"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/events"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/store"
)

// Objects is the object-store port: ingestion's snapshots and the service's own outputs.
type Objects interface {
	Open(ctx context.Context, key string) (io.ReadCloser, error)
	PutHashed(ctx context.Context, prefix string, r io.Reader, limit int64) (objectstore.Object, error)
}

// Service carries the run use cases.
type Service struct {
	Store    *store.Store
	Objects  Objects
	Log      *slog.Logger
	Owner    string        // lease owner name (pod)
	Lease    time.Duration // lease length; heartbeats renew it at a third
	Debounce time.Duration // WF-09: a run waits this long for more inputs
	MaxWait  time.Duration // and never longer than this after its first request
	// MaxSnapshotBytes bounds one input snapshot; MaxRunRecords bounds the records one run holds in
	// memory. A run beyond either fails with too_large [OPEN: partitioned execution].
	MaxSnapshotBytes int64
	MaxRunRecords    int
}

// Request options for a run request by a principal.
func (s *Service) requestOptions(by string, supersede int) store.RequestOptions {
	return store.RequestOptions{By: by, Debounce: s.Debounce, MaxWait: s.MaxWait, SupersedeCount: supersede}
}

// Failure codes of a failed run.
const (
	FailInputMismatch  = "input_mismatch"       // a stored input no longer matches the fingerprint
	FailInvalidRuleSet = "invalid_rule_set"     // the rule set breaks the tenant's current ceiling
	FailInvariant      = "invariant"            // the engine refused its own result
	FailAttempts       = store.FailAttemptsCode // transient failures did not clear
	FailSupersedeLimit = "supersede_limit"      // the head kept moving (INV-R-8, at most 3 supersedes)
	FailTooLarge       = "too_large"            // the run's inputs exceed the worker's bounds
	maxSupersedes      = 3
)

// permanent is a failure that no retry can fix.
type permanent struct {
	code string
	err  error
}

func (p *permanent) Error() string { return p.code + ": " + p.err.Error() }
func (p *permanent) Unwrap() error { return p.err }

func fail(code string, format string, args ...any) error {
	return &permanent{code: code, err: fmt.Errorf(format, args...)}
}

// ErrRejected marks an import event that no retry can make acceptable. The consumer logs it and
// moves on instead of blocking its partition [OPEN: dead-letter topic].
var ErrRejected = errors.New("import event rejected")

func reject(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrRejected, fmt.Sprintf(format, args...))
}

// snapshotKey is where ingestion stores a tenant's snapshot: recon never reads another key.
func snapshotKey(tenantID string, hash []byte) string {
	return "snapshots/" + tenantID + "/" + hex.EncodeToString(hash)
}

// RecordImport stores an ImportCommitted fact once (inbox) and requests a run of every active
// scope that reconciles the account. Everything happens in one transaction, so a redelivered
// event either finds the inbox row or redoes all of it.
func (s *Service) RecordImport(ctx context.Context, messageID string, tenantID string, in store.Input) error {
	if want := snapshotKey(tenantID, in.SnapshotHash); in.SnapshotURI != want {
		// The key must be the tenant's own content-addressed snapshot: never read another
		// tenant's object because an event named it.
		return reject("snapshot key %q is not %q", in.SnapshotURI, want)
	}
	err := s.Store.InTenant(ctx, tenantID, func(tx store.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO inbox_messages (consumer, message_id) VALUES ('recon.imports', $1)
		                          ON CONFLICT DO NOTHING`, messageID)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		merchant, err := tx.AccountMerchant(ctx, in.AccountID)
		if errors.Is(err, store.ErrNotFound) {
			// The tenancy replica may lag behind ingestion (or recon may be catching up after an
			// outage): retry, loudly, until the account arrives. Skipping would lose the input for
			// good, since snapshots are deltas [OPEN: park such imports instead of blocking].
			return fmt.Errorf("runner: account %s is not in the tenancy replica yet", in.AccountID)
		}
		if err != nil {
			return err
		}
		if merchant != in.MerchantID {
			return reject("account %s does not belong to merchant %s", in.AccountID, in.MerchantID)
		}
		inserted, err := tx.InsertInput(ctx, in)
		if errors.Is(err, store.ErrInvalid) {
			return reject("%v", err)
		}
		if err != nil {
			return err
		}
		if !inserted {
			// The same import under another message id: its runs were requested the first time.
			return nil
		}
		scopes, err := tx.ScopesForAccount(ctx, in.AccountID)
		if err != nil {
			return err
		}
		// Inputs are chosen by commit sequence above the base run's watermark, which is sound
		// because ingestion makes sequence numbers visible in order and the relay publishes a
		// merchant's events in order. An input below a watermark already taken would never be
		// reconciled: refuse it loudly instead of losing it silently [OPEN: recompute path].
		if covered, err := tx.Covered(ctx, scopes, in.CommitSeq); err != nil {
			return err
		} else if covered {
			return reject("out_of_order: commit_seq %d arrived after a run took a higher watermark", in.CommitSeq)
		}
		for _, id := range scopes {
			if _, _, err := tx.RequestRun(ctx, id, s.requestOptions("system:ingestion", 0)); err != nil {
				return err
			}
		}
		return nil
	})
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" && pg.ConstraintName == "input_snapshots_commit_seq" {
		// Another import already holds this commit sequence: the event contradicts the record.
		// Any other constraint error is a fault here, not in the event: it is retried.
		return reject("commit_seq %d already belongs to another import", in.CommitSeq)
	}
	return err
}

// WorkOnce claims and executes one run. It reports false when there was nothing to do.
func (s *Service) WorkOnce(ctx context.Context) (bool, error) {
	c, err := s.Store.ClaimRun(ctx, s.Owner, s.Lease)
	if errors.Is(err, store.ErrNoWork) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	log := s.Log.With("tenant_id", c.TenantID, "run_id", c.RunID, "fencing_token", c.Token)
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go s.heartbeat(runCtx, cancel, c, log)
	err = s.execute(runCtx, c)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, errOutdated) {
		log.Info("run was requested for an earlier engine; requesting it again")
		if err := s.supersede(ctx, c, false); err != nil {
			log.Error("could not request the run again; the lease will expire and the run retry", "error", err)
		}
		return true, nil
	}
	s.handleFailure(ctx, c, err, log)
	return true, nil
}

// heartbeat renews the lease until the run ends; a lost lease stops the run's context.
func (s *Service) heartbeat(ctx context.Context, cancel context.CancelFunc, c store.Claim, log *slog.Logger) {
	t := time.NewTicker(s.Lease / 3)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		var ok bool
		err := s.Store.InTenant(ctx, c.TenantID, func(tx store.Tx) error {
			var err error
			ok, err = tx.Heartbeat(ctx, c.RunID, c.Token, s.Lease)
			return err
		})
		if err != nil && ctx.Err() == nil {
			log.Warn("lease renewal failed", "error", err)
			continue
		}
		if !ok && ctx.Err() == nil {
			log.Warn("lease lost; abandoning the run")
			cancel()
			return
		}
	}
}

// handleFailure ends a failed attempt: permanent failures fail the run (with an event), transient
// ones return it to the queue with backoff until the attempts run out.
func (s *Service) handleFailure(ctx context.Context, c store.Claim, cause error, log *slog.Logger) {
	if ctx.Err() != nil || errors.Is(cause, store.ErrLeaseLost) || errors.Is(cause, context.Canceled) {
		// Shutting down, lease lost or run cancelled: whoever holds the run now decides; an expired
		// lease returns it to the queue.
		log.Info("run abandoned", "reason", cause)
		return
	}
	var p *permanent
	code := ""
	switch {
	case errors.As(cause, &p):
		code = p.code
	case errors.Is(cause, recon.ErrInvariant):
		code = FailInvariant
	case errors.Is(cause, recon.ErrInvalidRuleSet):
		code = FailInvalidRuleSet
	}
	err := s.Store.InTenant(ctx, c.TenantID, func(tx store.Tx) error {
		r, err := tx.LockLeased(ctx, c.RunID, c.Token)
		if err != nil {
			return err
		}
		if code == "" && r.Attempt < store.MaxAttempts {
			backoff := time.Duration(1<<r.Attempt) * time.Second
			log.Warn("run attempt failed; retrying", "attempt", r.Attempt, "backoff", backoff, "error", cause)
			return tx.EndRun(ctx, c.RunID, c.Token, "requested", "", "", backoff)
		}
		if code == "" {
			code = FailAttempts
		}
		log.Error("run failed", "code", code, "error", cause)
		if err := tx.EndRun(ctx, c.RunID, c.Token, "failed", code, cause.Error(), 0); err != nil {
			return err
		}
		if err := s.failedEvent(ctx, tx, r, code); err != nil {
			return err
		}
		// Inputs that arrived while it ran still deserve a run.
		return tx.FollowUp(ctx, r.ScopeID, s.requestOptions("system:follow_up", 0))
	})
	if err != nil {
		log.Error("could not record the run failure; the lease will expire and the run retry", "error", err)
	}
}

func (s *Service) failedEvent(ctx context.Context, tx store.Tx, r store.Run, code string) error {
	merchant, err := tx.MerchantOf(ctx, r.ScopeID)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	row, err := events.Event(events.Meta{TenantID: tx.TenantID, MerchantID: merchant, CorrelationID: r.ID, OccurredAt: now},
		events.TypeRunFailed, &reconv1.RunFailed{RunId: r.ID, ScopeId: r.ScopeID, MerchantId: merchant, FailureCode: code,
			Attempt: int32(r.Attempt), FailedAt: events.Timestamp(now)})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

// plan is everything a run reads, loaded and verified against the run's fingerprint.
type plan struct {
	run       store.Run
	scope     store.Scope
	accounts  []string
	inputs    []store.Input
	rules     recon.RuleSet
	ceiling   recon.Ceiling
	direct    []recon.Directive
	baseURI   string
	baseItems []recon.OpenItem
}

func (s *Service) load(ctx context.Context, c store.Claim) (*plan, error) {
	p := &plan{}
	err := s.Store.InTenant(ctx, c.TenantID, func(tx store.Tx) error {
		r, err := tx.LockLeased(ctx, c.RunID, c.Token)
		if err != nil {
			return err
		}
		if r.EngineVersion != recon.EngineVersion {
			return errOutdated
		}
		p.run = r
		if p.scope, err = tx.GetScope(ctx, r.ScopeID, false); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT member_account_ids::text[] FROM scope_versions WHERE scope_id = $1::uuid AND version = $2`,
			r.ScopeID, r.ScopeVersion).Scan(&p.accounts); err != nil {
			return err
		}
		var baseWM int64
		if r.BaseRunID != nil {
			if err := tx.QueryRow(ctx, `SELECT input_commit_watermark FROM reconciliation_runs WHERE id = $1::uuid`,
				*r.BaseRunID).Scan(&baseWM); err != nil {
				return err
			}
		}
		if p.inputs, err = tx.InputsAbove(ctx, p.accounts, baseWM, r.Watermark); err != nil {
			return err
		}
		rsv, err := tx.GetRuleSetVersion(ctx, r.RuleSetVersionID, false)
		if err != nil {
			return err
		}
		if !bytes.Equal(rsv.Hash, r.RuleSetVersionHash) {
			return fail(FailInputMismatch, "rule set version hash changed")
		}
		if p.ceiling, err = tx.Ceiling(ctx); err != nil {
			return err
		}
		rs, _, hash, err := recon.ParseRuleSet(rsv.Definition, p.ceiling)
		if err != nil {
			return err // ErrInvalidRuleSet: the ceiling was lowered below the active rules
		}
		if !bytes.Equal(hash[:], rsv.Hash) {
			return fail(FailInputMismatch, "stored rule set definition does not hash to its version hash")
		}
		p.rules = rs
		if p.direct, err = tx.ActiveDirectives(ctx, r.ScopeID, r.AsOf); err != nil {
			return err
		}
		if len(r.BaseOpenItemsHash) == 32 {
			if p.baseURI, err = tx.OpenItemsURI(ctx, r.BaseOpenItemsHash); err != nil {
				return fmt.Errorf("runner: base open items: %w", err)
			}
			// Only ever the tenant's own content-addressed state.
			if want := "recon/" + c.TenantID + "/open-items/" + hex.EncodeToString(r.BaseOpenItemsHash); p.baseURI != want {
				return fail(FailInputMismatch, "base open items are stored under %q, not %q", p.baseURI, want)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	// Re-derive the fingerprint from what was loaded: a mismatch means an input changed after the
	// run was requested, and computing anyway would break INV-R-7.
	dh, err := recon.DirectiveSetHash(p.direct)
	if err != nil {
		return nil, err
	}
	fp := recon.FingerprintInput{ScopeID: p.run.ScopeID, ScopeVersion: p.run.ScopeVersion,
		RuleSetHash: [32]byte(p.run.RuleSetVersionHash), DirectiveSetHash: dh, AsOf: p.run.AsOf}
	if len(p.run.BaseOpenItemsHash) == 32 {
		fp.BaseOpenItems = [32]byte(p.run.BaseOpenItemsHash)
	}
	for _, in := range p.inputs {
		fp.InputSnapshots = append(fp.InputSnapshots, [32]byte(in.SnapshotHash))
	}
	if got := recon.Fingerprint(fp); !bytes.Equal(got[:], p.run.Fingerprint) {
		return nil, fail(FailInputMismatch, "inputs no longer match the run's fingerprint")
	}
	if p.baseURI != "" {
		if err := s.readVerified(ctx, p.baseURI, p.run.BaseOpenItemsHash, func(r io.Reader) error {
			var err error
			p.baseItems, err = recon.ReadOpenItems(r)
			return err
		}); err != nil {
			return nil, err
		}
	}
	return p, nil
}

// readVerified streams an object through fn and checks its SHA-256 against want: a claim check is
// only as good as the hash it carries.
func (s *Service) readVerified(ctx context.Context, key string, want []byte, fn func(io.Reader) error) error {
	rc, err := s.Objects.Open(ctx, key)
	if err != nil {
		return err
	}
	defer rc.Close()
	h := sha256.New()
	cw := &countWriter{w: h}
	src := io.Reader(rc)
	if s.MaxSnapshotBytes > 0 {
		src = io.LimitReader(rc, s.MaxSnapshotBytes+1)
	}
	ferr := fn(io.TeeReader(src, cw))
	if errors.Is(ferr, errTooMany) {
		return &permanent{code: FailTooLarge, err: ferr}
	}
	if _, err := io.Copy(cw, src); err != nil { // anything fn did not consume still counts
		return err // a read failure: transient
	}
	if s.MaxSnapshotBytes > 0 && cw.n > s.MaxSnapshotBytes {
		return fail(FailTooLarge, "object %s is larger than %d bytes", key, s.MaxSnapshotBytes)
	}
	if !bytes.Equal(h.Sum(nil), want) {
		return fail(FailInputMismatch, "object %s does not match its hash", key)
	}
	var p *permanent
	if ferr == nil || errors.As(ferr, &p) || ctx.Err() != nil {
		return ferr
	}
	// The bytes are the ones that were committed, so the failure is deterministic: retrying
	// cannot help.
	return &permanent{code: FailInputMismatch, err: fmt.Errorf("object %s: %w", key, ferr)}
}

type countWriter struct {
	w io.Writer
	n int64
}

func (c *countWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

var errTooMany = errors.New("the run holds more records than the worker's bound")

func (s *Service) execute(ctx context.Context, c store.Claim) error {
	p, err := s.load(ctx, c)
	if err != nil {
		return err
	}
	var records []recon.Record
	for _, in := range p.inputs {
		if in.SnapshotURI != snapshotKey(c.TenantID, in.SnapshotHash) {
			return fail(FailInputMismatch, "input %s is stored under a foreign key", in.ImportID)
		}
		err := s.readVerified(ctx, in.SnapshotURI, in.SnapshotHash, func(r io.Reader) error {
			return snapshot.Read(r, func(l snapshot.Line) error {
				if l.AccountID != in.AccountID {
					return fail(FailInputMismatch, "snapshot %s holds a record of another account", in.ImportID)
				}
				// An unchanged line repeats a record an earlier snapshot already delivered: it was
				// matched then, or is carried in the open items. Reading it again would put a
				// matched record back in the pool (WF-09 A1: re-imports change nothing).
				if l.Record == nil || l.Outcome == "unchanged" {
					return nil
				}
				if s.MaxRunRecords > 0 && len(records)+len(p.baseItems) >= s.MaxRunRecords {
					return errTooMany
				}
				records = append(records, recon.FromSnapshot(l)...)
				return nil
			})
		})
		if err != nil {
			return err
		}
	}
	res, err := recon.Run(recon.Input{Fingerprint: [32]byte(p.run.Fingerprint), AsOf: p.run.AsOf, Rules: p.rules,
		Ceiling: p.ceiling, Base: p.baseItems, Records: records, Directives: p.direct})
	if err != nil {
		return err
	}
	h, err := res.Hash()
	if err != nil {
		return err
	}
	prefix := "recon/" + c.TenantID + "/"
	openObj, err := s.put(ctx, prefix+"open-items", h.OpenItems, func(w io.Writer) error { return recon.WriteOpenItems(w, res.OpenItems) })
	if err != nil {
		return err
	}
	findObj, err := s.put(ctx, prefix+"findings", h.Findings, func(w io.Writer) error {
		enc := json.NewEncoder(w)
		for _, f := range res.Findings {
			if err := enc.Encode(f); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	resObj, err := s.put(ctx, prefix+"results", h.Result, func(w io.Writer) error {
		b, err := json.Marshal(res)
		if err == nil {
			_, err = w.Write(b)
		}
		return err
	})
	if err != nil {
		return err
	}
	factsObj, err := s.put(ctx, prefix+"facts", h.Facts, res.WriteFacts)
	if err != nil {
		return err
	}
	if err := s.Store.InTenant(ctx, c.TenantID, func(tx store.Tx) error {
		// Partitions are UTC months: pass the UTC date, never the process's local one.
		_, err := tx.Exec(ctx, `SELECT ensure_result_partitions($1::date)`, p.run.RequestedAt.UTC().Format(time.DateOnly))
		return err
	}); err != nil {
		return err
	}
	return s.complete(ctx, c, p, res, h, factsObj.Key, store.Completion{
		ResultHash: h.Result[:], OpenItemsHash: h.OpenItems[:], FindingsHash: h.Findings[:],
		ResultsURI: resObj.Key, FindingsURI: findObj.Key, OpenItemsURI: openObj.Key, OpenItemsCount: len(res.OpenItems),
		Counts: res.Counts,
	})
}

// put writes an output object and checks it landed under the hash the engine computed.
func (s *Service) put(ctx context.Context, prefix string, want [32]byte, write func(io.Writer) error) (objectstore.Object, error) {
	pr, pw := io.Pipe()
	go func() { pw.CloseWithError(write(pw)) }()
	obj, err := s.Objects.PutHashed(ctx, prefix, pr, 0)
	pr.CloseWithError(err)
	if err != nil {
		return obj, err
	}
	if !bytes.Equal(obj.SHA256, want[:]) {
		return obj, fail(FailInvariant, "object %s does not hash to the engine's hash", obj.Key)
	}
	return obj, nil
}

// errOutdated is a run whose fingerprint names an earlier engine: this one would give another result.
var errOutdated = errors.New("runner: the run was requested for another engine version")

// errSuperseded aborts the completion transaction when the head moved.
var errSuperseded = errors.New("runner: head moved")

// complete makes the run's results visible in one transaction: fence check, results, head CAS,
// completed status, RunCompleted event, and the follow-up run when inputs arrived meanwhile.
// It holds the run first and takes the scope only for the compare-and-set, after the bulk inserts,
// so imports and requests on the scope are not held up by a large run (store.RequestRun explains
// why this order cannot deadlock).
func (s *Service) complete(ctx context.Context, c store.Claim, p *plan, res *recon.Result, h recon.Hashes,
	factsURI string, done store.Completion) error {
	err := s.Store.InTenant(ctx, c.TenantID, func(tx store.Tx) error {
		r, err := tx.LockLeased(ctx, c.RunID, c.Token)
		if err != nil {
			return err
		}
		if err := tx.InsertResults(ctx, r.ID, r.RequestedAt, res); err != nil {
			return err
		}
		moved, rerun, err := tx.MoveHead(ctx, r, done.OpenItemsHash)
		if err != nil {
			return err
		}
		if !moved {
			return errSuperseded
		}
		if err := tx.CompleteRun(ctx, r, c.Token, done); err != nil {
			return err
		}
		now := time.Now().UTC()
		row, err := events.Event(events.Meta{TenantID: tx.TenantID, MerchantID: p.scope.MerchantID, CorrelationID: r.ID,
			OccurredAt: now}, events.TypeRunCompleted, &reconv1.RunCompleted{
			RunId: r.ID, ScopeId: r.ScopeID, MerchantId: p.scope.MerchantID, Mode: reconv1.RunMode_RUN_MODE_LIVE,
			Fingerprint: hex.EncodeToString(r.Fingerprint), ResultHash: hex.EncodeToString(h.Result[:]),
			OpenItemsHash: hex.EncodeToString(h.OpenItems[:]), FindingsUri: done.FindingsURI,
			FindingsHash: hex.EncodeToString(h.Findings[:]), Counts: events.Counts(res.Counts, len(res.Findings)),
			InputCommitWatermark: r.Watermark, EngineVersion: recon.EngineVersion, AsOf: events.Timestamp(r.AsOf),
			CompletedAt: events.Timestamp(now), FactsUri: factsURI, FactsHash: hex.EncodeToString(h.Facts[:])})
		if err != nil {
			return err
		}
		if err := tx.AppendOutbox(ctx, row); err != nil {
			return err
		}
		if !rerun.IsZero() {
			_, _, err = tx.RequestRun(ctx, r.ScopeID, s.requestOptions("system:follow_up", 0))
		}
		return err
	})
	if !errors.Is(err, errSuperseded) {
		return err
	}
	return s.supersede(ctx, c, true)
}

// supersede ends a run whose base is no longer the head and queues its replacement, which starts
// from the new head (INV-R-8). After three supersedes in a row because the head moved, the run fails instead
// of looping; a run of an earlier engine is replaced at most once, so it does not count.
func (s *Service) supersede(ctx context.Context, c store.Claim, moved bool) error {
	return s.Store.InTenant(ctx, c.TenantID, func(tx store.Tx) error {
		r, err := tx.LockLeased(ctx, c.RunID, c.Token)
		if err != nil {
			return err
		}
		if moved && r.SupersedeCount >= maxSupersedes {
			if err := tx.EndRun(ctx, r.ID, c.Token, "failed", FailSupersedeLimit, "the scope head kept moving", 0); err != nil {
				return err
			}
			if err := s.failedEvent(ctx, tx, r, FailSupersedeLimit); err != nil {
				return err
			}
			return tx.FollowUp(ctx, r.ScopeID, s.requestOptions("system:follow_up", 0))
		}
		if err := tx.EndRun(ctx, r.ID, c.Token, "superseded", "", "", 0); err != nil {
			return err
		}
		s.Log.Info("run superseded; re-queued from the new head", "tenant_id", c.TenantID, "run_id", r.ID)
		count := r.SupersedeCount
		if moved {
			count++
		}
		_, _, err = tx.RequestRun(ctx, r.ScopeID, s.requestOptions(r.RequestedBy, count))
		return err
	})
}

// ExpireLeases is the reaper's step: it re-queues runs whose worker vanished and fails those that
// used their attempts, with their RunFailed events and any deferred follow-up.
// Each run is expired in one tenant transaction with its event and follow-up, so a crash between
// them cannot leave a failed run without its RunFailed.
func (s *Service) ExpireLeases(ctx context.Context) (int, error) {
	expired, err := s.Store.ExpiredLeases(ctx, 100)
	if err != nil {
		return 0, err
	}
	n := 0
	var errs []error
	for _, c := range expired {
		err := s.Store.InTenant(ctx, c.TenantID, func(tx store.Tx) error {
			r, status, err := tx.ExpireRun(ctx, c.RunID)
			if err != nil || status != "failed" {
				return err
			}
			s.Log.Error("run failed: its worker stopped on every attempt", "tenant_id", c.TenantID, "run_id", c.RunID,
				"code", FailAttempts)
			if err := s.failedEvent(ctx, tx, r, FailAttempts); err != nil {
				return err
			}
			return tx.FollowUp(ctx, r.ScopeID, s.requestOptions("system:follow_up", 0))
		})
		if err != nil {
			// Keep going: one run that cannot be expired must not hold up the others behind it.
			errs = append(errs, fmt.Errorf("run %s: %w", c.RunID, err))
			continue
		}
		n++
	}
	return n, errors.Join(errs...)
}
