// Package money implements the CommerceOS money rules (docs/spec/money-and-rounding.md) for Go.
//
// An amount is an integer number of minor units plus an ISO 4217 code (M1.1). There is no floating
// point anywhere in this package (M2.1): arithmetic is checked int64 (M1.7), and every intermediate
// that can exceed int64 uses math/big. The same golden vectors (contracts/money/vectors.json) run
// against the TypeScript and Python implementations (M2.5).
package money

import (
	"errors"
	"fmt"
	"math"
)

// Code is an ISO 4217 alphabetic currency code known to the currency table.
type Code string

// Amount is a signed number of minor units in one currency (M1.1, M1.3).
type Amount struct {
	Minor    int64
	Currency Code
}

// Error carries one of the error codes shared by every implementation (vectors.json "errors").
type Error struct {
	Code   string
	Detail string
}

func (e *Error) Error() string {
	if e.Detail == "" {
		return "money: " + e.Code
	}
	return "money: " + e.Code + ": " + e.Detail
}

// Is lets errors.Is match on the code alone, so callers compare against the sentinels below.
func (e *Error) Is(target error) bool {
	var t *Error
	return errors.As(target, &t) && t.Code == e.Code
}

// Sentinel errors, one per shared error code.
var (
	ErrInvalidDecimal        = &Error{Code: "invalid_decimal"}
	ErrExcessPrecision       = &Error{Code: "excess_precision"}
	ErrUnknownCurrency       = &Error{Code: "unknown_currency"}
	ErrOverflow              = &Error{Code: "overflow"}
	ErrCurrencyMismatch      = &Error{Code: "currency_mismatch"}
	ErrZeroWeights           = &Error{Code: "zero_weights"}
	ErrInvalidWeight         = &Error{Code: "invalid_weight"}
	ErrDuplicateID           = &Error{Code: "duplicate_id"}
	ErrInvalidRate           = &Error{Code: "invalid_rate"}
	ErrSameCurrency          = &Error{Code: "same_currency"}
	ErrExceedsRefundable     = &Error{Code: "exceeds_refundable"}
	ErrInvalidAmount         = &Error{Code: "invalid_amount"}
	ErrInvalidAmountEncoding = &Error{Code: "invalid_amount_encoding"}
)

func fail(sentinel *Error, format string, args ...any) error {
	return &Error{Code: sentinel.Code, Detail: fmt.Sprintf(format, args...)}
}

// New returns an amount after checking the currency against the table.
func New(minor int64, currency Code) (Amount, error) {
	if _, err := Exponent(currency); err != nil {
		return Amount{}, err
	}
	return Amount{Minor: minor, Currency: currency}, nil
}

// Add returns a + b. Different currencies are an error (M2.2); so is leaving int64 (M1.7).
func (a Amount) Add(b Amount) (Amount, error) {
	if a.Currency != b.Currency {
		return Amount{}, fail(ErrCurrencyMismatch, "%s + %s", a.Currency, b.Currency)
	}
	sum, err := addInt64(a.Minor, b.Minor)
	if err != nil {
		return Amount{}, err
	}
	return Amount{Minor: sum, Currency: a.Currency}, nil
}

// Sub returns a - b with the same checks as Add.
func (a Amount) Sub(b Amount) (Amount, error) {
	neg, err := b.Neg()
	if err != nil {
		return Amount{}, err
	}
	return a.Add(neg)
}

// Neg returns -a. The negation of the smallest int64 does not fit and is an overflow.
func (a Amount) Neg() (Amount, error) {
	if a.Minor == math.MinInt64 {
		return Amount{}, fail(ErrOverflow, "-(%d)", a.Minor)
	}
	return Amount{Minor: -a.Minor, Currency: a.Currency}, nil
}

// Sum adds amounts of one currency. An empty list has no currency, so it needs one given.
func Sum(currency Code, amounts ...Amount) (Amount, error) {
	total := Amount{Currency: currency}
	for _, a := range amounts {
		var err error
		if total, err = total.Add(a); err != nil {
			return Amount{}, err
		}
	}
	return total, nil
}

func addInt64(a, b int64) (int64, error) {
	sum := a + b
	// Overflow happened exactly when both operands share a sign that the result does not.
	if (a >= 0) == (b >= 0) && (sum >= 0) != (a >= 0) {
		return 0, fail(ErrOverflow, "%d + %d", a, b)
	}
	return sum, nil
}
