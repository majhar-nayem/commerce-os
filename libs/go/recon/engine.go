package recon

import (
	"cmp"
	"errors"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/majhar-nayem/commerce-os/libs/go/money"
)

// Engine limits.
const (
	// MaxPairsPerBlock bounds the pairs one blocking key may produce. A block above it (say, every
	// row sharing an empty-ish reference) is skipped and its records are reported, so one bad key
	// cannot make a run quadratic.
	MaxPairsPerBlock = 10_000
	maxCandidates    = 5
)

// ErrInvariant is an engine invariant violation: the run must fail, never complete partially.
var ErrInvariant = errors.New("recon: invariant violation")

type runState struct {
	in        Input
	pool      []*Record // open records considered by this run, sorted
	settled   []*Record // matched earlier, carried only for their payout's decomposition
	inPool    map[string]bool
	dups      []*Record // records that lost a natural-key clash
	items     map[string]*Item
	traces    map[string]*Trace
	groups    []Group
	grouped   map[string]string // record id -> group id (any status)
	confirmed map[string]bool
	excluded  map[string]bool
	tooLarge  map[string]bool
	forbidden map[[2]string]bool
	cands     map[string][]Candidate
	notes     map[string]string // leftover reason overrides (payouts)
	balanced  map[string]bool   // payout keys (account, external id) balanced in this run
	consumed  map[string]bool   // settled records closed by a balanced payout
	unapplied []Unapplied
	decomps   []Decomposition
}

// Run executes the matching pipeline (§5.6.4). It is a pure function of its input.
func Run(in Input) (*Result, error) {
	if err := in.Rules.Validate(in.Ceiling); err != nil { // INV-R-5: the ceiling may have dropped
		return nil, err
	}
	s := &runState{in: in, items: map[string]*Item{}, traces: map[string]*Trace{}, grouped: map[string]string{},
		confirmed: map[string]bool{}, excluded: map[string]bool{}, tooLarge: map[string]bool{},
		forbidden: map[[2]string]bool{}, cands: map[string][]Candidate{}, notes: map[string]string{},
		balanced: map[string]bool{}, consumed: map[string]bool{}, inPool: map[string]bool{}}
	if err := s.assemble(); err != nil {
		return nil, err
	}
	s.applyDirectives()
	rules := slices.Clone(in.Rules.Rules)
	slices.SortFunc(rules, func(a, b Rule) int { return cmp.Compare(a.Priority, b.Priority) })
	for _, r := range rules {
		if err := s.applyRule(r); err != nil {
			return nil, err
		}
	}
	if in.Rules.Payouts.Enabled {
		if err := s.decomposePayouts(); err != nil {
			return nil, err
		}
	}
	s.classifyLeftovers()
	return s.result()
}

// assemble builds the pool: base open items plus inputs, one revision per natural key (the
// highest); a different record claiming the same key and revision is a duplicate.
func (s *runState) assemble() error {
	type entry struct {
		rec   *Record
		state string
	}
	best := map[string]entry{}
	var dups []*Record
	add := func(r Record, state string) error {
		if r.ID == "" || r.Revision < 1 || r.Currency == "" || r.Amount == math.MinInt64 || r.Fee == math.MinInt64 {
			return fmt.Errorf("%w: record %q is incomplete or out of range", ErrInvariant, r.ID)
		}
		rc := r
		k := rc.naturalKey()
		cur, ok := best[k]
		switch {
		case !ok || rc.Revision > cur.rec.Revision:
			best[k] = entry{&rc, state}
		case rc.Revision == cur.rec.Revision && rc.ID != cur.rec.ID:
			// Keep the lower id; report the other. Deterministic whatever the input order.
			if rc.ID < cur.rec.ID {
				dups = append(dups, cur.rec)
				best[k] = entry{&rc, state}
			} else {
				dups = append(dups, &rc)
			}
		}
		// Otherwise the same record again (an unchanged re-import) or an older revision: keep what is
		// there, including a settled state.
		return nil
	}
	for _, o := range s.in.Base {
		if o.State != StateOpen && o.State != StateSettled {
			return fmt.Errorf("%w: open item state %q", ErrInvariant, o.State)
		}
		if err := add(o.Record, o.State); err != nil {
			return err
		}
	}
	for _, r := range s.in.Records {
		if err := add(r, StateOpen); err != nil {
			return err
		}
	}
	for _, e := range best {
		if e.state == StateSettled {
			s.settled = append(s.settled, e.rec)
		} else {
			s.pool = append(s.pool, e.rec)
			s.inPool[e.rec.ID] = true
		}
	}
	slices.SortFunc(s.pool, recordOrder)
	slices.SortFunc(s.settled, recordOrder)
	slices.SortFunc(dups, recordOrder)
	s.dups = dups
	for _, d := range dups {
		if _, seen := s.items[d.ID]; seen {
			continue
		}
		s.item(d, OutcomeDuplicate, "", 0, "")
		s.trace(d, "", "duplicate_natural_key", TraceDetail{Note: "another record has the same natural key and revision"})
	}
	return nil
}

