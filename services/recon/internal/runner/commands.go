package runner

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/libs/go/outbox"
	"github.com/majhar-nayem/commerce-os/libs/go/recon"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/events"
	"github.com/majhar-nayem/commerce-os/services/recon/internal/store"
)

// Principal is the caller the gateway asserted.
type Principal struct {
	TenantID string
	Type     string // user | api_key
	ID       string
	// For the audit log: the request it came with, and from where (empty when not known).
	CorrelationID string
	ClientIP      string
}

func (p Principal) by() string { return p.Type + ":" + p.ID }

// Roles per action (Part 06 roles: viewer < reconciler < rule_author < approver; admin).
var (
	ReadRoles      = []string{"viewer", "reconciler", "rule_author", "approver", "integrator", "admin"}
	RunRoles       = []string{"reconciler", "approver", "admin"}
	RuleRoles      = []string{"rule_author", "admin"}
	ScopeRoles     = []string{"admin"}
	DirectiveRoles = []string{"approver", "admin"}
)

// Errors the API maps to problems.
var (
	ErrNotFound  = errors.New("not found")
	ErrForbidden = errors.New("forbidden")
)

// InvalidError is a request the domain refuses (422).
type InvalidError struct{ Code, Detail string }

func (e *InvalidError) Error() string { return e.Code + ": " + e.Detail }

// ConflictError is a state conflict (409).
type ConflictError struct{ Detail string }

func (e *ConflictError) Error() string { return e.Detail }

func mapStore(err error) error {
	switch {
	case errors.Is(err, store.ErrNotFound):
		return ErrNotFound
	case errors.Is(err, store.ErrConflict):
		return &ConflictError{Detail: strings.TrimPrefix(err.Error(), store.ErrConflict.Error()+": ")}
	case errors.Is(err, store.ErrInvalid):
		return &InvalidError{Code: "invalid", Detail: strings.TrimPrefix(err.Error(), store.ErrInvalid.Error()+": ")}
	}
	return err
}

// authorize checks a role for the merchant. A caller who may not even read gets not-found, so
// existence does not leak across merchants.
func authorize(ctx context.Context, tx store.Tx, p Principal, merchantID string, roles []string) error {
	ok, err := tx.HasRole(ctx, p.Type, p.ID, merchantID, roles)
	if err != nil || ok {
		return err
	}
	if slices.Equal(roles, ReadRoles) {
		return ErrNotFound
	}
	if canRead, err := tx.HasRole(ctx, p.Type, p.ID, merchantID, ReadRoles); err != nil {
		return err
	} else if !canRead {
		return ErrNotFound
	}
	return ErrForbidden
}

// audit records what a person or a key did, in the transaction that does it (WF-15).
func audit(ctx context.Context, tx store.Tx, p Principal, merchantID, action, subject, id string, details map[string]any) error {
	row, err := outbox.AuditEvent(events.Source, outbox.Meta{TenantID: tx.TenantID, MerchantID: merchantID, CorrelationID: p.CorrelationID},
		outbox.Audit{ActorType: p.Type, ActorID: p.ID, ClientIP: p.ClientIP, Action: action, Subject: subject, SubjectID: id, Details: details})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, row)
}

var namePattern = regexp.MustCompile(`^[\p{L}\p{N} _.\-]{1,100}$`)

// CreateScope creates a scope over provider accounts of one merchant.
func (s *Service) CreateScope(ctx context.Context, p Principal, merchantID, name string, accounts []string) (store.Scope, error) {
	if _, err := uuid.Parse(merchantID); err != nil {
		return store.Scope{}, &InvalidError{"invalid_merchant", "merchant_id must be a UUID"}
	}
	if !namePattern.MatchString(name) {
		return store.Scope{}, &InvalidError{"invalid_name", "name must be 1-100 letters, digits, spaces or _.-"}
	}
	if len(accounts) < 1 || len(accounts) > 20 {
		return store.Scope{}, &InvalidError{"invalid_accounts", "a scope reconciles 1 to 20 accounts"}
	}
	norm := make([]string, 0, len(accounts))
	for _, a := range accounts {
		id, err := uuid.Parse(a)
		if err != nil {
			return store.Scope{}, &InvalidError{"invalid_accounts", "account ids must be UUIDs"}
		}
		norm = append(norm, id.String())
	}
	slices.Sort(norm)
	if len(slices.Compact(norm)) != len(accounts) {
		return store.Scope{}, &InvalidError{"invalid_accounts", "account ids must be distinct"}
	}
	var sc store.Scope
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		if err := authorize(ctx, tx, p, merchantID, ScopeRoles); err != nil {
			return err
		}
		var err error
		if sc, err = tx.CreateScope(ctx, merchantID, name, norm, p.by()); err != nil {
			return err
		}
		return audit(ctx, tx, p, sc.MerchantID, "scope.created", "scope", sc.ID, map[string]any{"account_ids": norm})
	})
	return sc, mapStore(err)
}

