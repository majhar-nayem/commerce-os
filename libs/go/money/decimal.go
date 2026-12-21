package money

import (
	"math/big"
	"strings"
)

// ExcessPrecision says what to do with more decimals than the currency has (M3.2).
type ExcessPrecision string

const (
	// Reject is the default: the row fails with excess_precision.
	Reject ExcessPrecision = "reject"
	// RoundHalfEven and Truncate may be declared by a CSV profile for a provider known to emit them.
	RoundHalfEven ExcessPrecision = "round_half_even"
	Truncate      ExcessPrecision = "truncate"
)

// ParseOptions are declared per CSV profile (M3.2, M3.4); the zero value is the strict default.
type ParseOptions struct {
	DecimalMark     byte            // '.' when zero
	ExcessPrecision ExcessPrecision // Reject when empty
}

// MaxDecimalLen is the longest decimal string Parse reads; int64 minor units need at most 20 digits.
const MaxDecimalLen = 64

// Parse reads a decimal string as minor units of the currency (M3.1). Accepted form: an optional
// '-', one or more digits, then optionally the decimal mark and one or more digits. Anything else
// (signs, exponents, spaces, group separators) is invalid_decimal: a profile normalises those first.
func Parse(s string, currency Code, opts ParseOptions) (Amount, error) {
	if len(s) > MaxDecimalLen { // bounds the big-number work an untrusted cell can cause
		return Amount{}, fail(ErrInvalidDecimal, "longer than %d characters", MaxDecimalLen)
	}
	exp, err := Exponent(currency)
	if err != nil {
		return Amount{}, err
	}
	mark := opts.DecimalMark
	if mark == 0 {
		mark = '.'
	}
	neg, intPart, fracPart, ok := splitDecimal(s, mark)
	if !ok {
		return Amount{}, fail(ErrInvalidDecimal, "%q", s)
	}
	digits, _ := new(big.Int).SetString(intPart+fracPart, 10)
	if neg {
		digits.Neg(digits)
	}
	scale := len(fracPart)
	var minor *big.Int
	if scale <= exp {
		minor = digits.Mul(digits, pow10(exp-scale))
	} else {
		switch opts.ExcessPrecision {
		case "", Reject:
			return Amount{}, fail(ErrExcessPrecision, "%q has %d decimals, %s has %d", s, scale, currency, exp)
		case RoundHalfEven:
			minor = divRound(digits, pow10(scale-exp), roundHalfEven)
		case Truncate:
			minor = divRound(digits, pow10(scale-exp), roundTowardZero)
		default:
			return Amount{}, fail(ErrInvalidDecimal, "unknown excess-precision mode %q", opts.ExcessPrecision)
		}
	}
	v, err := toInt64(minor)
	if err != nil {
		return Amount{}, err
	}
	return Amount{Minor: v, Currency: currency}, nil
}

// String formats an amount as a plain decimal string ("-1250.50"). This is for files and logs;
// display formatting belongs to the UI (M2.4).
func (a Amount) String() string {
	exp, err := Exponent(a.Currency)
	if err != nil {
		return big.NewInt(a.Minor).String() + " " + string(a.Currency)
	}
	return formatMinor(big.NewInt(a.Minor), exp)
}

func formatMinor(v *big.Int, exp int) string {
	sign := ""
	abs := new(big.Int).Set(v)
	if abs.Sign() < 0 {
		sign = "-"
		abs.Neg(abs)
	}
	s := abs.String()
	if exp == 0 {
		return sign + s
	}
	if len(s) <= exp {
		s = strings.Repeat("0", exp-len(s)+1) + s
	}
	return sign + s[:len(s)-exp] + "." + s[len(s)-exp:]
}

func splitDecimal(s string, mark byte) (neg bool, intPart, fracPart string, ok bool) {
	if strings.HasPrefix(s, "-") {
		neg, s = true, s[1:]
	}
	intPart, fracPart, hasMark := strings.Cut(s, string(mark))
	if !allDigits(intPart) || (hasMark && !allDigits(fracPart)) {
		return false, "", "", false
	}
	return neg, intPart, fracPart, true
}

func allDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// rate is an exact non-negative decimal: num / 10^scale.
type rate struct {
	num   *big.Int
	scale int
}

// parseRate reads a tax or FX rate: digits with an optional '.' fraction, at most maxScale decimals.
// Rates are never negative and never use exponents or percent signs (M9.1, M5.2).
func parseRate(s string, maxScale int) (rate, error) {
	neg, intPart, fracPart, ok := splitDecimal(s, '.')
	if !ok || neg || len(fracPart) > maxScale {
		return rate{}, fail(ErrInvalidRate, "%q", s)
	}
	num, _ := new(big.Int).SetString(intPart+fracPart, 10)
	return rate{num: num, scale: len(fracPart)}, nil
}

type roundingMode int

const (
	roundHalfUp     roundingMode = iota // half away from zero (M9.6 default)
	roundHalfEven                       // banker's rounding (M3.2, M9.10)
	roundTowardZero                     // dropping the excess digits (M3.2)
)

// divRound returns num/den rounded with the mode. den must be positive.
func divRound(num, den *big.Int, mode roundingMode) *big.Int {
	q, r := new(big.Int).QuoRem(num, den, new(big.Int)) // quotient rounded toward zero
	if r.Sign() == 0 || mode == roundTowardZero {
		return q
	}
	twice := new(big.Int).Abs(r)
	twice.Lsh(twice, 1)
	cmp := twice.Cmp(den) // compares |remainder| with half the divisor
	awayFromZero := cmp > 0 || (cmp == 0 && (mode == roundHalfUp || q.Bit(0) == 1))
	if awayFromZero {
		if num.Sign() < 0 {
			q.Sub(q, big.NewInt(1))
		} else {
			q.Add(q, big.NewInt(1))
		}
	}
	return q
}

var (
	minInt64 = big.NewInt(-1 << 63)
	maxInt64 = big.NewInt(1<<63 - 1)
)

func toInt64(v *big.Int) (int64, error) {
	if v.Cmp(minInt64) < 0 || v.Cmp(maxInt64) > 0 {
		return 0, fail(ErrOverflow, "%s does not fit in int64", v.String())
	}
	return v.Int64(), nil
}

func pow10(n int) *big.Int {
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil)
}
