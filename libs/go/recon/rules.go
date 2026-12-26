package recon

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
)

// RuleSet is a rule-set version's definition: a declarative JSON document validated here, never
// user code (Part 05 §5.6.2).
//
//	{"format": 1,
//	 "rules": [{"key": "capture_to_order", "priority": 10, "kind": "one_to_one",
//	            "left":  {"record": "provider_transaction", "txn_kinds": ["capture"]},
//	            "right": {"record": "order"},
//	            "block": {"left": "order_reference", "right": "external_id"},
//	            "equal": [{"left": "payment_reference", "right": "payment_reference"}],
//	            "amount": {"left": "amount", "right": "amount", "abs_minor": 0, "bps": 0},
//	            "date_window_days": 3, "confidence": "auto"}],
//	 "payouts": {"enabled": true, "bank_window_days": 5},
//	 "tenders": {"hold_days": 180}}
type RuleSet struct {
	Format  int        `json:"format"`
	Rules   []Rule     `json:"rules"`
	Payouts PayoutRule `json:"payouts"`
	// Tenders is optional; without it the built-in rule runs with its defaults.
	Tenders *TenderRule `json:"tenders,omitempty"`
}

// Rule is one matching rule.
type Rule struct {
	Key            string      `json:"key"`
	Priority       int         `json:"priority"`
	Kind           string      `json:"kind"`
	Left           Selector    `json:"left"`
	Right          Selector    `json:"right"`
	Block          FieldPair   `json:"block"`
	Equal          []FieldPair `json:"equal,omitempty"`
	Amount         AmountRule  `json:"amount"`
	DateWindowDays int         `json:"date_window_days"`
	Confidence     string      `json:"confidence"`
}

// Selector chooses the records on one side of a rule.
type Selector struct {
	Record   string   `json:"record"`
	TxnKinds []string `json:"txn_kinds,omitempty"`
}

// FieldPair names one field on each side.
type FieldPair struct {
	Left  string `json:"left"`
	Right string `json:"right"`
}

// AmountRule compares magnitudes (records of different accounts carry opposite signs, M1.4) of the
// named amounts, within max(abs_minor, |left| × bps / 10 000), rounded down.
type AmountRule struct {
	Left     string `json:"left"`
	Right    string `json:"right"`
	AbsMinor int64  `json:"abs_minor"`
	Bps      int    `json:"bps"`
}

// PayoutRule controls payout decomposition and deposit linking.
type PayoutRule struct {
	Enabled        bool `json:"enabled"`
	BankWindowDays int  `json:"bank_window_days"`
}

// Ceiling is the tenant's tolerance ceiling (INV-R-5).
type Ceiling struct {
	AbsMinor int64
	Bps      int
}

// Fields that rules may block on or compare.
var Fields = []string{"external_id", "order_reference", "payment_reference", "payout_external_id",
	"merchant_status", "description", "counterparty_name", "bank_reference", "destination_account_ref"}

var (
	recordKinds = []string{KindOrder, KindProviderTransaction, KindPayout, KindBankLine}
	txnKinds    = []string{"capture", "refund", "refund_failure", "fee", "dispute", "dispute_reversal",
		"reserve_hold", "reserve_release", "payout_return", "adjustment"}
	amountFields = []string{"amount", "net"}
	ruleKey      = regexp.MustCompile(`^[a-z0-9_]{2,64}$`)
)

// Limits on a definition.
const (
	MaxRules          = 50
	MaxDateWindow     = 90
	MaxBankWindow     = 30
	maxRuleSetBytes   = 64 << 10
	builtinRulePrefix = "builtin_"
)

// ErrInvalidRuleSet wraps every validation failure.
var ErrInvalidRuleSet = errors.New("invalid rule set")

// ParseRuleSet parses and validates a definition against the tenant ceiling, and returns it with
// its canonical form and version hash (SHA-256 of the canonical form).
func ParseRuleSet(raw []byte, ceiling Ceiling) (RuleSet, []byte, [32]byte, error) {
	var rs RuleSet
	fail := func(format string, a ...any) (RuleSet, []byte, [32]byte, error) {
		return RuleSet{}, nil, [32]byte{}, fmt.Errorf("%w: %s", ErrInvalidRuleSet, fmt.Sprintf(format, a...))
	}
	if len(raw) > maxRuleSetBytes {
		return fail("a definition is at most %d bytes", maxRuleSetBytes)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&rs); err != nil {
		return fail("%v", err)
	}
	if dec.Decode(&struct{}{}) != io.EOF {
		return fail("trailing data after the definition")
	}
	if err := rs.Validate(ceiling); err != nil {
		return RuleSet{}, nil, [32]byte{}, err
	}
	// Canonical form: rules in priority order, re-encoded with fixed field order.
	slices.SortFunc(rs.Rules, func(a, b Rule) int { return a.Priority - b.Priority })
	canon, err := json.Marshal(rs)
	if err != nil {
		return fail("%v", err)
	}
	return rs, canon, sha256.Sum256(canon), nil
}