// withScope runs fn on a scope the principal may act on with roles.
func (s *Service) withScope(ctx context.Context, p Principal, scopeID string, roles []string, lock bool,
	fn func(store.Tx, store.Scope) error) error {
	if _, err := uuid.Parse(scopeID); err != nil {
		return ErrNotFound
	}
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		sc, err := tx.GetScope(ctx, scopeID, lock)
		if err != nil {
			return err
		}
		if err := authorize(ctx, tx, p, sc.MerchantID, roles); err != nil {
			return err
		}
		return fn(tx, sc)
	})
	return mapStore(err)
}

// GetScope reads a scope.
func (s *Service) GetScope(ctx context.Context, p Principal, id string) (store.Scope, error) {
	var out store.Scope
	err := s.withScope(ctx, p, id, ReadRoles, false, func(_ store.Tx, sc store.Scope) error { out = sc; return nil })
	return out, err
}

// ListScopes reads the scopes of a merchant.
func (s *Service) ListScopes(ctx context.Context, p Principal, merchantID string) ([]store.Scope, error) {
	if _, err := uuid.Parse(merchantID); err != nil {
		return nil, &InvalidError{"invalid_merchant", "merchant_id must be a UUID"}
	}
	var out []store.Scope
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		if err := authorize(ctx, tx, p, merchantID, ReadRoles); err != nil {
			return err
		}
		var err error
		out, err = tx.ListScopes(ctx, merchantID)
		return err
	})
	return out, mapStore(err)
}

// DraftRuleSet validates a rule-set definition against the tenant's ceiling and stores it as a
// draft version.
func (s *Service) DraftRuleSet(ctx context.Context, p Principal, scopeID, name string, definition []byte) (store.RuleSetVersion, error) {
	if !namePattern.MatchString(name) {
		return store.RuleSetVersion{}, &InvalidError{"invalid_name", "name must be 1-100 letters, digits, spaces or _.-"}
	}
	var out store.RuleSetVersion
	err := s.withScope(ctx, p, scopeID, RuleRoles, false, func(tx store.Tx, sc store.Scope) error {
		ceiling, err := tx.Ceiling(ctx)
		if err != nil {
			return err
		}
		rs, canon, hash, err := recon.ParseRuleSet(definition, ceiling)
		if err != nil {
			return &InvalidError{"invalid_rule_set", strings.TrimPrefix(err.Error(), recon.ErrInvalidRuleSet.Error()+": ")}
		}
		if err := checkStoreScope(ctx, tx, sc, rs); err != nil {
			return err
		}
		if out, err = tx.CreateRuleSetVersion(ctx, sc.ID, name, rs, canon, hash, p.by()); err != nil {
			return err
		}
		return audit(ctx, tx, p, sc.MerchantID, "rule_set_version.drafted", "rule_set_version", out.ID,
			map[string]any{"scope_id": sc.ID, "hash": hex.EncodeToString(out.Hash)})
	})
	return out, err
}

// checkStoreScope makes the rules of a scope with the store's own orders say so. Without the tenders section
// a payout would explain away a capture that arrives before its order.
func checkStoreScope(ctx context.Context, tx store.Tx, sc store.Scope, rs recon.RuleSet) error {
	if rs.Tenders != nil {
		return nil
	}
	own, err := tx.HasStoreAccount(ctx, sc.AccountIDs)
	if err == nil && own {
		return &InvalidError{"invalid_rule_set", `a scope with a commerceos account needs a tenders section, e.g. "tenders": {"hold_days": 180}`}
	}
	return err
}

