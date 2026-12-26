// Package parse turns a CSV stream into canonical records with a profile (Part 05 §5.5, WF-06..08).
// It never drops a row: every data row becomes a Record or a RowError (INV-I-3, M3.5).
package parse

import (
	"crypto/sha256"
	"encoding/json"
	"time"
)

// RecordKind is the canonical record kind; it matches record_keys.record_kind.
type RecordKind string

const (
	KindOrder               RecordKind = "order"
	KindProviderTransaction RecordKind = "provider_transaction"
	KindPayout              RecordKind = "payout"
	KindBankStatementLine   RecordKind = "bank_statement_line"
)

// Date is a calendar date with no time zone of its own (M7.2: the zone is the account's).
type Date struct{ time.Time }

// MarshalJSON writes YYYY-MM-DD, so content hashes do not depend on a time zone.
func (d Date) MarshalJSON() ([]byte, error) { return json.Marshal(d.Format(time.DateOnly)) }

// UnmarshalJSON reads YYYY-MM-DD as midnight UTC, the form the parser produces.
func (d *Date) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return err
	}
	t, err := time.Parse(time.DateOnly, s)
	if err != nil {
		return err
	}
	d.Time = t
	return nil
}

// Order is a merchant order as the merchant reported it.
type Order struct {
	OrderedAt        time.Time `json:"ordered_at"`
	Amount           int64     `json:"amount_minor"`
	MerchantStatus   string    `json:"merchant_status"`
	PaymentReference *string   `json:"payment_reference,omitempty"`
	CustomerRefHash  []byte    `json:"customer_ref_hash,omitempty"`
	// Tenders say how a first-party order was paid; an imported order has none (Part 05 §5.14.12).
	Tenders []Tender `json:"tenders,omitempty"`
}

// Tender kinds (order_tenders.tender_kind).
const (
	TenderProvider    = "provider"
	TenderGiftCard    = "gift_card"
	TenderStoreCredit = "store_credit"
)

// Tender is one way an order was paid, with what was captured and refunded on it so far. A provider
// tender names its account and payment intent, any other its stored-value account.
type Tender struct {
	Index             int    `json:"tender_index"`
	Kind              string `json:"kind"`
	ProviderAccountID string `json:"provider_account_id,omitempty"`
	PaymentIntentID   string `json:"payment_intent_id,omitempty"` // cos_payment_intent_id at the provider
	StoredValueID     string `json:"stored_value_id,omitempty"`
	Amount            int64  `json:"amount_minor"`
	Captured          int64  `json:"captured_minor"`
	Refunded          int64  `json:"refunded_minor"`
}

// ProviderTransaction is one movement on a provider balance, signed by kind (M1.5).
type ProviderTransaction struct {
	OccurredAt       time.Time `json:"occurred_at"`
	Kind             string    `json:"kind"`
	Amount           int64     `json:"amount_minor"`
	Fee              int64     `json:"fee_minor"`
	Net              int64     `json:"net_minor"`
	SourceAmount     *int64    `json:"source_amount_minor,omitempty"`
	SourceCurrency   *string   `json:"source_currency,omitempty"`
	FxRate           *string   `json:"fx_rate,omitempty"`
	SettlementDate   *Date     `json:"settlement_date,omitempty"`
	PayoutExternalID *string   `json:"payout_external_id,omitempty"`
	OrderReference   *string   `json:"order_reference,omitempty"`
	PaymentReference *string   `json:"payment_reference,omitempty"`
	Description      *string   `json:"description,omitempty"`
}

// Payout is money leaving the provider balance: never positive on the provider account (M1.4).
type Payout struct {
	InitiatedAt           time.Time `json:"initiated_at"`
	Amount                int64     `json:"amount_minor"`
	Status                string    `json:"status"`
	ArrivalDate           *Date     `json:"arrival_date,omitempty"`
	DestinationAccountRef *string   `json:"destination_account_ref,omitempty"`
	ReportedMemberCount   *int32    `json:"reported_member_count,omitempty"`
}

// BankLine is one line of a bank statement.
type BankLine struct {
	BookedDate       Date    `json:"booked_date"`
	Amount           int64   `json:"amount_minor"`
	ValueDate        *Date   `json:"value_date,omitempty"`
	Description      string  `json:"description"`
	CounterpartyName *string `json:"counterparty_name,omitempty"`
	BankReference    *string `json:"bank_reference,omitempty"`
}

// Record is a canonical record with its natural key (M8.1) and content hash (M8.2).
type Record struct {
	Row        int        `json:"-"`
	Kind       RecordKind `json:"kind"`
	ExternalID string     `json:"external_id"`
	Identity   string     `json:"identity"` // "provider" or "synthetic" (M8.3)
	Currency   string     `json:"currency"`

	Order       *Order               `json:"order,omitempty"`
	Transaction *ProviderTransaction `json:"provider_transaction,omitempty"`
	Payout      *Payout              `json:"payout,omitempty"`
	BankLine    *BankLine            `json:"bank_line,omitempty"`

	ContentHash [32]byte `json:"-"`
}

// PartitionTime is the instant that places the record in its partition (record_keys.current_partition_key).
func (r *Record) PartitionTime() time.Time {
	switch {
	case r.Order != nil:
		return r.Order.OrderedAt
	case r.Transaction != nil:
		return r.Transaction.OccurredAt
	case r.Payout != nil:
		return r.Payout.InitiatedAt
	default:
		return r.BankLine.BookedDate.Time
	}
}

// Rehash recomputes the content hash of a record read back from its JSON form (a snapshot).
func (r *Record) Rehash() error { return r.hash() }

// hash computes the content hash: SHA-256 of the record's canonical JSON. Struct field order is
// fixed and instants are UTC, so equal content always hashes equally (M8.2).
func (r *Record) hash() error {
	b, err := json.Marshal(struct {
		V int `json:"v"`
		*Record
	}{1, r})
	if err != nil { // e.g. a year JSON cannot encode; parse rejects those first
		return err
	}
	r.ContentHash = sha256.Sum256(b)
	return nil
}

// RowError is a row that did not become a record. The raw row is kept only in the stored raw file;
// the error carries its hash (Part 08: import_errors).
type RowError struct {
	Row        int
	ReasonCode string
	Column     string
	RawRowHash [32]byte
	Detail     map[string]string
}
