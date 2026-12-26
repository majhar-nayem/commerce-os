package recon

import (
	"cmp"
	"math"
	"slices"
	"time"
)

// The built-in rule for the store's own orders (Part 05 §5.14.12). A tender carries the payment intent it
// was paid with, and the provider repeats that id on every capture and refund, so the match is by exact id
// and at zero tolerance: the captures must add up to the captured part of the tender, and the refunds to
// the refunded part. The tender and those transactions form one group.
//
// An order changes after it matched: a later parcel is captured, a refund is made. So a matched group stays
// with the scope (StateMatched) for HoldDays after its last activity, and is matched again, from scratch,
// when anything in it or on its payment intent changes. The outcome depends only on the records there are,
// never on the order in which they arrived.

const (
	RuleKeyTender   = "builtin_order_tender"
	defaultHoldDays = 180
	maxHoldDays     = 730
)

// TenderRule configures the built-in rule, and says that the scope reconciles the store's own orders: a
// capture or refund that names a payment intent then waits for its order, and a payout never explains it
// away. The rule itself always runs: it can only match records that name the same payment intent, exactly.
type TenderRule struct {
	// HoldDays is how long a matched tender waits for a further capture or refund.
	HoldDays int `json:"hold_days"`
}

func (rs *RuleSet) hold() time.Duration {
	days := defaultHoldDays
	if rs.Tenders != nil {
		days = rs.Tenders.HoldDays
	}
	return time.Duration(days) * 24 * time.Hour
}

// TenderSums explain a tender's verdict: what the order says and what the provider reported.
type TenderSums struct {
	Captured     int64 `json:"captured_minor"`
	CapturesSeen int64 `json:"captures_seen_minor"`
	Refunded     int64 `json:"refunded_minor"`
	RefundsSeen  int64 `json:"refunds_seen_minor"`
}

// intentKey names a payment intent at a provider account, or "" for a record without one.
func intentKey(r *Record) string {
	ref, account := r.field("payment_reference"), r.AccountID
	switch {
	case ref == "":
		return ""
	case r.Kind == KindOrderTender:
		account = r.Fields["provider_account_id"]
	case r.Kind != KindProviderTransaction || !slices.Contains(tenderTxnKinds, r.TxnKind):
		return ""
	}
	return account + "\x00" + ref
}

var tenderTxnKinds = []string{"capture", "refund", "refund_failure"}

// reopen returns the tenders whose earlier match no longer stands: one of its records was replaced, a new
// record names its payment intent, or a person decided otherwise. What did not change is not matched again.
func (s *runState) reopen(entries map[string]entry) map[string]bool {
	out := map[string]bool{}
	byIntent, group := map[string]string{}, map[string]string{} // held records only
	formed, open := map[string]string{}, map[string]bool{}
	byID, onIntent := map[string]*Record{}, map[string][]*Record{}
	for _, e := range entries {
		if e.was != "" {
			out[e.was] = true
		}
		byID[e.rec.ID] = e.rec
		if e.item.State == StateOpen {
			open[e.rec.ID] = true
		}
		if k := intentKey(e.rec); k != "" && e.rec.Kind == KindProviderTransaction {
			onIntent[k] = append(onIntent[k], e.rec)
		}
		t := e.item.Tender
		if t == "" {
			continue
		}
		group[e.rec.ID] = t
		if e.rec.Kind == KindOrderTender {
			byIntent[intentKey(e.rec)], formed[t] = t, e.item.Directive
			if d := e.item.Directive; d != "" && !s.active[d] {
				out[t] = true
			}
		}
	}
	for _, e := range entries {
		if e.fresh && e.item.State == StateOpen {
			if t := byIntent[intentKey(e.rec)]; t != "" {
				out[t] = true
			}
		}
	}
	excluded := map[string]bool{}
	for _, d := range s.in.Directives {
		if d.Kind == "exclude_record" {
			for _, id := range d.Subjects {
				excluded[id] = true
			}
		}
	}
	for _, d := range s.in.Directives {
		switch d.Kind {
		case "force_unmatch":
			if len(d.Subjects) == 2 {
				a, b := d.Subjects[0], d.Subjects[1]
				if t := group[a]; t != "" && t == group[b] && (t == a || t == b) {
					out[t] = true
				}
			}
		case "force_match", "accept_variance":
			// A person corrects what the rule matched. Only a decision that can be applied takes a group apart:
			// any other would do so in every run.
			for _, t := range d.Subjects {
				if group[t] != t || formed[t] != "" {
					continue
				}
				free := func(id string) *Record {
					if r := byID[id]; r != nil && !excluded[id] && (group[id] == t || group[id] == "" && open[id]) {
						return r
					}
					return nil
				}
				if _, _, refused := s.decide(d, free, onIntent); refused == "" {
					out[t] = true
				} else {
					s.refusedOn[d.ID] = refused
				}
			}
		}
	}
	return out
}

