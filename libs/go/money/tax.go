package money

import "math/big"

const (
	taxRateScale = 6  // NUMERIC(9,6), M9.1
	fxRateScale  = 18 // NUMERIC(38,18), M5.2
)

// TaxExclusive returns the tax on a net amount: round(net * rate), half away from zero (M9.6, M9.7).
func TaxExclusive(net int64, taxRate string) (int64, error) {
	r, err := parseRate(taxRate, taxRateScale)
	if err != nil {
		return 0, err
	}
	return toInt64(divRound(new(big.Int).Mul(big.NewInt(net), r.num), pow10(r.scale), roundHalfUp))
}

// TaxInclusive splits a tax-inclusive gross amount: net = round(gross / (1 + rate)) as an exact
// rational, tax = gross - net, so net + tax = gross exactly (M9.7, TV-9.2).
func TaxInclusive(gross int64, taxRate string) (net, tax int64, err error) {
	r, err := parseRate(taxRate, taxRateScale)
	if err != nil {
		return 0, 0, err
	}
	den := new(big.Int).Add(pow10(r.scale), r.num)
	n, err := toInt64(divRound(new(big.Int).Mul(big.NewInt(gross), pow10(r.scale)), den, roundHalfUp))
	if err != nil {
		return 0, 0, err
	}
	return n, gross - n, nil // |n| <= |gross|, so the difference cannot overflow
}

// TaxLine is one taxable line for order-level rounding.
type TaxLine struct {
	ID   string
	Net  int64
	Rate string
}

// TaxOrder rounds tax once per order: the exact line taxes are summed, rounded half away from zero,
// and the total is allocated to the lines by largest remainder in proportion to their exact tax
// (M9.6, TV-9.4). Lines must not mix positive and negative amounts.
func TaxOrder(lines []TaxLine) (total int64, perLine []int64, err error) {
	weights := make([]*big.Int, len(lines))
	ids := make([]string, len(lines))
	exact := new(big.Int) // sum of line taxes, scaled by 10^taxRateScale
	pos, neg := false, false
	for i, l := range lines {
		r, err := parseRate(l.Rate, taxRateScale)
		if err != nil {
			return 0, nil, err
		}
		w := new(big.Int).Mul(big.NewInt(l.Net), r.num)
		w.Mul(w, pow10(taxRateScale-r.scale))
		exact.Add(exact, w)
		pos, neg = pos || w.Sign() > 0, neg || w.Sign() < 0
		weights[i], ids[i] = w.Abs(w), l.ID
	}
	if pos && neg {
		return 0, nil, fail(ErrInvalidWeight, "order-level tax over lines of both signs")
	}
	rounded := divRound(exact, pow10(taxRateScale), roundHalfUp)
	if total, err = toInt64(rounded); err != nil {
		return 0, nil, err
	}
	if !pos && !neg { // every line tax is exactly zero
		return 0, make([]int64, len(lines)), nil
	}
	shares, err := allocateBig(rounded, weights, ids)
	if err != nil {
		return 0, nil, err
	}
	perLine = make([]int64, len(shares))
	for i, s := range shares {
		perLine[i] = s.Int64()
	}
	return total, perLine, nil
}

// Convert prices an amount in another currency at an exact rate (units of `to` per unit of the
// amount's currency), rounding half-even to the target exponent (M9.10). Converting into the same
// currency is refused, and the rate must be positive.
func Convert(a Amount, fxRate string, to Code) (Amount, error) {
	if a.Currency == to {
		return Amount{}, fail(ErrSameCurrency, "%s", to)
	}
	fromExp, err := Exponent(a.Currency)
	if err != nil {
		return Amount{}, err
	}
	toExp, err := Exponent(to)
	if err != nil {
		return Amount{}, err
	}
	r, err := parseRate(fxRate, fxRateScale)
	if err != nil {
		return Amount{}, err
	}
	if r.num.Sign() == 0 {
		return Amount{}, fail(ErrInvalidRate, "rate %q is zero", fxRate)
	}
	num := new(big.Int).Mul(big.NewInt(a.Minor), r.num)
	num.Mul(num, pow10(toExp))
	den := new(big.Int).Mul(pow10(r.scale), pow10(fromExp))
	minor, err := toInt64(divRound(num, den, roundHalfEven))
	if err != nil {
		return Amount{}, err
	}
	return Amount{Minor: minor, Currency: to}, nil
}
