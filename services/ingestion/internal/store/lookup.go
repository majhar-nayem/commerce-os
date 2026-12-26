package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// StoredRecord is one revision of a canonical record, as the API shows it. Exactly one body is set.
type StoredRecord struct {
	ID         string    `json:"id"`
	Kind       string    `json:"kind"`
	MerchantID string    `json:"merchant_id"`
	AccountID  string    `json:"account_id"`
	ExternalID string    `json:"external_id"`
	Identity   string    `json:"identity"` // provider | synthetic
	Revision   int       `json:"revision"`
	Currency   string    `json:"currency"`
	ImportID   string    `json:"import_id"`
	IngestedAt time.Time `json:"ingested_at"`

	Order       *StoredOrder       `json:"order,omitempty"`
	Transaction *StoredTransaction `json:"provider_transaction,omitempty"`
	Payout      *StoredPayout      `json:"payout,omitempty"`
	BankLine    *StoredBankLine    `json:"bank_statement_line,omitempty"`
}

// Amounts are int64 minor units written as strings (M2.3). Dates have no time zone (M7.2).

// StoredOrder is an order. The keyed hash of the customer reference is left out.
type StoredOrder struct {
	OrderedAt        time.Time      `json:"ordered_at"`
	Amount           int64          `json:"amount_minor,string"`
	MerchantStatus   string         `json:"merchant_status"`
	PaymentReference *string        `json:"payment_reference,omitempty"`
	Tenders          []StoredTender `json:"tenders,omitempty"`
}

// StoredTender is one way a first-party order was paid. Its ID is the record reconciliation matches.
type StoredTender struct {
	ID                string  `json:"id"`
	Index             int     `json:"tender_index"`
	Kind              string  `json:"kind"`
	ProviderAccountID *string `json:"provider_account_id,omitempty"`
	PaymentIntentID   *string `json:"payment_intent_id,omitempty"`
	Amount            int64   `json:"amount_minor,string"`
	Captured          int64   `json:"captured_minor,string"`
	Refunded          int64   `json:"refunded_minor,string"`
}

// StoredTransaction is one movement on a provider balance.
type StoredTransaction struct {
	OccurredAt       time.Time `json:"occurred_at"`
	Kind             string    `json:"kind"`
	Amount           int64     `json:"amount_minor,string"`
	Fee              int64     `json:"fee_minor,string"`
	Net              int64     `json:"net_minor,string"`
	SourceAmount     *int64    `json:"source_amount_minor,omitempty,string"`
	SourceCurrency   *string   `json:"source_currency,omitempty"`
	FxRate           *string   `json:"fx_rate,omitempty"` // units of the quote currency for one of the base
	FxRateBase       *string   `json:"fx_rate_base,omitempty"`
	FxRateQuote      *string   `json:"fx_rate_quote,omitempty"`
	SettlementDate   *string   `json:"settlement_date,omitempty"`
	PayoutExternalID *string   `json:"payout_external_id,omitempty"`
	OrderReference   *string   `json:"order_reference,omitempty"`
	PaymentReference *string   `json:"payment_reference,omitempty"`
	Description      *string   `json:"description,omitempty"`
}

// StoredPayout is money leaving the provider balance. The destination account is left out.
type StoredPayout struct {
	InitiatedAt         time.Time `json:"initiated_at"`
	Amount              int64     `json:"amount_minor,string"`
	Status              string    `json:"status"`
	ArrivalDate         *string   `json:"arrival_date,omitempty"`
	ReportedMemberCount *int32    `json:"reported_member_count,omitempty"`
}

// StoredBankLine is one line of a bank statement.
type StoredBankLine struct {
	BookedDate       string  `json:"booked_date"`
	Amount           int64   `json:"amount_minor,string"`
	ValueDate        *string `json:"value_date,omitempty"`
	Description      string  `json:"description"`
	CounterpartyName *string `json:"counterparty_name,omitempty"`
	BankReference    *string `json:"bank_reference,omitempty"`
}