func recordOrder(a, b *Record) int {
	return cmp.Or(cmp.Compare(a.Kind, b.Kind), cmp.Compare(a.AccountID, b.AccountID),
		cmp.Compare(a.ExternalID, b.ExternalID), cmp.Compare(a.Revision, b.Revision), cmp.Compare(a.ID, b.ID))
}

func (s *runState) available(r *Record) bool {
	_, g := s.grouped[r.ID]
	_, done := s.items[r.ID]
	return !g && !s.excluded[r.ID] && !done
}

// applyDirectives applies human decisions first (§5.6.4 steps 1 and 3), in id order.
func (s *runState) applyDirectives() {
	ds := slices.Clone(s.in.Directives)
	slices.SortFunc(ds, func(a, b Directive) int { return cmp.Compare(a.ID, b.ID) })
	byID := map[string]*Record{}
	for _, r := range s.pool {
		byID[r.ID] = r
	}
	skip := func(d Directive, reason string) { s.unapplied = append(s.unapplied, Unapplied{d.ID, reason}) }
	for _, d := range ds {
		if d.Kind != "exclude_record" {
			continue
		}
		hit := false
		for _, id := range d.Subjects {
			if r := byID[id]; r != nil && s.available(r) {
				s.excluded[id] = true
				s.item(r, OutcomeExcluded, "", 0, "")
				hit = true
			}
		}
		if !hit {
			skip(d, "subjects_not_open")
		}
	}
	for _, d := range ds {
		if d.Kind != "force_unmatch" {
			continue
		}
		if len(d.Subjects) != 2 {
			skip(d, "force_unmatch_needs_two_subjects")
			continue
		}
		s.forbidden[pairKey(d.Subjects[0], d.Subjects[1])] = true
	}
	for _, d := range ds {
		if d.Kind != "force_match" && d.Kind != "accept_variance" {
			continue
		}
		var members []*Record
		ok := len(d.Subjects) >= 2
		for _, id := range d.Subjects {
			r := byID[id]
			if r == nil || !s.available(r) || slices.Contains(members, r) {
				ok = false
				break
			}
			members = append(members, r)
		}
		if !ok {
			skip(d, "subjects_not_open")
			continue
		}
		if slices.ContainsFunc(members, func(r *Record) bool { return r.Currency != members[0].Currency }) {
			skip(d, "mixed_currencies") // INV-R-6: no FX evidence in a manual group
			continue
		}
		// variance = |first| - sum of |rest|, in checked arithmetic: 50 large subjects can overflow.
		parts := []money.Amount{{Minor: magnitude(members[0].Amount), Currency: money.Code(members[0].Currency)}}
		for _, r := range members[1:] {
			parts = append(parts, money.Amount{Minor: -magnitude(r.Amount), Currency: money.Code(r.Currency)})
		}
		sum, err := money.Sum(money.Code(members[0].Currency), parts...)
		if err != nil {
			skip(d, "amount_overflow")
			continue
		}
		variance := sum.Minor
		card := "1:1"
		if len(members) > 2 {
			card = "1:N"
		}
		s.group(members[0], members[1:], card, "confirmed", "", d.ID, variance, 0, "matched_by_directive")
	}
}

