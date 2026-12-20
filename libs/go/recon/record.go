// Package recon is the reconciliation engine (Part 05 §5.6): a pure, deterministic function from
// (base open items, input records, rule-set version, directives, as_of) to a run result. The recon
// service and the cos CLI run this same package, so a run online and offline over the same inputs
// produces the same result hash (WF-17).
//
// Determinism contract (D5): nothing here reads the wall clock (as_of is an input), uses randomness
// or floating point, or lets map iteration order reach an output. Every output list is sorted by a
// total order and every identifier is derived from the run fingerprint and content.
package recon

import (
	"strings"
	"time"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
)

// EngineVersion is the engine's semantics version, part of every run fingerprint. Any change to
// matching behaviour, hashing or output encoding must bump it.
const EngineVersion = "1"

// Record kinds (Part 08 reconciliation_items.record_kind).
const (
	KindOrder               = "order"
	KindProviderTransaction = "provider_transaction"
	KindPayout              = "payout"
	KindBankLine            = "bank_statement_line"
)

// Record is the engine's view of one canonical record revision.
type Record struct {
	ID         string    `json:"id"` // the stored record id of this revision
	Revision   int       `json:"revision"`
	Kind       string    `json:"kind"`
	AccountID  string    `json:"account_id"`
	ExternalID string    `json:"external_id"`
	Synthetic  bool      `json:"synthetic,omitempty"`
	Currency   string    `json:"currency"`
	Amount     int64     `json:"amount_minor"` // signed, relative to the account (M1.3)
	Fee        int64     `json:"fee_minor,omitempty"`
	Net        int64     `json:"net_minor,omitempty"`
	TxnKind    string    `json:"txn_kind,omitempty"` // provider transactions only
	At         time.Time `json:"at"`                 // instant; dates are midnight UTC
	// Fields holds the matchable text fields by name (see Fields in rules.go); empty ones are absent.
	Fields map[string]string `json:"fields,omitempty"`
	// PayoutStatus and PayoutDate apply to payouts: the date a deposit is expected from.
	PayoutStatus string    `json:"payout_status,omitempty"`
	PayoutDate   time.Time `json:"payout_date,omitzero"`
}

// naturalKey identifies a record across revisions (M8.1).
func (r *Record) naturalKey() string { return r.Kind + "\x00" + r.AccountID + "\x00" + r.ExternalID }

// field returns a normalised text field for blocking and equality: trimmed, lower-cased, inner
// whitespace collapsed. External ids are fields too.
func (r *Record) field(name string) string {
	v := r.Fields[name]
	if name == "external_id" {
		v = r.ExternalID
	}
	return normalise(v)
}

func normalise(s string) string { return strings.Join(strings.Fields(strings.ToLower(s)), " ") }

// FromSnapshot converts one snapshot line into an engine record.
func FromSnapshot(l snapshot.Line) Record {
	src := l.Record
	r := Record{ID: l.RecordID, Revision: l.Revision, Kind: string(src.Kind), AccountID: l.AccountID,
		ExternalID: src.ExternalID, Synthetic: src.Identity == "synthetic", Currency: src.Currency,
		Fields: map[string]string{}}
	set := func(name string, v *string) {
		if v != nil && *v != "" {
			r.Fields[name] = *v
		}
	}
	switch {
	case src.Order != nil:
		o := src.Order
		r.Amount, r.At = o.Amount, o.OrderedAt.UTC()
		set("merchant_status", &o.MerchantStatus)
		set("payment_reference", o.PaymentReference)
	case src.Transaction != nil:
		t := src.Transaction
		r.Amount, r.Fee, r.Net, r.TxnKind, r.At = t.Amount, t.Fee, t.Net, t.Kind, t.OccurredAt.UTC()
		set("payout_external_id", t.PayoutExternalID)
		set("order_reference", t.OrderReference)
		set("payment_reference", t.PaymentReference)
		set("description", t.Description)
	case src.Payout != nil:
		p := src.Payout
		r.Amount, r.At, r.PayoutStatus = p.Amount, p.InitiatedAt.UTC(), p.Status
		r.PayoutDate = dateOf(r.At)
		if p.ArrivalDate != nil {
			r.PayoutDate = p.ArrivalDate.Time
		}
		set("destination_account_ref", p.DestinationAccountRef)
	case src.BankLine != nil:
		b := src.BankLine
		r.Amount, r.At = b.Amount, b.BookedDate.Time
		set("description", &b.Description)
		set("counterparty_name", b.CounterpartyName)
		set("bank_reference", b.BankReference)
	}
	if len(r.Fields) == 0 {
		r.Fields = nil
	}
	return r
}

// FromParsed converts a freshly parsed record (the CLI, which has no stored ids) using the given
// id; revision 1.
func FromParsed(id, accountID string, rec *parse.Record) Record {
	return FromSnapshot(snapshot.Line{V: snapshot.Version, AccountID: accountID, RecordID: id, Revision: 1, Record: rec})
}

func dateOf(t time.Time) time.Time {
	y, m, d := t.UTC().Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}