// Revision is one version of a record.
type Revision struct {
	Revision   int       `json:"revision"`
	RecordID   string    `json:"record_id"`
	ImportID   string    `json:"import_id"`
	IngestedAt time.Time `json:"ingested_at"`
}

// record kinds and where each is kept.
const (
	kindOrder  = "order"
	kindTxn    = "provider_transaction"
	kindPayout = "payout"
	kindBank   = "bank_statement_line"
)

// recordTables says which column names the account, which instant the table is partitioned by, and how a query
// asks for one partition ($2). Payouts are not partitioned.
var recordTables = map[string]struct{ table, account, at, inPartition string }{
	kindOrder:  {"orders", "order_source_id", "ordered_at", " AND ordered_at = $2"},
	kindTxn:    {"provider_transactions", "provider_account_id", "occurred_at", " AND occurred_at = $2"},
	kindPayout: {"payouts", "provider_account_id", "initiated_at", " AND $2::timestamptz IS NOT NULL"},
	kindBank: {"bank_statement_lines", "bank_account_id", "booked_date::timestamp AT TIME ZONE 'UTC'",
		" AND booked_date = ($2::timestamptz AT TIME ZONE 'UTC')::date"},
}

// RecordRef is where one revision of a record is: its kind, ID and partition.
type RecordRef struct {
	Kind, ID string
	At       time.Time
}

// FindCurrent finds a revision that is still the current one: the registry names its kind and partition.
func (tx Tx) FindCurrent(ctx context.Context, id string) (RecordRef, error) {
	ref := RecordRef{ID: id}
	err := tx.QueryRow(ctx, `SELECT record_kind, current_partition_key FROM record_keys WHERE current_record_id = $1::uuid`, id).
		Scan(&ref.Kind, &ref.At)
	return ref, notFound(err)
}

// FindReplaced finds a revision that a later one replaced. Nothing says which partition it is in, so this looks
// into the primary key of every one.
func (tx Tx) FindReplaced(ctx context.Context, id string) (RecordRef, error) {
	ref := RecordRef{ID: id}
	err := tx.QueryRow(ctx, `
		SELECT 'order', ordered_at FROM orders WHERE id = $1::uuid
		UNION ALL SELECT 'provider_transaction', occurred_at FROM provider_transactions WHERE id = $1::uuid
		UNION ALL SELECT 'payout', initiated_at FROM payouts WHERE id = $1::uuid
		UNION ALL SELECT 'bank_statement_line', booked_date::timestamp AT TIME ZONE 'UTC' FROM bank_statement_lines WHERE id = $1::uuid
		LIMIT 1`, id).Scan(&ref.Kind, &ref.At)
	return ref, notFound(err)
}

// OrderOfTender finds the newest order revision that has this tender. A tender keeps its ID through the
// order's revisions.
func (tx Tx) OrderOfTender(ctx context.Context, tenderID string) (RecordRef, error) {
	ref := RecordRef{Kind: kindOrder}
	err := tx.QueryRow(ctx, `
		SELECT o.id::text, o.ordered_at FROM order_tenders t
		  JOIN orders o ON o.tenant_id = t.tenant_id AND o.id = t.order_id AND o.ordered_at = t.ordered_at
		 WHERE t.id = $1::uuid ORDER BY o.revision DESC LIMIT 1`, tenderID).Scan(&ref.ID, &ref.At)
	return ref, notFound(err)
}

// FindRevision finds another revision of the same record. A revision can move a record to another month, so
// this and ListRevisions look into the natural key of every partition.
func (tx Tx) FindRevision(ctx context.Context, r StoredRecord, revision int) (RecordRef, error) {
	t := recordTables[r.Kind]
	ref := RecordRef{Kind: r.Kind}
	err := tx.QueryRow(ctx, `SELECT id::text, `+t.at+` FROM `+t.table+`
		 WHERE `+t.account+` = $1::uuid AND external_id = $2 AND revision = $3`, r.AccountID, r.ExternalID, revision).Scan(&ref.ID, &ref.At)
	return ref, notFound(err)
}

