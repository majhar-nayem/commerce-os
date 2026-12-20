// Package profile defines CSV profiles: the declarative description of a file format that turns its
// rows into canonical records (Part 05 §5.5). Nothing is guessed (M3.3): delimiter, decimal mark,
// date formats, time zone, sign conventions and kind mappings are all declared.
package profile

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"time"
)

// SourceKind is the kind of file a profile reads; each produces one canonical record kind.
type SourceKind string

const (
	Orders               SourceKind = "orders"
	ProviderTransactions SourceKind = "provider_transactions"
	Payouts              SourceKind = "payouts"
	BankStatement        SourceKind = "bank_statement"
)

// Definition is version 1 of the profile format. Unknown JSON fields are refused so that a typo in a
// profile fails loudly instead of being ignored.
type Definition struct {
	Format          int               `json:"format"`
	SourceKind      SourceKind        `json:"source_kind"`
	Delimiter       string            `json:"delimiter"`
	DecimalMark     string            `json:"decimal_mark"`
	ExcessPrecision string            `json:"excess_precision"`
	Timezone        string            `json:"timezone"`
	DatetimeFormat  string            `json:"datetime_format"`
	DateFormat      string            `json:"date_format"`
	Currency        Currency          `json:"currency"`
	Columns         map[string]string `json:"columns"`
	DebitCredit     *DebitCredit      `json:"debit_credit,omitempty"`
	Negate          []string          `json:"negate,omitempty"`
	KindMap         map[string]string `json:"kind_map,omitempty"`
	StatusMap       map[string]string `json:"status_map,omitempty"`
	MaxErrorRateBps int               `json:"max_error_rate_bps"`

	location *time.Location
}

// Currency is either read from a column or fixed for the whole file (a single-currency profile).
type Currency struct {
	Column string `json:"column,omitempty"`
	Fixed  string `json:"fixed,omitempty"`
}

// DebitCredit declares separate debit and credit columns (M3.3): a debit is negative, a credit
// positive, and exactly one of them must be filled on each row.
type DebitCredit struct {
	Debit  string `json:"debit"`
	Credit string `json:"credit"`
}

// Datetime formats a profile may declare. A format without an offset is read in Timezone.
var datetimeFormats = map[string]string{
	"rfc3339":      time.RFC3339Nano,
	"iso_datetime": "2006-01-02 15:04:05",
	"unix_seconds": "",
}

// Date formats a profile may declare. Ambiguous orders (DMY vs MDY) must be named, never guessed.
var dateFormats = map[string]string{
	"iso_date":  "2006-01-02",
	"dmy_slash": "02/01/2006",
	"mdy_slash": "01/02/2006",
	"dmy_dot":   "02.01.2006",
	"yyyymmdd":  "20060102",
}

// fieldSpec lists, per source kind, the canonical fields a profile may map and which are required.
type fieldSpec struct {
	required []string
	optional []string
	amounts  []string // fields parsed as money, so they may be negated
}

var fields = map[SourceKind]fieldSpec{
	Orders: {
		required: []string{"external_id", "ordered_at", "amount"},
		optional: []string{"merchant_status", "payment_reference", "customer_ref"},
		amounts:  []string{"amount"},
	},
	ProviderTransactions: {
		required: []string{"external_id", "occurred_at", "kind", "amount"},
		optional: []string{"fee", "net", "settlement_date", "payout_external_id", "order_reference",
			"payment_reference", "description", "source_amount", "source_currency", "fx_rate"},
		amounts: []string{"amount", "fee", "net", "source_amount"},
	},
	Payouts: {
		required: []string{"external_id", "initiated_at", "amount", "status"},
		optional: []string{"arrival_date", "destination_account_ref", "reported_member_count"},
		amounts:  []string{"amount"},
	},
	BankStatement: {
		required: []string{"booked_date", "amount"},
		optional: []string{"external_id", "value_date", "description", "counterparty_name", "bank_reference"},
		amounts:  []string{"amount"},
	},
}

// Canonical provider transaction kinds (M1.5) and payout statuses (Part 08).
var (
	ProviderKinds = []string{"capture", "refund", "refund_failure", "fee", "dispute", "dispute_reversal",
		"reserve_hold", "reserve_release", "payout_return", "adjustment"}
	PayoutStatuses = []string{"pending", "in_transit", "paid", "failed", "canceled"}
)

// Parse decodes and validates a definition.
func Parse(raw []byte) (*Definition, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var d Definition
	if err := dec.Decode(&d); err != nil {
		return nil, fmt.Errorf("profile: %w", err)
	}
	if err := d.validate(); err != nil {
		return nil, fmt.Errorf("profile: %w", err)
	}
	return &d, nil
}