// refuseTender says why a decision about a tender does not cover the amounts a person saw, or "". A tender
// keeps its id across revisions, so the decision names the revision; and it names every transaction there is
// on the payment intent, unless a person set that one apart. Leaving one out would settle a difference that
// was never on the screen, and push out a capture that had matched. A decision that already formed the
// group stands when a further transaction appears: that one is a finding of its own.
func (s *runState) refuseTender(d Directive, t *Record, members []*Record, open func(id string) *Record, onIntent []*Record) string {
	switch d.Revisions[t.ID] {
	case t.Revision:
	case 0:
		return "tender_revision_missing"
	default:
		return "subject_revised"
	}
	named := map[string]bool{}
	for _, r := range members {
		if named[r.ID] = true; s.forbidden[pairKey(t.ID, r.ID)] {
			return "forbidden_by_directive"
		}
	}
	if s.decided[t.ID] == d.ID {
		return ""
	}
	for _, r := range onIntent {
		if !named[r.ID] && r.Currency == t.Currency && !s.forbidden[pairKey(t.ID, r.ID)] && open(r.ID) != nil {
			return "transactions_missing"
		}
	}
	return ""
}

// awaitsOrder reports whether a capture or refund belongs to one of the store's orders: it was seen on a
// tender's payment intent, or the scope says that its orders come from the store and it names an intent.
func (s *runState) awaitsOrder(r *Record) bool {
	return s.linked[r.ID] || s.in.Rules.Tenders != nil && r.Kind == KindProviderTransaction && intentKey(r) != ""
}