// ListRevisions returns the newest revisions of the same record, newest first.
func (tx Tx) ListRevisions(ctx context.Context, r StoredRecord, limit int) ([]Revision, error) {
	t := recordTables[r.Kind]
	rows, err := tx.Query(ctx, `
		SELECT revision, id::text, import_id::text, ingested_at FROM `+t.table+`
		 WHERE `+t.account+` = $1::uuid AND external_id = $2 ORDER BY revision DESC LIMIT $3`,
		r.AccountID, r.ExternalID, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Revision])
}

// ReadRecord reads the revision that ref names.
func (tx Tx) ReadRecord(ctx context.Context, ref RecordRef) (StoredRecord, error) {
	r := StoredRecord{Kind: ref.Kind, Identity: "provider"}
	head := []any{&r.ID, &r.MerchantID, &r.AccountID, &r.ExternalID, &r.Revision, &r.Currency, &r.ImportID, &r.IngestedAt}
	t, ok := recordTables[ref.Kind]
	if !ok {
		return r, errorString("store: unknown record kind " + ref.Kind)
	}
	read := func(columns string, body ...any) error {
		return tx.QueryRow(ctx, `SELECT id::text, merchant_id::text, `+t.account+`::text, external_id, revision, currency,
			import_id::text, ingested_at, `+columns+` FROM `+t.table+` WHERE id = $1::uuid`+t.inPartition, ref.ID, ref.At).
			Scan(append(head, body...)...)
	}
	var err error
	switch ref.Kind {
	case kindOrder:
		o := &StoredOrder{}
		r.Order = o
		if err = read(`ordered_at, amount_minor, merchant_status, payment_reference`,
			&o.OrderedAt, &o.Amount, &o.MerchantStatus, &o.PaymentReference); err == nil {
			o.Tenders, err = tx.tendersOf(ctx, ref.ID)
		}
	case kindTxn:
		x := &StoredTransaction{}
		r.Transaction = x
		err = read(`occurred_at, kind, amount_minor, fee_minor, net_minor, source_amount_minor, source_currency, fx_rate::text, fx_rate_base, fx_rate_quote,
			settlement_date::text, payout_external_id, order_reference, payment_reference, description`,
			&x.OccurredAt, &x.Kind, &x.Amount, &x.Fee, &x.Net, &x.SourceAmount, &x.SourceCurrency, &x.FxRate, &x.FxRateBase,
			&x.FxRateQuote, &x.SettlementDate, &x.PayoutExternalID, &x.OrderReference, &x.PaymentReference, &x.Description)
	case kindPayout:
		p := &StoredPayout{}
		r.Payout = p
		err = read(`initiated_at, amount_minor, status, arrival_date::text, reported_member_count`,
			&p.InitiatedAt, &p.Amount, &p.Status, &p.ArrivalDate, &p.ReportedMemberCount)
	case kindBank:
		b := &StoredBankLine{}
		r.BankLine = b
		err = read(`identity, booked_date::text, amount_minor, value_date::text, description, counterparty_name, bank_reference`,
			&r.Identity, &b.BookedDate, &b.Amount, &b.ValueDate, &b.Description, &b.CounterpartyName, &b.BankReference)
	}
	return r, notFound(err)
}

func (tx Tx) tendersOf(ctx context.Context, orderID string) ([]StoredTender, error) {
	rows, err := tx.Query(ctx, `
		SELECT id::text, tender_index, tender_kind, provider_account_id::text, payment_intent_ref, amount_minor,
		       captured_minor, refunded_minor
		  FROM order_tenders WHERE order_id = $1::uuid ORDER BY tender_index`, orderID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[StoredTender])
}
