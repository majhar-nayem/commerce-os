package recon

import (
	"cmp"
	"fmt"
	"slices"
)

// classifyLeftovers gives every record still without a verdict an unmatched item and a trace that
// says why (§5.6.4 step 6, INV-R-3).
func (s *runState) classifyLeftovers() {
	for _, r := range s.pool {
		if _, done := s.items[r.ID]; done {
			continue
		}
		reason := "no_rule"
		switch {
		case s.nothingDue(r):
			reason = "nothing_due"
			s.quiet[r.ID] = true
		case s.notes[r.ID] != "":
			reason = s.notes[r.ID]
		case s.tooLarge[r.ID]:
			reason = "block_too_large"
		case len(s.cands[r.ID]) > 0:
			reason = "candidates_rejected"
		case s.in.Rules.targets(r):
			reason = "no_candidate"
		}
		s.item(r, OutcomeUnmatched, "", 0, "")
		s.trace(r, "", reason, TraceDetail{Candidates: s.cands[r.ID]})
	}
}

// result assembles the sorted output, the carried-forward open items and the findings, and checks
// the run's invariants before anything can be stored.
func (s *runState) result() (*Result, error) {
	res := &Result{EngineVersion: EngineVersion, Groups: s.groups, Decompositions: s.decomps, Unapplied: s.unapplied}
	if res.Groups == nil {
		res.Groups = []Group{}
	}
	if res.Decompositions == nil {
		res.Decompositions = []Decomposition{}
	}
	if res.Unapplied == nil {
		res.Unapplied = []Unapplied{}
	}
	for _, it := range s.items {
		res.Items = append(res.Items, *it)
	}
	slices.SortFunc(res.Items, func(a, b Item) int { return cmp.Compare(a.RecordID, b.RecordID) })
	for _, t := range s.traces {
		res.Traces = append(res.Traces, *t)
	}
	slices.SortFunc(res.Traces, func(a, b Trace) int { return cmp.Compare(a.ID, b.ID) })
	for i := range res.Groups {
		slices.SortFunc(res.Groups[i].Members, func(a, b Member) int {
			return cmp.Or(cmp.Compare(a.Role, b.Role), cmp.Compare(a.RecordID, b.RecordID))
		})
	}
	slices.SortFunc(res.Groups, func(a, b Group) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(res.Decompositions, func(a, b Decomposition) int { return cmp.Compare(a.PayoutID, b.PayoutID) })
	slices.SortFunc(res.Unapplied, func(a, b Unapplied) int { return cmp.Compare(a.DirectiveID, b.DirectiveID) })

	byID := map[string]*Record{}
	for _, list := range [][]*Record{s.pool, s.settled, s.dups} {
		for _, r := range list {
			byID[r.ID] = r
		}
	}
	// Open items (D2): every considered record not in a confirmed group, plus the matched ones something
	// still waits for.
	res.OpenItems = s.keep()
	slices.SortFunc(res.OpenItems, func(a, b OpenItem) int { return recordOrder(&a.Record, &b.Record) })

	groups := make(map[string]*Group, len(res.Groups))
	for i := range res.Groups {
		groups[res.Groups[i].ID] = &res.Groups[i]
	}
	// Findings: the exception candidates of this run.
	for _, it := range res.Items {
		r := byID[it.RecordID]
		kind, amount := "", r.Amount
		reason := s.traces[it.TraceID].reason()
		switch it.Outcome {
		case OutcomeUnmatched:
			if s.quiet[r.ID] {
				continue
			}
			kind = map[string]string{KindOrder: "unmatched_order", KindProviderTransaction: "unmatched_provider_transaction",
				KindOrderTender: "unmatched_order",
				KindPayout:      "unmatched_payout", KindBankLine: "unexplained_bank_line"}[r.Kind]
			if r.Kind == KindPayout && (reason == "payout_residual" || reason == "awaiting_deposit") {
				kind = map[string]string{"payout_residual": "payout_residual", "awaiting_deposit": "payout_awaiting_deposit"}[reason]
			}
			if r.Kind == KindOrderTender {
				amount = r.Captured
				if reason == "refund_not_reported" { // the amount in question is the missing refund
					kind, amount = "unsettled_refund", r.Refunded-s.sums[r.ID].RefundsSeen
				}
			}
		case OutcomeDuplicate:
			kind = "duplicate_record"
		case OutcomeProposed:
			if g := groups[it.GroupID]; g != nil && g.Members[0].RecordID == it.RecordID {
				kind = "proposed_match"
			}
		}
		if kind == "" {
			continue
		}
		res.Findings = append(res.Findings, Finding{Fingerprint: FindingFingerprint(kind, r), Kind: kind,
			RecordID: r.ID, Revision: r.Revision, RecordKind: r.Kind, AccountID: r.AccountID, ExternalID: r.ExternalID, Amount: amount,
			Currency: r.Currency, AgeDays: it.AgeDays, GroupID: it.GroupID, Reason: reason,
			Related: relatedTo(s.related[r.ID])})
	}
	slices.SortFunc(res.Findings, func(a, b Finding) int {
		return cmp.Or(cmp.Compare(a.Kind, b.Kind), cmp.Compare(a.RecordID, b.RecordID))
	})
	if res.Findings == nil {
		res.Findings = []Finding{}
	}
	if err := s.check(res); err != nil {
		return nil, err
	}
	for _, it := range res.Items {
		switch it.Outcome {
		case OutcomeMatched:
			res.Counts.Matched++
		case OutcomeVariance:
			res.Counts.Variance++
		case OutcomeProposed:
			res.Counts.Proposed++
		case OutcomeUnmatched:
			res.Counts.Unmatched++
		case OutcomeDuplicate:
			res.Counts.Duplicate++
		case OutcomeExcluded:
			res.Counts.Excluded++
		}
	}
	res.Counts.Items = len(res.Items)
	res.facts = s.newFacts(res, byID)
	return res, nil
}

// maxRelated leaves room for the subject itself in a directive, which takes 50 records.
const maxRelated = 49

func relatedTo(list []*Record) []RelatedRecord {
	var out []RelatedRecord
	for _, r := range list[:min(len(list), maxRelated)] {
		out = append(out, RelatedRecord{RecordID: r.ID, Revision: r.Revision, RecordKind: r.Kind, AccountID: r.AccountID,
			ExternalID: r.ExternalID})
	}
	return out
}

func (t *Trace) reason() string {
	if t == nil {
		return ""
	}
	return t.Reason
}

// awaitsPayout: a matched provider transaction reported in a payout that this run did not balance.
func (s *runState) awaitsPayout(r *Record) bool {
	ext := r.Fields["payout_external_id"]
	return s.in.Rules.Payouts.Enabled && r.Kind == KindProviderTransaction && ext != "" &&
		!s.balanced[payoutKey(r.AccountID, ext)] && s.grouped[r.ID] != "" && !s.paid[r.ID] && !s.settlement[r.ID]
}

// check re-verifies the invariants the database also enforces, so a violation fails the run here.
func (s *runState) check(res *Result) error {
	inConfirmed := map[string]string{}
	for _, g := range res.Groups {
		if len(g.Members) < 2 || g.TraceID == "" || (g.RuleKey == "") == (g.DirectiveID == "") {
			return fmt.Errorf("%w: malformed group %s", ErrInvariant, g.ID)
		}
		for _, m := range g.Members {
			if g.Status != "confirmed" {
				continue
			}
			if prev, ok := inConfirmed[m.RecordID]; ok { // INV-R-1
				return fmt.Errorf("%w: record %s in confirmed groups %s and %s", ErrInvariant, m.RecordID, prev, g.ID)
			}
			inConfirmed[m.RecordID] = g.ID
		}
	}
	for _, it := range res.Items {
		grouped := it.Outcome == OutcomeMatched || it.Outcome == OutcomeVariance || it.Outcome == OutcomeProposed
		switch {
		case grouped != (it.GroupID != ""):
			return fmt.Errorf("%w: item %s group presence", ErrInvariant, it.RecordID)
		case it.Outcome == OutcomeMatched && it.Variance != 0, it.Outcome == OutcomeVariance && it.Variance == 0: // INV-R-4
			return fmt.Errorf("%w: item %s variance", ErrInvariant, it.RecordID)
		case it.Outcome != OutcomeExcluded && it.TraceID == "": // INV-R-3
			return fmt.Errorf("%w: item %s has no trace", ErrInvariant, it.RecordID)
		}
	}
	for _, d := range res.Decompositions { // INV-R-2
		if d.ComponentsSum+d.Residual != -d.Amount || (d.Status == "residual") != (d.Residual != 0) {
			return fmt.Errorf("%w: payout %s decomposition", ErrInvariant, d.PayoutID)
		}
	}
	return nil
}
