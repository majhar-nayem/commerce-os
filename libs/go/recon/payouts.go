package recon

import (
	"cmp"
	"fmt"
	"slices"
	"time"

	"github.com/majhar-nayem/commerce-os/libs/go/money"
)

func payoutKey(accountID, externalID string) string { return accountID + "\x00" + externalID }

// decomposePayouts explains every open payout by the provider transactions reported in it, then
// links it to its bank deposit (§5.6.4 step 5). Components plus residual equal the payout exactly
// (INV-R-2); a non-zero residual is a finding.
func (s *runState) decomposePayouts() error {
	members := s.payoutMembers()
	var payouts, banks []*Record
	for _, r := range s.pool {
		if !s.available(r) {
			continue
		}
		switch r.Kind {
		case KindPayout:
			payouts = append(payouts, r)
		case KindBankLine:
			banks = append(banks, r)
		}
	}
	byTime := func(a, b *Record) int { return cmp.Or(a.At.Compare(b.At), cmp.Compare(a.ID, b.ID)) }
	slices.SortFunc(payouts, byTime)
	slices.SortFunc(banks, byTime)
	bankTaken := map[string]bool{}
	window := time.Duration(s.in.Rules.Payouts.BankWindowDays) * 24 * time.Hour

	for _, p := range payouts {
		if p.PayoutStatus == "failed" || p.PayoutStatus == "canceled" {
			s.notes[p.ID] = "payout_not_paid"
			continue
		}
		key := payoutKey(p.AccountID, p.ExternalID)
		ms := members[key]
		slices.SortFunc(ms, recordOrder)
		d, err := breakdown(p, ms)
		if err != nil {
			return err
		}
		var bank *Record
		if d.Residual == 0 {
			from := p.PayoutDate.Add(-24 * time.Hour) // a deposit booked a day early in another zone
			var best time.Duration
			for _, b := range banks {
				if bankTaken[b.ID] || !s.available(b) || b.Currency != p.Currency || b.Amount != -p.Amount ||
					b.At.Before(from) || b.At.After(p.PayoutDate.Add(window)) {
					continue
				}
				gap := b.At.Sub(p.PayoutDate)
				if gap < 0 {
					gap = -gap
				}
				if bank == nil || gap < best {
					bank, best = b, gap
				}
			}
		}
		switch {
		case d.Residual != 0:
			d.Status = "residual"
			s.notes[p.ID] = "payout_residual"
		case bank == nil:
			d.Status = "awaiting_deposit"
			s.notes[p.ID] = "awaiting_deposit"
		default:
			d.Status = "balanced"
			d.BankLineIDs = []string{bank.ID}
			bankTaken[bank.ID] = true
			s.balanced[key] = true
			for _, m := range ms {
				s.paid[m.ID] = true
			}
			s.settle(p, bank, ms)
		}
		s.decomps = append(s.decomps, d)
	}
	return nil
}

// payoutMembers are the provider transactions of each payout, by payoutKey.
func (s *runState) payoutMembers() map[string][]*Record {
	members := map[string][]*Record{}
	for _, list := range [][]*Record{s.pool, s.settled} {
		for _, r := range list {
			if r.Kind == KindProviderTransaction && !s.excluded[r.ID] && r.Fields["payout_external_id"] != "" {
				k := payoutKey(r.AccountID, r.Fields["payout_external_id"])
				members[k] = append(members[k], r)
			}
		}
	}
	return members
}

// settle forms the settlement group of a balanced payout: the payout, its deposit, and the members
// nothing else accounts for: records matched in earlier runs (settled) and open ones no rule
// targets (fees, adjustments). A targeted record left unmatched stays a finding, and so does a capture or
// refund that belongs to an order of the store, whether that order arrived yet or not.
func (s *runState) settle(p, bank *Record, ms []*Record) {
	var rights []*Record
	rights = append(rights, bank)
	for _, m := range ms {
		inPool := s.inPool[m.ID]
		if (!inPool && !s.consumed[m.ID]) || (inPool && s.available(m) && !s.awaitsOrder(m) && !s.in.Rules.targets(m)) {
			rights = append(rights, m)
			if !inPool {
				s.consumed[m.ID] = true
			}
		}
	}
	card := "1:1"
	if len(rights) > 1 {
		card = "N:M"
	}
	s.group(p, rights, card, "confirmed", ruleKeyPayoutSettle, "", 0, 0, "payout_settled")
	g := &s.groups[len(s.groups)-1]
	for i := range g.Members {
		switch g.Members[i].RecordID {
		case p.ID:
			g.Members[i].Role = "payout"
		case bank.ID:
			g.Members[i].Role = "bank"
		default:
			g.Members[i].Role = "left"
		}
	}
}

// breakdown explains a payout by its members, without saying what became of it.
func breakdown(p *Record, ms []*Record) (d Decomposition, _ error) {
	comps := map[string]*Component{}
	add := func(name string, v int64, counted bool) {
		c := comps[name]
		if c == nil {
			c = &Component{Name: name}
			comps[name] = c
		}
		c.Amount += v // bounded below: totals are checked with money.Sum
		if counted {
			c.Count++
		}
	}
	var amounts []money.Amount
	for _, m := range ms {
		if m.Currency != p.Currency {
			return d, fmt.Errorf("%w: payout %s has a member in %s", ErrInvariant, p.ID, m.Currency)
		}
		add(m.TxnKind, m.Amount, true)
		if m.Fee != 0 {
			add("fee", m.Fee, false)
		}
		amounts = append(amounts, money.Amount{Minor: m.Amount, Currency: money.Code(p.Currency)},
			money.Amount{Minor: m.Fee, Currency: money.Code(p.Currency)})
	}
	total, err := money.Sum(money.Code(p.Currency), amounts...)
	if err != nil {
		return d, fmt.Errorf("%w: payout %s: %v", ErrInvariant, p.ID, err)
	}
	payoutAmt := money.Amount{Minor: p.Amount, Currency: money.Code(p.Currency)}
	owed, err := payoutAmt.Neg()
	if err == nil {
		owed, err = owed.Sub(total)
	}
	if err != nil {
		return d, fmt.Errorf("%w: payout %s residual: %v", ErrInvariant, p.ID, err)
	}
	d = Decomposition{PayoutID: p.ID, AccountID: p.AccountID, Amount: p.Amount, Currency: p.Currency,
		ComponentsSum: total.Minor, Residual: owed.Minor, BankLineIDs: []string{}, MemberCount: len(ms)}
	names := make([]string, 0, len(comps))
	for n := range comps {
		names = append(names, n)
	}
	slices.Sort(names)
	var check int64
	for _, n := range names {
		d.Components = append(d.Components, *comps[n])
		check += comps[n].Amount
	}
	if check != d.ComponentsSum || d.ComponentsSum+d.Residual != -d.Amount { // INV-R-2
		return d, fmt.Errorf("%w: payout %s decomposition does not sum", ErrInvariant, p.ID)
	}
	return d, nil
}
