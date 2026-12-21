package money

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strconv"
)

// canonicalInt is the only accepted form of amount_minor in JSON: no sign but '-', no leading
// zeros, and no "-0" (M2.3).
var canonicalInt = regexp.MustCompile(`^(0|-?[1-9][0-9]*)$`)

// MarshalJSON writes {"amount_minor":"-125050","currency":"BDT"}: the integer is a string so that
// JavaScript clients never lose precision above 2^53 (M2.3).
func (a Amount) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteString(`{"amount_minor":"`)
	b.WriteString(strconv.FormatInt(a.Minor, 10))
	b.WriteString(`","currency":`)
	cur, err := json.Marshal(string(a.Currency))
	if err != nil {
		return nil, err
	}
	b.Write(cur)
	b.WriteByte('}')
	return b.Bytes(), nil
}

// UnmarshalJSON accepts only the canonical encoding. A numeric amount_minor is refused with
// invalid_amount_encoding (M2.3), an unknown currency with unknown_currency (M3.6).
func (a *Amount) UnmarshalJSON(data []byte) error {
	var raw struct {
		Minor    json.RawMessage `json:"amount_minor"`
		Currency *string         `json:"currency"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return fail(ErrInvalidAmountEncoding, "%v", err)
	}
	var minor string
	if len(raw.Minor) == 0 || raw.Currency == nil || json.Unmarshal(raw.Minor, &minor) != nil {
		return fail(ErrInvalidAmountEncoding, "amount_minor must be a string and currency is required")
	}
	if !canonicalInt.MatchString(minor) {
		return fail(ErrInvalidAmountEncoding, "amount_minor %q", minor)
	}
	v, err := strconv.ParseInt(minor, 10, 64)
	if err != nil {
		return fail(ErrOverflow, "amount_minor %q", minor)
	}
	parsed, err := New(v, Code(*raw.Currency))
	if err != nil {
		return err
	}
	*a = parsed
	return nil
}