// ActivateRuleSet makes a draft the scope's active rules and requests a run with them
// [OPEN: tenant-required approval before activation, WF-02 step 4].
func (s *Service) ActivateRuleSet(ctx context.Context, p Principal, versionID string) (store.RuleSetVersion, error) {
	// Rules decide what auto-matches: a person turns them on, never an API key or an agent.
	if p.Type != "user" {
		return store.RuleSetVersion{}, ErrForbidden
	}
	if _, err := uuid.Parse(versionID); err != nil {
		return store.RuleSetVersion{}, ErrNotFound
	}
	var out store.RuleSetVersion
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		v, err := tx.GetRuleSetVersion(ctx, versionID, false)
		if err != nil {
			return err
		}
		// Lock order: scope, then version (as everywhere else).
		sc, err := tx.GetScope(ctx, v.ScopeID, true)
		if err != nil {
			return err
		}
		if err := authorize(ctx, tx, p, sc.MerchantID, RuleRoles); err != nil {
			return err
		}
		if v, err = tx.GetRuleSetVersion(ctx, versionID, true); err != nil {
			return err
		}
		// The ceiling may have been lowered since the draft was written.
		ceiling, err := tx.Ceiling(ctx)
		if err != nil {
			return err
		}
		rs, _, _, err := recon.ParseRuleSet(v.Definition, ceiling)
		if err != nil {
			return &InvalidError{"invalid_rule_set", strings.TrimPrefix(err.Error(), recon.ErrInvalidRuleSet.Error()+": ")}
		}
		if err := checkStoreScope(ctx, tx, sc, rs); err != nil {
			return err
		}
		if err := tx.ActivateRuleSetVersion(ctx, v, p.by()); err != nil {
			return err
		}
		if _, _, err := tx.RequestRun(ctx, v.ScopeID, s.requestOptions(p.by(), 0)); err != nil {
			return err
		}
		if err := audit(ctx, tx, p, sc.MerchantID, "rule_set_version.activated", "rule_set_version", v.ID, map[string]any{
			"scope_id": sc.ID, "hash": hex.EncodeToString(v.Hash), "previous_version_id": sc.ActiveRuleSetVersion}); err != nil {
			return err
		}
		out, err = tx.GetRuleSetVersion(ctx, versionID, false)
		return err
	})
	return out, mapStore(err)
}

// RequestRun is a manual run (WF-09 A1): no debounce.
func (s *Service) RequestRun(ctx context.Context, p Principal, scopeID string) (string, string, error) {
	var id, outcome string
	err := s.withScope(ctx, p, scopeID, RunRoles, false, func(tx store.Tx, sc store.Scope) error {
		var err error
		id, outcome, err = tx.RequestRun(ctx, scopeID, store.RequestOptions{By: p.by()})
		if err != nil {
			return err
		}
		if outcome == store.RequestInactive { // refused, so nothing of it stays: not the mark for a later run either
			return &ConflictError{"the scope is not active or has no active rule set"}
		}
		// On the scope: a request can join a run that waits, or follow one that has started.
		return audit(ctx, tx, p, sc.MerchantID, "run.requested", "scope", sc.ID, map[string]any{"run_id": id, "outcome": outcome})
	})
	return id, outcome, err
}

// withRun runs fn on a run the principal may act on.
func (s *Service) withRun(ctx context.Context, p Principal, runID string, roles []string, fn func(store.Tx, store.Run) error) error {
	if _, err := uuid.Parse(runID); err != nil {
		return ErrNotFound
	}
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		r, err := tx.GetRun(ctx, runID, false)
		if err != nil {
			return err
		}
		merchant, err := tx.MerchantOf(ctx, r.ScopeID)
		if err != nil {
			return err
		}
		if err := authorize(ctx, tx, p, merchant, roles); err != nil {
			return err
		}
		return fn(tx, r)
	})
	return mapStore(err)
}

// GetRun reads a run.
func (s *Service) GetRun(ctx context.Context, p Principal, id string) (store.Run, error) {
	var out store.Run
	err := s.withRun(ctx, p, id, ReadRoles, func(_ store.Tx, r store.Run) error { out = r; return nil })
	return out, err
}

// ListRuns lists a scope's latest runs.
func (s *Service) ListRuns(ctx context.Context, p Principal, scopeID string, limit int) ([]store.Run, error) {
	var out []store.Run
	err := s.withScope(ctx, p, scopeID, ReadRoles, false, func(tx store.Tx, _ store.Scope) error {
		var err error
		out, err = tx.ListRuns(ctx, scopeID, limit)
		return err
	})
	return out, err
}