// Validate checks a rule set. It runs again at the start of every run, so a ceiling lowered after
// activation fails the run instead of silently applying (INV-R-5).
func (rs *RuleSet) Validate(ceiling Ceiling) error {
	fail := func(format string, a ...any) error {
		return fmt.Errorf("%w: %s", ErrInvalidRuleSet, fmt.Sprintf(format, a...))
	}
	if rs.Format != 1 {
		return fail("format must be 1")
	}
	if len(rs.Rules) == 0 && !rs.Payouts.Enabled && rs.Tenders == nil {
		return fail("a rule set needs at least one rule, payout decomposition or the tenders section")
	}
	if len(rs.Rules) > MaxRules {
		return fail("at most %d rules", MaxRules)
	}
	if rs.Payouts.BankWindowDays < 0 || rs.Payouts.BankWindowDays > MaxBankWindow {
		return fail("payouts.bank_window_days must be 0..%d", MaxBankWindow)
	}
	if t := rs.Tenders; t != nil && (t.HoldDays < 1 || t.HoldDays > maxHoldDays) {
		return fail("tenders.hold_days must be 1..%d", maxHoldDays)
	}
	keys, prios := map[string]bool{}, map[int]bool{}
	for i, r := range rs.Rules {
		at := fmt.Sprintf("rules[%d]", i)
		switch {
		case !ruleKey.MatchString(r.Key) || len(r.Key) >= len(builtinRulePrefix) && r.Key[:len(builtinRulePrefix)] == builtinRulePrefix:
			return fail("%s.key must match %s and not start with %q", at, ruleKey, builtinRulePrefix)
		case keys[r.Key]:
			return fail("%s.key %q is repeated", at, r.Key)
		case r.Priority < 0 || prios[r.Priority]:
			return fail("%s.priority must be unique and non-negative", at)
		case r.Kind != "one_to_one":
			// [OPEN] one_to_many, many_to_one and aggregate rules are not in the engine.
			return fail("%s.kind %q is not supported by engine version %s (one_to_one only)", at, r.Kind, EngineVersion)
		case r.Confidence != "auto" && r.Confidence != "review":
			return fail("%s.confidence must be auto or review", at)
		case r.DateWindowDays < 0 || r.DateWindowDays > MaxDateWindow:
			return fail("%s.date_window_days must be 0..%d", at, MaxDateWindow)
		case r.Amount.AbsMinor < 0 || r.Amount.Bps < 0 || r.Amount.Bps > 10000:
			return fail("%s.amount tolerance is out of range", at)
		case r.Amount.AbsMinor > ceiling.AbsMinor || r.Amount.Bps > ceiling.Bps:
			return fail("%s.amount tolerance exceeds the tenant ceiling (%d minor, %d bps)", at, ceiling.AbsMinor, ceiling.Bps)
		}
		keys[r.Key], prios[r.Priority] = true, true
		for _, ss := range []struct {
			side string
			s    Selector
		}{{"left", r.Left}, {"right", r.Right}} {
			side, s := ss.side, ss.s
			if !slices.Contains(recordKinds, s.Record) {
				return fail("%s.%s.record %q is unknown", at, side, s.Record)
			}
			if len(s.TxnKinds) > 0 && s.Record != KindProviderTransaction {
				return fail("%s.%s.txn_kinds applies to provider transactions only", at, side)
			}
			for _, k := range s.TxnKinds {
				if !slices.Contains(txnKinds, k) {
					return fail("%s.%s.txn_kinds has unknown kind %q", at, side, k)
				}
			}
		}
		for _, p := range append([]FieldPair{r.Block}, r.Equal...) {
			if !slices.Contains(Fields, p.Left) || !slices.Contains(Fields, p.Right) {
				return fail("%s: unknown field in %+v (fields: %v)", at, p, Fields)
			}
		}
		if !slices.Contains(amountFields, r.Amount.Left) || !slices.Contains(amountFields, r.Amount.Right) {
			return fail("%s.amount fields must be amount or net", at)
		}
		if (r.Amount.Left == "net" && r.Left.Record != KindProviderTransaction) ||
			(r.Amount.Right == "net" && r.Right.Record != KindProviderTransaction) {
			return fail("%s.amount: net exists on provider transactions only", at)
		}
	}
	return nil
}

// selects reports whether a selector takes a record.
func (s Selector) selects(r *Record) bool {
	return r.Kind == s.Record && (len(s.TxnKinds) == 0 || slices.Contains(s.TxnKinds, r.TxnKind))
}

// targets reports whether any rule could match a record: such a record left unmatched is a finding,
// never absorbed silently into a payout settlement.
func (rs *RuleSet) targets(r *Record) bool {
	for _, rule := range rs.Rules {
		if rule.Left.selects(r) || rule.Right.selects(r) {
			return true
		}
	}
	return false
}

func amountOf(r *Record, field string) int64 {
	if field == "net" {
		return r.Net
	}
	return r.Amount
}