func (d *Definition) validate() error {
	if d.Format != 1 {
		return fmt.Errorf("format %d is not supported (want 1)", d.Format)
	}
	spec, ok := fields[d.SourceKind]
	if !ok {
		return fmt.Errorf("unknown source_kind %q", d.SourceKind)
	}
	if len(d.Delimiter) != 1 || d.Delimiter == "\"" || d.Delimiter == "\n" || d.Delimiter == "\r" {
		return fmt.Errorf("delimiter must be one character other than a quote or line break, got %q", d.Delimiter)
	}
	if d.DecimalMark != "." && d.DecimalMark != "," {
		return fmt.Errorf("decimal_mark must be \".\" or \",\", got %q", d.DecimalMark)
	}
	if d.DecimalMark == d.Delimiter {
		return fmt.Errorf("decimal_mark and delimiter are both %q", d.Delimiter)
	}
	if !slices.Contains([]string{"reject", "round_half_even", "truncate"}, d.ExcessPrecision) {
		return fmt.Errorf("excess_precision must be reject, round_half_even or truncate, got %q", d.ExcessPrecision)
	}
	if d.Timezone == "" || d.Timezone == "Local" {
		return fmt.Errorf("timezone must be an IANA zone name, got %q", d.Timezone)
	}
	loc, err := time.LoadLocation(d.Timezone)
	if err != nil {
		return fmt.Errorf("timezone must be an IANA zone name, got %q", d.Timezone)
	}
	d.location = loc
	if _, ok := datetimeFormats[d.DatetimeFormat]; !ok {
		return fmt.Errorf("unknown datetime_format %q", d.DatetimeFormat)
	}
	if _, ok := dateFormats[d.DateFormat]; !ok {
		return fmt.Errorf("unknown date_format %q", d.DateFormat)
	}
	if (d.Currency.Column == "") == (d.Currency.Fixed == "") {
		return fmt.Errorf("currency needs exactly one of column or fixed")
	}
	if d.MaxErrorRateBps < 0 || d.MaxErrorRateBps > 10000 {
		return fmt.Errorf("max_error_rate_bps must be 0..10000, got %d", d.MaxErrorRateBps)
	}
	allowed := append(slices.Clone(spec.required), spec.optional...)
	for field, header := range d.Columns {
		if !slices.Contains(allowed, field) {
			return fmt.Errorf("column %q is not a field of %s", field, d.SourceKind)
		}
		if header == "" {
			return fmt.Errorf("column %q maps to an empty header", field)
		}
	}
	for _, field := range spec.required {
		if _, ok := d.Columns[field]; ok {
			continue
		}
		if field == "amount" && d.DebitCredit != nil {
			continue
		}
		return fmt.Errorf("required column %q is not mapped", field)
	}
	if d.DebitCredit != nil {
		if _, ok := d.Columns["amount"]; ok {
			return fmt.Errorf("amount is mapped twice: columns.amount and debit_credit")
		}
		if d.DebitCredit.Debit == "" || d.DebitCredit.Credit == "" || d.DebitCredit.Debit == d.DebitCredit.Credit {
			return fmt.Errorf("debit_credit needs two different headers")
		}
	}
	for _, f := range d.Negate {
		if !slices.Contains(spec.amounts, f) {
			return fmt.Errorf("negate: %q is not an amount field of %s", f, d.SourceKind)
		}
	}
	if err := checkMap("kind_map", d.KindMap, d.SourceKind == ProviderTransactions, ProviderKinds); err != nil {
		return err
	}
	return checkMap("status_map", d.StatusMap, d.SourceKind == Payouts, PayoutStatuses)
}

// checkMap requires a non-empty mapping onto canonical values when the kind needs one, and no
// mapping otherwise. Raw values missing from the map become row errors, never a default (WF-07).
func checkMap(name string, m map[string]string, needed bool, canonical []string) error {
	if !needed {
		if len(m) > 0 {
			return fmt.Errorf("%s is not used by this source_kind", name)
		}
		return nil
	}
	if len(m) == 0 {
		return fmt.Errorf("%s is required for this source_kind", name)
	}
	for raw, c := range m {
		if !slices.Contains(canonical, c) {
			return fmt.Errorf("%s: %q maps to unknown value %q", name, raw, c)
		}
	}
	return nil
}

// Location is the time zone for datetimes without an offset.
func (d *Definition) Location() *time.Location { return d.location }

// DatetimeLayout returns the Go layout of the declared datetime format ("" for unix seconds).
func (d *Definition) DatetimeLayout() string { return datetimeFormats[d.DatetimeFormat] }

// DateLayout returns the Go layout of the declared date format.
func (d *Definition) DateLayout() string { return dateFormats[d.DateFormat] }

// Negated reports whether the profile flips the sign of an amount field.
func (d *Definition) Negated(field string) bool { return slices.Contains(d.Negate, field) }

// Headers lists every header the profile reads, for the header check against the file.
func (d *Definition) Headers() []string {
	var hs []string
	for _, h := range d.Columns {
		hs = append(hs, h)
	}
	if d.DebitCredit != nil {
		hs = append(hs, d.DebitCredit.Debit, d.DebitCredit.Credit)
	}
	if d.Currency.Column != "" {
		hs = append(hs, d.Currency.Column)
	}
	slices.Sort(hs)
	return slices.Compact(hs)
}