// CancelRun cancels a queued or running run, then serves any follow-up deferred while it ran.
func (s *Service) CancelRun(ctx context.Context, p Principal, id string) error {
	return s.withRun(ctx, p, id, RunRoles, func(tx store.Tx, r store.Run) error {
		if err := tx.CancelRun(ctx, r.ID); err != nil {
			return err
		}
		if err := tx.FollowUp(ctx, r.ScopeID, s.requestOptions("system:follow_up", 0)); err != nil {
			return err
		}
		merchant, err := tx.MerchantOf(ctx, r.ScopeID)
		if err != nil {
			return err
		}
		return audit(ctx, tx, p, merchant, "run.cancelled", "run", r.ID, map[string]any{"scope_id": r.ScopeID})
	})
}

var outcomes = []string{"", recon.OutcomeMatched, recon.OutcomeVariance, recon.OutcomeProposed, recon.OutcomeUnmatched,
	recon.OutcomeDuplicate, recon.OutcomeExcluded}

// ListItems pages a completed run's items.
func (s *Service) ListItems(ctx context.Context, p Principal, runID string, f store.ItemFilter) ([]recon.Item, error) {
	if !slices.Contains(outcomes, f.Outcome) {
		return nil, &InvalidError{"invalid_outcome", "unknown outcome filter"}
	}
	if f.After != "" {
		if _, err := uuid.Parse(f.After); err != nil {
			return nil, &InvalidError{"invalid_cursor", "after must be a record id"}
		}
	}
	var out []recon.Item
	err := s.withRun(ctx, p, runID, ReadRoles, func(tx store.Tx, r store.Run) error {
		if r.Status != "completed" {
			return &ConflictError{"the run has no results: it is " + r.Status}
		}
		var err error
		out, err = tx.ListItems(ctx, r.ID, r.RequestedAt, f)
		return err
	})
	return out, err
}

// maxCompared bounds the records an explanation lists: a payout can settle thousands.
const maxCompared = 100

// Explanation is why a run decided as it did on one record (DecisionTrace, INV-R-3).
type Explanation struct {
	RuleSetVersionID string           `json:"rule_set_version_id"`
	Item             recon.Item       `json:"item"`
	Group            *store.GroupHead `json:"group,omitempty"`
	// Trace is missing only for an excluded record.
	Trace *ExplainedTrace `json:"trace,omitempty"`
	// CounterpartCount is how many records it was matched with. The trace names the first maxCompared.
	CounterpartCount int `json:"counterpart_count"`
	// Compared are the same run's verdicts on the counterparts and candidates that the trace names,
	// in its order.
	Compared []recon.Item `json:"compared"`
}

// ExplainedTrace is a decision trace as the API shows it.
type ExplainedTrace struct {
	ID              string          `json:"id"`
	SubjectRecordID string          `json:"subject_record_id"`
	RuleKey         string          `json:"rule_key,omitempty"`
	Reason          string          `json:"reason"`
	Detail          ExplainedDetail `json:"detail"`
}

// ExplainedDetail is recon.TraceDetail with candidates that say no more than the engine worked out.
type ExplainedDetail struct {
	recon.TraceDetail
	Candidates []ExplainedCandidate `json:"candidates,omitempty"` // in place of the embedded ones
}

// ExplainedCandidate is a counterpart a rule considered.
type ExplainedCandidate struct {
	RecordID string `json:"record_id"`
	RuleKey  string `json:"rule_key"`
	// AmountGap is how far apart the two amounts are that the rule compares; missing when it did not compare them.
	AmountGap    *int64 `json:"amount_gap_minor,omitempty"`
	DateGapHours int64  `json:"date_gap_hours"`
	Failed       string `json:"failed,omitempty"`
}

func explained(t recon.Trace) *ExplainedTrace {
	out := &ExplainedTrace{ID: t.ID, SubjectRecordID: t.SubjectRecordID, RuleKey: t.RuleKey, Reason: t.Reason,
		Detail: ExplainedDetail{TraceDetail: t.Detail}}
	for _, c := range t.Detail.Candidates {
		e := ExplainedCandidate{RecordID: c.RecordID, RuleKey: c.RuleKey, DateGapHours: c.DateGapHours, Failed: c.Failed}
		// The tender rule compares sums, not pairs, and stores 0. The other two checks come before it is known that
		// the amounts can be compared. The stored sign is the rule's left less its right, whoever asks: only the size is said.
		if c.RuleKey != recon.RuleKeyTender && c.Failed != "currency" && c.Failed != "forbidden_by_directive" {
			gap := max(c.Variance, -c.Variance)
			e.AmountGap = &gap
		}
		out.Detail.Candidates = append(out.Detail.Candidates, e)
	}
	return out
}

