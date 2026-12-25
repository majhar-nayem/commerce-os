package store

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
)

// Outcome is what the natural-key registry decided for a record (INV-I-2, M8.2).
type Outcome string

const (
	Created   Outcome = "created"
	Unchanged Outcome = "unchanged"
	Revised   Outcome = "revised"
)

// Upserted is the registry's answer for one record.
type Upserted struct {
	Outcome          Outcome
	RecordID         string
	Revision         int
	PreviousRecordID string   // set when Revised
	TenderIDs        []string // the identities of a first-party order's tenders, in their order
}

// ErrRevisionGoesBack is a revision number at or below the one already recorded.
var ErrRevisionGoesBack = errorString("store: the record already has this revision or a later one")

// ErrTendersDropped is a revision without tenders of an order that had some.
var ErrTendersDropped = errorString("store: the order had tenders before")

// UpsertRecord routes a record through record_keys. The key row is the lock: a new key inserts
// revision 1; an existing key with the same content hash is unchanged (a re-import is a no-op);
// a different hash appends revision n+1 and moves the key to it. Earlier revisions are never
// changed (canonical records are append-only).
func (tx Tx) UpsertRecord(ctx context.Context, importID, merchantID, accountID string, r *parse.Record) (Upserted, error) {
	return tx.upsert(ctx, importID, merchantID, accountID, r, 0)
}

// UpsertRevision is UpsertRecord for a source that numbers its own revisions (the commerceos connector,
// Part 05 §5.14.12): new content is stored under the given number, which must be above the current one.
func (tx Tx) UpsertRevision(ctx context.Context, importID, merchantID, accountID string, r *parse.Record, revision int) (Upserted, error) {
	return tx.upsert(ctx, importID, merchantID, accountID, r, revision)
}

// upsert takes revision 0 to mean "one after the current".
func (tx Tx) upsert(ctx context.Context, importID, merchantID, accountID string, r *parse.Record, number int) (Upserted, error) {
	newID, err := uuid.NewV7()
	if err != nil {
		return Upserted{}, err
	}
	part := r.PartitionTime().UTC()
	tag, err := tx.Exec(ctx, `
		INSERT INTO record_keys (tenant_id, account_id, record_kind, external_id, identity, current_revision,
		                         current_record_id, current_content_hash, current_partition_key,
		                         first_import_id, last_import_id)
		VALUES (app_current_tenant(), $1, $2, $3, $4, $9, $5, $6, $7, $8, $8)
		ON CONFLICT DO NOTHING`,
		accountID, string(r.Kind), r.ExternalID, r.Identity, newID, r.ContentHash[:], part, importID, max(number, 1))
	if err != nil {
		return Upserted{}, fmt.Errorf("store: register %s %q: %w", r.Kind, r.ExternalID, err)
	}
	if tag.RowsAffected() == 1 {
		tenders, err := tx.insertRecord(ctx, newID.String(), max(number, 1), importID, merchantID, accountID, r)
		if err != nil {
			return Upserted{}, err
		}
		return Upserted{Outcome: Created, RecordID: newID.String(), Revision: max(number, 1), TenderIDs: tenders}, nil
	}

	var revision int
	var currentID string
	var currentHash []byte
	if err := tx.QueryRow(ctx, `
		SELECT current_revision, current_record_id::text, current_content_hash FROM record_keys
		 WHERE tenant_id = app_current_tenant() AND account_id = $1 AND record_kind = $2 AND external_id = $3
		   FOR UPDATE`, accountID, string(r.Kind), r.ExternalID).Scan(&revision, &currentID, &currentHash); err != nil {
		return Upserted{}, fmt.Errorf("store: lock key %s %q: %w", r.Kind, r.ExternalID, err)
	}
	if bytes.Equal(currentHash, r.ContentHash[:]) {
		if _, err := tx.Exec(ctx, `
			UPDATE record_keys SET last_import_id = $4, updated_at = now()
			 WHERE tenant_id = app_current_tenant() AND account_id = $1 AND record_kind = $2 AND external_id = $3`,
			accountID, string(r.Kind), r.ExternalID, importID); err != nil {
			return Upserted{}, err
		}
		tenders, err := tx.tenderIDs(ctx, currentID, r)
		return Upserted{Outcome: Unchanged, RecordID: currentID, Revision: revision, TenderIDs: tenders}, err
	}
	next := revision + 1
	if number > 0 {
		if number <= revision {
			return Upserted{}, fmt.Errorf("%w: %s %q has %d, got %d", ErrRevisionGoesBack, r.Kind, r.ExternalID, revision, number)
		}
		next = number
		if r.Order != nil && len(r.Order.Tenders) == 0 { // the database compares tenders only where there are some
			var had bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM order_tenders WHERE order_id = $1)`, currentID).Scan(&had); err != nil {
				return Upserted{}, err
			}
			if had {
				return Upserted{}, ErrTendersDropped
			}
		}
	}
	tenders, err := tx.insertRecord(ctx, newID.String(), next, importID, merchantID, accountID, r)
	if err != nil {
		return Upserted{}, err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE record_keys SET current_revision = $4, current_record_id = $5, current_content_hash = $6,
		       current_partition_key = $7, last_import_id = $8, updated_at = now()
		 WHERE tenant_id = app_current_tenant() AND account_id = $1 AND record_kind = $2 AND external_id = $3`,
		accountID, string(r.Kind), r.ExternalID, next, newID, r.ContentHash[:], part, importID); err != nil {
		return Upserted{}, err
	}
	return Upserted{Outcome: Revised, RecordID: newID.String(), Revision: next, PreviousRecordID: currentID,
		TenderIDs: tenders}, nil
}

