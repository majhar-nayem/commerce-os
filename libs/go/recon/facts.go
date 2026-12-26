package recon

import (
	"bufio"
	"crypto/sha256"
	"encoding/json"
	"io"
	"time"
)

// Facts are what a run says to readers outside the service, one line of JSON each: the verdict on every
// record and the breakdown of every payout, without traces, references or descriptions. They are derived
// from the result, so they are not part of its hash.

// RecordFact is the verdict on one record.
type RecordFact struct {
	Type string `json:"type"` // record
	// Key names the record in every revision and every run, so a later verdict replaces an earlier one.
	Key       string `json:"record_key"`
	Kind      string `json:"kind"`
	AccountID string `json:"account_id"`
	// Exactly one of these is set: when it happened, or the date the bank booked it on, which has no time
	// and belongs to no time zone.
	OccurredAt string `json:"occurred_at,omitempty"`
	BookedOn   string `json:"booked_on,omitempty"`
	Outcome    string `json:"outcome"`
	Amount     int64  `json:"amount_minor"`
	Currency   string `json:"currency"`
	// The difference its match accepted, or would accept if the outcome is proposed. It is said once per match, on the match's left record, so that
	// the variances of a run add up.
	Variance int64 `json:"variance_minor"`
}

// PayoutFact is the breakdown of one payout.
type PayoutFact struct {
	Type       string      `json:"type"`      // payout
	PayoutID   string      `json:"payout_id"` // as the provider names it
	AccountID  string      `json:"account_id"`
	PayoutDate string      `json:"payout_date"` // when the provider says it arrives, else when it was made
	Amount     int64       `json:"payout_amount_minor"`
	Currency   string      `json:"currency"`
	Components []Component `json:"components"`
	Residual   int64       `json:"residual_minor"`
	Status     string      `json:"status"`
}

// Statuses of a payout fact beside those of a decomposition.
const (
	payoutExcluded = "excluded" // a person took it out of reconciliation
	payoutUnpaid   = "not_paid" // it failed or was canceled: no money moved
)

// facts holds what WriteFacts needs. The records are not copied: a run may have millions.
type facts struct {
	records map[string]*Record // by id
	settled map[string]bool    // matched in an earlier run and only settled with their payout now
	idle    map[string]bool    // no money was due or taken yet, so there is no verdict
	carries map[string]bool    // the left record of each match with a variance
	payouts []PayoutFact
}

// newFacts prepares the facts of a finished result.
func (s *runState) newFacts(res *Result, byID map[string]*Record) *facts {
	f := &facts{records: byID, settled: s.consumed, idle: map[string]bool{}, carries: map[string]bool{}}
	for _, r := range s.pool {
		if s.nothingDue(r) || s.notes[r.ID] == "nothing_captured" {
			f.idle[r.ID] = true
		}
	}
	for _, g := range res.Groups {
		for _, m := range g.Members {
			if g.Variance != 0 && m.Role == "left" {
				f.carries[m.RecordID] = true
				break
			}
		}
	}
	explained := map[string]*Decomposition{}
	for i := range res.Decompositions {
		explained[res.Decompositions[i].PayoutID] = &res.Decompositions[i]
	}
	var members map[string][]*Record
	for _, it := range res.Items {
		p := byID[it.RecordID]
		if p.Kind != KindPayout || it.Outcome == OutcomeDuplicate {
			continue
		}
		if d := explained[p.ID]; d != nil {
			f.payouts = append(f.payouts, payoutFact(p, *d))
			continue
		}
		// This run did not have to explain the payout, but an earlier one may have: say what holds now, or
		// readers keep the old breakdown forever.
		d := Decomposition{AccountID: p.AccountID, Amount: p.Amount, Currency: p.Currency, Residual: -p.Amount}
		switch {
		case p.PayoutStatus == "failed" || p.PayoutStatus == "canceled":
			d.Status = payoutUnpaid
		case it.Outcome == OutcomeExcluded:
			d.Status = payoutExcluded
		default:
			if members == nil {
				members = s.payoutMembers()
			}
			// Its parts, if they add up; if not, that is no reason to fail a run that did not need them.
			if b, err := breakdown(p, members[payoutKey(p.AccountID, p.ExternalID)]); err == nil {
				d = b
			}
			d.Status = it.Outcome
		}
		f.payouts = append(f.payouts, payoutFact(p, d))
	}
	return f
}

func payoutFact(p *Record, d Decomposition) PayoutFact {
	f := PayoutFact{Type: "payout", PayoutID: p.ExternalID, AccountID: p.AccountID, Amount: d.Amount, Currency: d.Currency,
		PayoutDate: p.PayoutDate.Format(time.DateOnly), Components: d.Components, Residual: d.Residual, Status: d.Status}
	if f.Components == nil {
		f.Components = []Component{}
	}
	return f
}

func (f *facts) record(it Item) RecordFact {
	r := f.records[it.RecordID]
	out := RecordFact{Type: "record", Kind: r.Kind, AccountID: r.AccountID, Outcome: it.Outcome, Amount: it.Amount,
		Currency: it.Currency}
	key := r.naturalKey()
	if it.Outcome == OutcomeDuplicate { // it shares its natural key with the record that won
		key += "\x00" + r.ID
	}
	sum := sha256.Sum256([]byte(key))
	out.Key = hexString(sum[:])
	if r.Kind == KindBankLine {
		out.BookedOn = r.At.Format(time.DateOnly)
	} else {
		out.OccurredAt = r.At.UTC().Format(time.RFC3339Nano)
	}
	if f.carries[it.RecordID] {
		out.Variance = it.Variance
	}
	return out
}

// WriteFacts writes the facts, one JSON object per line: records, then payouts, each in a total order. A
// record that was matched in an earlier run and is only settled with its payout now is left out: it keeps
// the verdict, and the variance, it got then. So is an order that nothing was due or captured on: counting it
// as unmatched would say that money is missing.
func (res *Result) WriteFacts(w io.Writer) error {
	buf := bufio.NewWriter(w)
	enc := json.NewEncoder(buf)
	for _, it := range res.Items {
		if res.facts.settled[it.RecordID] || res.facts.idle[it.RecordID] {
			continue
		}
		if err := enc.Encode(res.facts.record(it)); err != nil {
			return err
		}
	}
	for _, p := range res.facts.payouts {
		if err := enc.Encode(p); err != nil {
			return err
		}
	}
	return buf.Flush()
}
