package money

import (
	"math/big"
	"sort"
)

// Allocate splits total across members in proportion to their weights with the largest-remainder
// method; ties go to the lowest id (M4, TV-9.1). The shares always sum to total exactly.
// Weights must be non-negative and not all zero; ids must be distinct, because they decide ties.
func Allocate(total int64, weights []int64, ids []string) ([]int64, error) {
	bw := make([]*big.Int, len(weights))
	for i, w := range weights {
		bw[i] = big.NewInt(w)
	}
	shares, err := allocateBig(big.NewInt(total), bw, ids)
	if err != nil {
		return nil, err
	}
	out := make([]int64, len(shares))
	for i, s := range shares {
		out[i] = s.Int64() // each share lies between 0 and total, so it fits
	}
	return out, nil
}

func allocateBig(total *big.Int, weights []*big.Int, ids []string) ([]*big.Int, error) {
	if len(weights) != len(ids) || len(weights) == 0 {
		return nil, fail(ErrInvalidWeight, "%d weights for %d ids", len(weights), len(ids))
	}
	seen := make(map[string]bool, len(ids))
	sumW := new(big.Int)
	for i, w := range weights {
		if w.Sign() < 0 {
			return nil, fail(ErrInvalidWeight, "weight %s for %q", w, ids[i])
		}
		if seen[ids[i]] {
			return nil, fail(ErrDuplicateID, "%q", ids[i])
		}
		seen[ids[i]] = true
		sumW.Add(sumW, w)
	}
	if sumW.Sign() == 0 {
		return nil, fail(ErrZeroWeights, "")
	}
	// Work on the magnitude, then give the shares the total's sign: rounding is symmetric.
	mag := new(big.Int).Abs(total)
	shares := make([]*big.Int, len(weights))
	rems := make([]*big.Int, len(weights))
	given := new(big.Int)
	for i, w := range weights {
		q, r := new(big.Int).QuoRem(new(big.Int).Mul(mag, w), sumW, new(big.Int))
		shares[i], rems[i] = q, r
		given.Add(given, q)
	}
	left := new(big.Int).Sub(mag, given).Int64() // fewer than len(weights) units remain
	order := make([]int, len(weights))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool {
		if c := rems[order[a]].Cmp(rems[order[b]]); c != 0 {
			return c > 0
		}
		return ids[order[a]] < ids[order[b]]
	})
	for k := int64(0); k < left; k++ {
		shares[order[k]].Add(shares[order[k]], big.NewInt(1))
	}
	if total.Sign() < 0 {
		for _, s := range shares {
			s.Neg(s)
		}
	}
	return shares, nil
}

// Tolerance is a match tolerance (M6.1). Nil fields are unset; with both unset only exact equality
// is within tolerance; with both set a difference must satisfy both.
type Tolerance struct {
	AbsoluteMinor *int64
	RelativeBps   *int64
}

// Within reports whether a is within the tolerance of b, using integer arithmetic only (M6.2):
// |a - b| <= absolute and |a - b| * 10000 <= relative_bps * |b|.
func (t Tolerance) Within(a, b int64) bool {
	diff := new(big.Int).Sub(big.NewInt(a), big.NewInt(b))
	diff.Abs(diff)
	if t.AbsoluteMinor == nil && t.RelativeBps == nil {
		return diff.Sign() == 0
	}
	if t.AbsoluteMinor != nil && diff.Cmp(big.NewInt(*t.AbsoluteMinor)) > 0 {
		return false
	}
	if t.RelativeBps != nil {
		lhs := new(big.Int).Mul(diff, big.NewInt(10000))
		rhs := new(big.Int).Mul(big.NewInt(*t.RelativeBps), new(big.Int).Abs(big.NewInt(b)))
		if lhs.Cmp(rhs) > 0 {
			return false
		}
	}
	return true
}

// Tender is one way an order was paid, in capture order, with what it has captured and refunded.
type Tender struct {
	ID       string
	Captured int64
	Refunded int64
}

// Share is part of a refund taken from one tender; Amount is negative (money leaves the merchant).
type Share struct {
	ID     string
	Amount int64
}

// AllocateRefund takes a refund from tenders in reverse capture order, the last tender paid first
// (M9.9, TV-9.6), never refunding more than a tender captured (INV-O-3).
func AllocateRefund(tenders []Tender, refund int64) ([]Share, error) {
	if refund < 0 {
		return nil, fail(ErrInvalidAmount, "refund %d", refund)
	}
	left := refund
	var out []Share
	for i := len(tenders) - 1; i >= 0 && left > 0; i-- {
		t := tenders[i]
		if t.Refunded < 0 || t.Refunded > t.Captured {
			return nil, fail(ErrInvalidAmount, "tender %q refunded %d of %d", t.ID, t.Refunded, t.Captured)
		}
		take := min(t.Captured-t.Refunded, left)
		if take > 0 {
			out = append(out, Share{ID: t.ID, Amount: -take})
			left -= take
		}
	}
	if left > 0 {
		return nil, fail(ErrExceedsRefundable, "%d more than the tenders can return", left)
	}
	return out, nil
}
