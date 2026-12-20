package store

import (
	"bytes"
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/parse"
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
	PreviousRecordID string // set when Revised
}

// UpsertRecord routes a record through record_keys. The key row is the lock: a new key inserts
// revision 1; an existing key with the same content hash is unchanged (a re-import is a no-op);
// a different hash appends revision n+1 and moves the key to it. Earlier revisions are never
// changed (canonical records are append-only).
func (tx Tx) UpsertRecord(ctx context.Context, importID, merchantID, accountID string, r *parse.Record) (Upserted, error) {
	newID, err := uuid.NewV7()
	if err != nil {
		return Upserted{}, err
	}
	part := r.PartitionTime().UTC()
	tag, err := tx.Exec(ctx, `
		INSERT INTO record_keys (tenant_id, account_id, record_kind, external_id, identity, current_revision,
		                         current_record_id, current_content_hash, current_partition_key,
		                         first_import_id, last_import_id)
		VALUES (app_current_tenant(), $1, $2, $3, $4, 1, $5, $6, $7, $8, $8)
		ON CONFLICT DO NOTHING`,
		accountID, string(r.Kind), r.ExternalID, r.Identity, newID, r.ContentHash[:], part, importID)
	if err != nil {
		return Upserted{}, fmt.Errorf("store: register %s %q: %w", r.Kind, r.ExternalID, err)
	}
	if tag.RowsAffected() == 1 {
		if err := tx.insertRecord(ctx, newID.String(), 1, importID, merchantID, accountID, r); err != nil {
			return Upserted{}, err
		}
		return Upserted{Outcome: Created, RecordID: newID.String(), Revision: 1}, nil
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
		return Upserted{Outcome: Unchanged, RecordID: currentID, Revision: revision}, nil
	}
	next := revision + 1
	if err := tx.insertRecord(ctx, newID.String(), next, importID, merchantID, accountID, r); err != nil {
		return Upserted{}, err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE record_keys SET current_revision = $4, current_record_id = $5, current_content_hash = $6,
		       current_partition_key = $7, last_import_id = $8, updated_at = now()
		 WHERE tenant_id = app_current_tenant() AND account_id = $1 AND record_kind = $2 AND external_id = $3`,
		accountID, string(r.Kind), r.ExternalID, next, newID, r.ContentHash[:], part, importID); err != nil {
		return Upserted{}, err
	}
	return Upserted{Outcome: Revised, RecordID: newID.String(), Revision: next, PreviousRecordID: currentID}, nil
}

func dateOrNil(d *parse.Date) any {
	if d == nil {
		return nil
	}
	return d.Format(time.DateOnly)
}

func (tx Tx) insertRecord(ctx context.Context, id string, revision int, importID, merchantID, accountID string, r *parse.Record) error {
	var err error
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
		return fmt.Errorf("store: record %q has no body", r.ExternalID)
	}
	if err != nil {
		return fmt.Errorf("store: insert %s %q revision %d: %w", r.Kind, r.ExternalID, revision, err)
	}
	return nil
}