// ExplainItem reads a completed run's verdict on one record with its decision trace.
func (s *Service) ExplainItem(ctx context.Context, p Principal, runID, recordID string) (Explanation, error) {
	out := Explanation{Compared: []recon.Item{}}
	parsed, err := uuid.Parse(recordID)
	if err != nil {
		return out, ErrNotFound
	}
	recordID = parsed.String()
	err = s.withRun(ctx, p, runID, ReadRoles, func(tx store.Tx, r store.Run) error {
		if r.Status != "completed" {
			return &ConflictError{"the run has no results: it is " + r.Status}
		}
		out.RuleSetVersionID = r.RuleSetVersionID
		var err error
		if out.Item, err = tx.GetItem(ctx, r.ID, r.RequestedAt, recordID); err != nil {
			return err
		}
		if out.Item.GroupID != "" {
			g, err := tx.GetGroup(ctx, r.ID, r.RequestedAt, out.Item.GroupID)
			if err != nil {
				return fmt.Errorf("runner: group of item %s: %w", recordID, missing(err))
			}
			out.Group = &g
		}
		if out.Item.TraceID == "" {
			return nil
		}
		t, err := tx.GetTrace(ctx, r.ID, r.RequestedAt, out.Item.TraceID)
		if err != nil {
			return fmt.Errorf("runner: trace of item %s: %w", recordID, missing(err))
		}
		out.CounterpartCount = len(t.Detail.Counterparts)
		t.Detail.Counterparts = t.Detail.Counterparts[:min(out.CounterpartCount, maxCompared)]
		out.Trace = explained(t)
		ids := slices.Clone(t.Detail.Counterparts)
		for _, c := range t.Detail.Candidates {
			ids = append(ids, c.RecordID)
		}
		if len(ids) == 0 {
			return nil
		}
		out.Compared, err = tx.ItemsOf(ctx, r.ID, r.RequestedAt, ids)
		// In the trace's order: a group's tender or payout comes first, so a caller that reads part has it.
		slices.SortFunc(out.Compared, func(a, b recon.Item) int {
			return slices.Index(ids, a.RecordID) - slices.Index(ids, b.RecordID)
		})
		return err
	})
	return out, err
}

// missing turns "not found" into a plain error: a result that names a row the run does not have is corrupt,
// and the caller must not read it as "no such record".
func missing(err error) error {
	if errors.Is(err, store.ErrNotFound) {
		return errors.New("the run names it but does not have it")
	}
	return err
}

// ListDecompositions reads a completed run's payout decompositions.
func (s *Service) ListDecompositions(ctx context.Context, p Principal, runID string) ([]recon.Decomposition, error) {
	var out []recon.Decomposition
	err := s.withRun(ctx, p, runID, ReadRoles, func(tx store.Tx, r store.Run) error {
		if r.Status != "completed" {
			return &ConflictError{"the run has no results: it is " + r.Status}
		}
		var err error
		out, err = tx.ListDecompositions(ctx, r.ID, r.RequestedAt)
		return err
	})
	return out, err
}

// DirectiveRequest is a manual directive (D4).
type DirectiveRequest struct {
	Kind     string
	Subjects []string
	// SubjectRevisions are the revisions the person decided on, by record id. The engine applies a decision
	// about a tender only to the revision named here.
	SubjectRevisions map[string]int
	Justification    string
	ResolutionID     string
	Revokes          string
}

var directiveKinds = []string{"force_match", "force_unmatch", "accept_variance", "exclude_record", "revoke"}