func dateOrNil(d *parse.Date) any {
	if d == nil {
		return nil
	}
	return d.Format(time.DateOnly)
}

func (tx Tx) insertRecord(ctx context.Context, id string, revision int, importID, merchantID, accountID string, r *parse.Record) ([]string, error) {
	var err error
	var tenders []string
	switch {
	case r.Order != nil:
		o := r.Order
		_, err = tx.Exec(ctx, `
			INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision,
			                    amount_minor, currency, merchant_status, payment_reference, customer_ref_hash,
			                    content_hash, import_id)
			VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
			id, o.OrderedAt, merchantID, accountID, r.ExternalID, revision, o.Amount, r.Currency, o.MerchantStatus,
			o.PaymentReference, o.CustomerRefHash, r.ContentHash[:], importID)
		if err == nil && len(o.Tenders) > 0 {
			tenders, err = tx.insertTenders(ctx, id, r)
		}
	case r.Transaction != nil:
		t := r.Transaction
		var fxBase, fxQuote *string
		if t.FxRate != nil {
			fxBase, fxQuote = t.SourceCurrency, &r.Currency // rate = record currency per source unit
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO provider_transactions (tenant_id, id, occurred_at, merchant_id, provider_account_id,
			       external_id, revision, kind, amount_minor, fee_minor, net_minor, currency, source_amount_minor,
			       source_currency, fx_rate, fx_rate_base, fx_rate_quote, settlement_date, payout_external_id,
			       order_reference, payment_reference, description, content_hash, import_id)
			VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::numeric,
			        $15, $16, $17::date, $18, $19, $20, $21, $22, $23)`,
			id, t.OccurredAt, merchantID, accountID, r.ExternalID, revision, t.Kind, t.Amount, t.Fee, t.Net,
			r.Currency, t.SourceAmount, t.SourceCurrency, t.FxRate, fxBase, fxQuote, dateOrNil(t.SettlementDate),
			t.PayoutExternalID, t.OrderReference, t.PaymentReference, t.Description, r.ContentHash[:], importID)
	case r.Payout != nil:
		p := r.Payout
		_, err = tx.Exec(ctx, `
			INSERT INTO payouts (tenant_id, id, merchant_id, provider_account_id, external_id, revision,
			                     amount_minor, currency, status, initiated_at, arrival_date,
			                     destination_account_ref, reported_member_count, content_hash, import_id)
			VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11, $12, $13, $14)`,
			id, merchantID, accountID, r.ExternalID, revision, p.Amount, r.Currency, p.Status, p.InitiatedAt,
			dateOrNil(p.ArrivalDate), p.DestinationAccountRef, p.ReportedMemberCount, r.ContentHash[:], importID)
	case r.BankLine != nil:
		b := r.BankLine
		_, err = tx.Exec(ctx, `
			INSERT INTO bank_statement_lines (tenant_id, id, booked_date, merchant_id, bank_account_id,
			       external_id, identity, revision, amount_minor, currency, value_date, description,
			       counterparty_name, bank_reference, content_hash, import_id)
			VALUES (app_current_tenant(), $1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10::date, $11, $12, $13, $14, $15)`,
			id, b.BookedDate.Format(time.DateOnly), merchantID, accountID, r.ExternalID, r.Identity, revision,
			b.Amount, r.Currency, dateOrNil(b.ValueDate), b.Description, b.CounterpartyName, b.BankReference,
			r.ContentHash[:], importID)
	default:
		return nil, fmt.Errorf("store: record %q has no body", r.ExternalID)
	}
	if err != nil {
		return nil, fmt.Errorf("store: insert %s %q revision %d: %w", r.Kind, r.ExternalID, revision, err)
	}
	return tenders, nil
}

// insertTenders writes an order revision's tenders in one statement, so that the balance check (deferred,
// or immediate where the connector asks for it) sees them together, and returns the identities the
// database derived.
func (tx Tx) insertTenders(ctx context.Context, orderID string, r *parse.Record) ([]string, error) {
	b, err := json.Marshal(r.Order.Tenders)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
		                           payment_intent_ref, stored_value_ref, amount_minor, captured_minor, refunded_minor, currency)
		SELECT app_current_tenant(), $1, $2, t.tender_index, t.kind, t.provider_account_id, t.payment_intent_id,
		       t.stored_value_id, t.amount_minor, t.captured_minor, t.refunded_minor, $4
		  FROM jsonb_to_recordset($3::jsonb) AS t(tender_index smallint, kind text, provider_account_id uuid,
		       payment_intent_id text, stored_value_id uuid, amount_minor bigint, captured_minor bigint, refunded_minor bigint)`,
		orderID, r.Order.OrderedAt, string(b), r.Currency); err != nil {
		return nil, err
	}
	return tx.tenderIDs(ctx, orderID, r)
}

// tenderIDs reads the identities of a stored order's tenders, in the order the record lists them (by index).
func (tx Tx) tenderIDs(ctx context.Context, orderID string, r *parse.Record) ([]string, error) {
	if r.Order == nil || len(r.Order.Tenders) == 0 {
		return nil, nil
	}
	rows, err := tx.Query(ctx, `
		SELECT id::text FROM order_tenders WHERE order_id = $1 AND ordered_at = $2 ORDER BY tender_index`,
		orderID, r.Order.OrderedAt)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