// matchTenders runs the built-in rule. It comes before the scope's own rules, which never see a transaction
// that names one of the store's payment intents.
func (s *runState) matchTenders() {
	tenders, txns := map[string][]*Record{}, map[string][]*Record{}
	for _, r := range s.pool {
		if r.Kind == KindOrderTender {
			k := intentKey(r)
			tenders[k] = append(tenders[k], r)
		}
	}
	held := map[string]*Record{} // matched earlier, and nothing about them changed
	for _, r := range s.held {
		if r.Kind == KindOrderTender {
			held[intentKey(r)] = r
		}
	}
	matched := map[string][]*Record{} // tender id -> the transactions it is matched with
	for _, list := range [][]*Record{s.held, s.settled} {
		for _, r := range list {
			if t := s.tender[r.ID]; t != "" && t != r.ID {
				matched[t] = append(matched[t], r)
			}
		}
	}
	all, extra := map[string][]*Record{}, map[string][]*Record{} // on the intent of a tender in the pool, of a held one
	for _, r := range s.pool {
		if r.Kind != KindProviderTransaction {
			continue
		}
		k := intentKey(r)
		if k == "" {
			continue
		}
		switch t := held[k]; {
		case len(tenders[k]) > 0:
			s.linked[r.ID] = true
			all[k] = append(all[k], r)
			if s.available(r) {
				txns[k] = append(txns[k], r)
			}
		case t != nil: // the group stands without it
			s.linked[r.ID] = true
			s.notes[r.ID] = "exceeds_tender"
			extra[k] = append(extra[k], r)
		case s.awaitsOrder(r):
			s.notes[r.ID] = "no_tender"
		}
	}
	for k, list := range extra {
		for _, r := range list {
			s.related[r.ID] = others(r, []*Record{held[k]}, matched[held[k].ID], list)
		}
	}
	keys := make([]string, 0, len(tenders))
	for k := range tenders {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for _, k := range keys {
		slices.SortFunc(txns[k], byAge)
		open := slices.DeleteFunc(slices.Clone(tenders[k]), func(r *Record) bool { return !s.available(r) })
		switch len(open) {
		case 0: // a person decided about it: what is left on the intent is extra
			for _, r := range txns[k] {
				s.notes[r.ID] = "exceeds_tender"
				s.related[r.ID] = others(r, tenders[k], all[k])
			}
		case 1:
			s.related[open[0].ID] = txns[k]
			for _, r := range txns[k] {
				s.related[r.ID] = others(r, open, txns[k])
			}
			s.matchTender(open[0], txns[k])
		default: // one intent pays one tender: never guess which
			for _, r := range slices.Concat(open, txns[k]) {
				s.notes[r.ID] = "ambiguous_payment_intent"
				s.related[r.ID] = others(r, open, txns[k])
			}
		}
	}
	// The amounts of a tender decide which transactions belong to it, so two of them cannot be kept apart.
	for _, d := range s.in.Directives {
		if d.Kind == "force_unmatch" && len(d.Subjects) == 2 {
			a, b := d.Subjects[0], d.Subjects[1]
			if t := s.tender[a]; t != "" && t == s.tender[b] && t != a && t != b {
				s.unapplied = append(s.unapplied, Unapplied{d.ID, "same_payment_intent"})
			}
		}
	}
}

// others are the first maxRelated records of the lists besides r.
func others(r *Record, lists ...[]*Record) []*Record {
	var out []*Record
	for _, list := range lists {
		for _, o := range list {
			if len(out) == maxRelated {
				return out
			}
			if o != r {
				out = append(out, o)
			}
		}
	}
	return out
}

func byAge(a, b *Record) int {
	return cmp.Or(a.At.Compare(b.At), cmp.Compare(a.ExternalID, b.ExternalID), cmp.Compare(a.ID, b.ID))
}

// matchTender matches one tender with the transactions on its payment intent, oldest first, or says what is wrong.
func (s *runState) matchTender(t *Record, txns []*Record) {
	var captures, refunds []*Record
	reject := func(r *Record, failed string) {
		s.notes[r.ID] = failed
		s.candidate(r, t, Rule{Key: RuleKeyTender, Priority: -1}, gapOf(r, t), failed)
		s.candidate(t, r, Rule{Key: RuleKeyTender, Priority: -1}, gapOf(r, t), failed)
	}
	for _, r := range txns {
		switch {
		case s.forbidden[pairKey(t.ID, r.ID)]:
			reject(r, "forbidden_by_directive")
		case r.Currency != t.Currency:
			reject(r, "currency") // INV-R-6: there is no FX evidence rule
		case r.TxnKind == "capture":
			captures = append(captures, r)
		default:
			refunds = append(refunds, r)
		}
	}
	nc, capturedSeen, capturesAgree := addUpTo(captures, t.Captured)
	nr, refundedSeen, refundsAgree := addUpTo(refunds, -t.Refunded)
	refundedSeen = -refundedSeen
	s.sums[t.ID] = &TenderSums{Captured: t.Captured, CapturesSeen: capturedSeen, Refunded: t.Refunded, RefundsSeen: refundedSeen}

	// rest reports what the provider has beyond the agreed part, each on its own, and leaves the others
	// alone: they wait for the tender, which carries the one finding.
	rest := func(list []*Record, agreed int, loud bool) {
		for i, r := range list {
			switch {
			case i >= agreed && loud:
				reject(r, "exceeds_tender")
			default:
				s.quiet[r.ID] = true
				reject(r, "tender_incomplete")
			}
		}
	}
	switch {
	case t.Captured == 0:
		// Authorised, or cancelled before it was captured: nothing is expected from the provider.
		s.quiet[t.ID] = true
		s.notes[t.ID] = "nothing_captured"
		rest(captures, 0, true)
		rest(refunds, 0, true)
	case capturesAgree && refundsAgree:
		members := append(slices.Clone(captures[:nc]), refunds[:nr]...)
		card := "1:1"
		if len(members) > 1 {
			card = "1:N"
		}
		s.group(t, members, card, "confirmed", RuleKeyTender, "", 0, 0, "matched_by_payment_intent")
		rest(captures[nc:], 0, true)
		rest(refunds[nr:], 0, true)
	case capturesAgree:
		s.notes[t.ID] = "refunds_differ"
		if refundedSeen < t.Refunded {
			s.notes[t.ID] = "refund_not_reported"
		}
		rest(captures, nc, true)
		rest(refunds, 0, refundedSeen > t.Refunded)
	default:
		s.notes[t.ID] = "captures_differ"
		if capturedSeen < t.Captured {
			s.notes[t.ID] = "capture_not_reported"
		}
		rest(captures, 0, capturedSeen > t.Captured)
		rest(refunds, 0, refundedSeen > t.Refunded)
	}
}

func gapOf(a, b *Record) pair {
	p := pair{l: a, r: b, gap: a.At.Sub(b.At)}
	if p.gap < 0 {
		p.gap = -p.gap
	}
	return p
}

// addUpTo finds the longest run of the oldest records that adds up to want, so a record too many is
// reported on its own and the match it does not belong to stands. It also returns the sum of them all.
func addUpTo(list []*Record, want int64) (n int, total int64, ok bool) {
	ok = want == 0
	for i, r := range list {
		if r.Amount > 0 && total > math.MaxInt64-r.Amount || r.Amount < 0 && total < -math.MaxInt64-r.Amount {
			break // no such sum is an amount; what was added so far already differs
		}
		total += r.Amount
		if total == want {
			n, ok = i+1, true
		}
	}
	return n, total, ok
}

// keep returns what the scope carries forward: open records, transactions that await their payout, and
// matched tenders that may still change.
func (s *runState) keep() []OpenItem {
	var out []OpenItem
	last := map[string]time.Time{} // a tender's last activity
	touch := func(r *Record) {
		if t := s.tender[r.ID]; t != "" && r.At.After(last[t]) {
			last[t] = r.At
		}
	}
	for _, list := range [][]*Record{s.pool, s.settled, s.held} {
		for _, r := range list {
			touch(r)
		}
	}
	hold := s.in.Rules.hold()
	carry := func(r *Record, awaitsPayout bool) {
		it := OpenItem{State: StateSettled, PaidOut: s.paid[r.ID], Record: *r}
		if t := s.tender[r.ID]; t != "" && s.in.AsOf.Sub(last[t]) <= hold {
			it.Tender, it.Directive = t, s.formedBy[r.ID]
			if !awaitsPayout {
				it.State = StateMatched
			}
		} else if !awaitsPayout {
			return
		}
		out = append(out, it)
	}
	for _, r := range s.pool {
		it := s.items[r.ID]
		switch {
		case it.Outcome == OutcomeExcluded || it.Outcome == OutcomeDuplicate || s.nothingDue(r):
		case s.confirmed[r.ID]:
			carry(r, s.awaitsPayout(r))
		case s.notes[r.ID] == "nothing_captured" && s.in.AsOf.Sub(r.At) > hold: // it never will be
		default:
			out = append(out, OpenItem{State: StateOpen, PaidOut: s.paid[r.ID], OnTender: s.linked[r.ID], Record: *r})
		}
	}
	for _, r := range s.settled {
		carry(r, !s.consumed[r.ID])
	}
	for _, r := range s.held {
		carry(r, false)
	}
	return out
}

// nothingDue: an order for nothing, say one a promotion paid in full, has no payment to look for.
func (s *runState) nothingDue(r *Record) bool {
	return r.Kind == KindOrder && r.Amount == 0 && s.grouped[r.ID] == ""
}