// RecordDirective appends a directive and requests a run that applies it. Directives change what
// counts as reconciled, so only a human approver may record one: never an API key, never an
// automated caller (the AI may propose, a person decides).
func (s *Service) RecordDirective(ctx context.Context, p Principal, scopeID string, d DirectiveRequest) (store.Directive, bool, error) {
	if p.Type != "user" {
		return store.Directive{}, false, ErrForbidden
	}
	if !slices.Contains(directiveKinds, d.Kind) {
		return store.Directive{}, false, &InvalidError{"invalid_kind", "kind must be one of " + strings.Join(directiveKinds, ", ")}
	}
	if j := strings.TrimSpace(d.Justification); utf8.RuneCountInString(j) < 10 || utf8.RuneCountInString(j) > 2000 {
		return store.Directive{}, false, &InvalidError{"invalid_justification", "a justification of 10 to 2000 characters is required"}
	}
	want := map[string][2]int{"force_match": {2, 50}, "force_unmatch": {2, 2}, "accept_variance": {2, 50},
		"exclude_record": {1, 1}, "revoke": {0, 0}}[d.Kind]
	if len(d.Subjects) < want[0] || len(d.Subjects) > want[1] {
		return store.Directive{}, false, &InvalidError{"invalid_subjects",
			fmt.Sprintf("%s takes %d to %d record ids", d.Kind, want[0], want[1])}
	}
	subs := make([]string, len(d.Subjects))
	for i, id := range d.Subjects {
		u, err := uuid.Parse(id)
		if err != nil {
			return store.Directive{}, false, &InvalidError{"invalid_subjects", "subjects must be record ids"}
		}
		subs[i] = u.String()
	}
	if c := slices.Clone(subs); len(slices.Compact(slices.Sorted(slices.Values(c)))) != len(subs) {
		return store.Directive{}, false, &InvalidError{"invalid_subjects", "subjects must be distinct"}
	}
	revisions := map[string]int{}
	for id, rev := range d.SubjectRevisions {
		u, err := uuid.Parse(id)
		if err != nil || !slices.Contains(subs, u.String()) || rev < 1 {
			return store.Directive{}, false, &InvalidError{"invalid_subjects", "subject_revisions maps subjects to their revision, 1 or more"}
		}
		revisions[u.String()] = rev
	}
	in := store.Directive{ScopeID: scopeID, Kind: d.Kind, Subjects: subs, Revisions: revisions, Justification: strings.TrimSpace(d.Justification),
		Author: p.by()}
	if d.ResolutionID != "" {
		u, err := uuid.Parse(d.ResolutionID)
		if err != nil {
			return store.Directive{}, false, &InvalidError{"invalid_resolution", "resolution_id must be a UUID"}
		}
		r := u.String()
		in.ResolutionID = &r
	}
	if (d.Kind == "revoke") != (d.Revokes != "") {
		return store.Directive{}, false, &InvalidError{"invalid_revoke", "revokes_directive_id is required for, and only for, revoke"}
	}
	var out store.Directive
	var created bool
	var undone *string // the resolution whose directive a revoke ends
	// The scope lock orders directives against run requests: see store.RequestRun on as_of.
	err := s.withScope(ctx, p, scopeID, DirectiveRoles, true, func(tx store.Tx, sc store.Scope) error {
		if d.Kind == "revoke" {
			if _, err := uuid.Parse(d.Revokes); err != nil {
				return &InvalidError{"invalid_revoke", "revokes_directive_id must be a directive of this scope"}
			}
			target, err := tx.GetDirective(ctx, d.Revokes)
			if errors.Is(err, store.ErrNotFound) || err == nil && (target.ScopeID != scopeID || target.Kind == "revoke") {
				return &InvalidError{"invalid_revoke", "revokes_directive_id must be a directive of this scope"}
			}
			if err != nil {
				return err
			}
			in.Revokes, undone = &target.ID, target.ResolutionID
		}
		var err error
		if out, created, err = tx.RecordDirective(ctx, in); err != nil {
			return err
		}
		if !created {
			same := out.ScopeID == scopeID && out.Kind == d.Kind && slices.Equal(out.Subjects, subs) && maps.Equal(out.Revisions, revisions) &&
				equalPtr(out.ResolutionID, in.ResolutionID)
			switch {
			case same:
				return nil // a replay: answer with the directive it created
			case d.Kind == "revoke":
				return &ConflictError{"the directive is already revoked"}
			default:
				return &ConflictError{"resolution_id was already used for a different directive"}
			}
		}
		if _, _, err = tx.RequestRun(ctx, scopeID, store.RequestOptions{By: p.by()}); err != nil {
			return err
		}
		if out.Kind == "revoke" { // on the directive it ends, so that one's history is in one place
			return audit(ctx, tx, p, sc.MerchantID, "directive.revoked", "directive", *out.Revokes,
				map[string]any{"scope_id": sc.ID, "revoke_directive_id": out.ID, "resolution_id": undone})
		}
		return audit(ctx, tx, p, sc.MerchantID, "directive.recorded", "directive", out.ID, map[string]any{"scope_id": sc.ID,
			"kind": out.Kind, "record_ids": out.Subjects, "record_revisions": out.Revisions, "resolution_id": out.ResolutionID})
	})
	return out, created, err
}

func equalPtr(a, b *string) bool { return (a == nil) == (b == nil) && (a == nil || *a == *b) }