func pairKey(a, b string) [2]string {
	if a > b {
		a, b = b, a
	}
	return [2]string{a, b}
}

func magnitude(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

type pair struct {
	l, r     *Record
	variance int64
	gap      time.Duration
	tol      int64
}

// applyRule runs one rule over the records still available.
func (s *runState) applyRule(rule Rule) error {
	blocksL, blocksR := map[string][]*Record{}, map[string][]*Record{}
	for _, r := range s.pool {
		if !s.available(r) {
			continue
		}
		if rule.Left.selects(r) {
			if k := r.field(rule.Block.Left); k != "" {
				blocksL[k] = append(blocksL[k], r)
			}
		}
		if rule.Right.selects(r) {
			if k := r.field(rule.Block.Right); k != "" {
				blocksR[k] = append(blocksR[k], r)
			}
		}
	}
	keys := make([]string, 0, len(blocksL))
	for k := range blocksL {
		if len(blocksR[k]) > 0 {
			keys = append(keys, k)
		}
	}
	slices.Sort(keys)
	var pairs []pair
	for _, k := range keys {
		L, R := blocksL[k], blocksR[k]
		if len(L)*len(R) > MaxPairsPerBlock {
			for _, r := range append(slices.Clone(L), R...) {
				s.tooLarge[r.ID] = true
			}
			continue
		}
		for _, l := range L {
			for _, r := range R {
				if l.ID == r.ID {
					continue
				}
				p, failed := s.evaluate(rule, l, r)
				if failed != "" {
					s.candidate(l, r, rule, p, failed)
					s.candidate(r, l, rule, p, failed)
					continue
				}
				pairs = append(pairs, p)
			}
		}
	}
	slices.SortFunc(pairs, func(a, b pair) int {
		return cmp.Or(cmp.Compare(magnitude(a.variance), magnitude(b.variance)), cmp.Compare(a.gap, b.gap),
			a.l.At.Compare(b.l.At), cmp.Compare(a.l.ID, b.l.ID), cmp.Compare(a.r.ID, b.r.ID))
	})
	status := "confirmed"
	reason := "matched_by_rule"
	if rule.Confidence == "review" {
		status, reason = "proposed", "proposed_by_rule"
	}
	for _, p := range pairs {
		if !s.available(p.l) || !s.available(p.r) {
			s.candidate(p.l, p.r, rule, p, "")
			s.candidate(p.r, p.l, rule, p, "")
			continue
		}
		s.group(p.l, []*Record{p.r}, "1:1", status, rule.Key, "", p.variance, p.tol, reason)
	}
	return nil
}

// evaluate checks a pair's predicates in a fixed order and names the first that fails.
func (s *runState) evaluate(rule Rule, l, r *Record) (pair, string) {
	la, ra := magnitude(amountOf(l, rule.Amount.Left)), magnitude(amountOf(r, rule.Amount.Right))
	p := pair{l: l, r: r, variance: la - ra, gap: l.At.Sub(r.At)}
	if p.gap < 0 {
		p.gap = -p.gap
	}
	p.tol = max(rule.Amount.AbsMinor, la/10000*int64(rule.Amount.Bps)+la%10000*int64(rule.Amount.Bps)/10000)
	switch {
	case s.forbidden[pairKey(l.ID, r.ID)]:
		return p, "forbidden_by_directive"
	case l.Currency != r.Currency:
		return p, "currency" // INV-R-6: engine version 1 has no FX evidence rules
	}
	for _, e := range rule.Equal {
		if l.field(e.Left) == "" || l.field(e.Left) != r.field(e.Right) {
			return p, "equal_" + e.Left
		}
	}
	if p.gap > time.Duration(rule.DateWindowDays)*24*time.Hour {
		return p, "date_window"
	}
	if magnitude(p.variance) > p.tol {
		return p, "amount_tolerance"
	}
	return p, ""
}

// candidate keeps a bounded, totally ordered list of the best counterparts a record had.
func (s *runState) candidate(subject, other *Record, rule Rule, p pair, failed string) {
	list := append(s.cands[subject.ID], Candidate{RecordID: other.ID, RuleKey: rule.Key, priority: rule.Priority,
		Variance: p.variance, DateGapHours: int64(p.gap / time.Hour), Failed: failed})
	slices.SortFunc(list, func(a, b Candidate) int {
		return cmp.Or(cmp.Compare(a.priority, b.priority), cmp.Compare(magnitude(a.Variance), magnitude(b.Variance)),
			cmp.Compare(a.DateGapHours, b.DateGapHours), cmp.Compare(a.RecordID, b.RecordID), cmp.Compare(a.Failed, b.Failed))
	})
	list = slices.CompactFunc(list, func(a, b Candidate) bool { return a.RecordID == b.RecordID && a.RuleKey == b.RuleKey })
	if len(list) > maxCandidates {
		list = list[:maxCandidates]
	}
	s.cands[subject.ID] = list
}

// group records a match group with an item and a trace per member.
func (s *runState) group(left *Record, rights []*Record, card, status, ruleKey, directiveID string,
	variance, tol int64, reason string) {
	id := deriveID(s.in.Fingerprint, "group", ruleKey, directiveID, left.ID)
	outcome := OutcomeMatched
	switch {
	case status == "proposed":
		outcome = OutcomeProposed
	case variance != 0:
		outcome = OutcomeVariance // INV-R-4: an accepted difference is recorded, never hidden
	}
	g := Group{ID: id, Cardinality: card, Status: status, RuleKey: ruleKey, DirectiveID: directiveID,
		Variance: variance, Currency: left.Currency}
	all := append([]*Record{left}, rights...)
	for i, r := range all {
		role := "right"
		if i == 0 {
			role = "left"
		}
		g.Members = append(g.Members, Member{RecordID: r.ID, Revision: r.Revision, Kind: r.Kind, Role: role, Amount: r.Amount})
		var others []string
		for _, o := range all {
			if o != r {
				others = append(others, o.ID)
			}
		}
		t := s.trace(r, ruleKey, reason, TraceDetail{Counterparts: others, Variance: variance, Tolerance: tol})
		if i == 0 {
			g.TraceID = t.ID
		}
		it := s.item(r, outcome, id, variance, ruleKey)
		it.TraceID = t.ID
		s.grouped[r.ID] = id
		if status == "confirmed" {
			s.confirmed[r.ID] = true
		}
	}
	s.groups = append(s.groups, g)
}

func (s *runState) item(r *Record, outcome, groupID string, variance int64, ruleKey string) *Item {
	it := &Item{RecordID: r.ID, Revision: r.Revision, Kind: r.Kind, AccountID: r.AccountID, Outcome: outcome,
		GroupID: groupID, Amount: r.Amount, Currency: r.Currency, Variance: variance, AgeDays: s.ageDays(r), RuleKey: ruleKey}
	if outcome == OutcomeMatched {
		it.Variance = 0
	}
	s.items[r.ID] = it
	return it
}

func (s *runState) trace(r *Record, ruleKey, reason string, d TraceDetail) *Trace {
	t := &Trace{ID: deriveID(s.in.Fingerprint, "trace", r.ID), SubjectRecordID: r.ID, RuleKey: ruleKey, Reason: reason, Detail: d}
	s.traces[t.ID] = t
	if it := s.items[r.ID]; it != nil {
		it.TraceID = t.ID
	}
	return t
}

func (s *runState) ageDays(r *Record) int {
	if d := s.in.AsOf.Sub(r.At); d > 0 {
		return int(d / (24 * time.Hour))
	}
	return 0
}
