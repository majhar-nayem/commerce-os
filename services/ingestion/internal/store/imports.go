package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
)

// Import is one ingestion unit (Part 05 §5.5, table imports).
type Import struct {
	ID               string
	TenantID         string
	MerchantID       string
	AccountID        string
	Source           string // file_upload | api_sync | webhook_batch | event_stream
	SourceKind       string
	Status           string
	FileSHA256       []byte
	FileName         string
	FileSize         int64
	RawObjectURI     string
	ProfileID        string
	ProfileVersion   int
	RowsTotal        int
	RecordsCreated   int
	RecordsUnchanged int
	RecordsRevised   int
	ErrorCount       int
	SnapshotHash     []byte
	SnapshotURI      string
	CommitSeq        *int64
	FailureCode      string
	RequestedBy      string
	CreatedAt        time.Time
	CommittedAt      *time.Time
}

const importColumns = `id::text, tenant_id::text, merchant_id::text, provider_account_id::text, source, source_kind,
	status, file_sha256, coalesce(file_name, ''), coalesce(file_size_bytes, 0), coalesce(raw_object_uri, ''),
	coalesce(csv_profile_id::text, ''), coalesce(csv_profile_version, 0), rows_total, records_created,
	records_unchanged, records_revised, error_count, snapshot_hash, coalesce(snapshot_uri, ''), commit_seq,
	coalesce(failure_code, ''), requested_by, created_at, committed_at`

func scanImport(row pgx.Row) (Import, error) {
	var i Import
	err := row.Scan(&i.ID, &i.TenantID, &i.MerchantID, &i.AccountID, &i.Source, &i.SourceKind, &i.Status,
		&i.FileSHA256, &i.FileName, &i.FileSize, &i.RawObjectURI, &i.ProfileID, &i.ProfileVersion, &i.RowsTotal,
		&i.RecordsCreated, &i.RecordsUnchanged, &i.RecordsRevised, &i.ErrorCount, &i.SnapshotHash, &i.SnapshotURI,
		&i.CommitSeq, &i.FailureCode, &i.RequestedBy, &i.CreatedAt, &i.CommittedAt)
	return i, notFound(err)
}

// InsertImport records a received import: an upload, or a batch of the commerceos connector (no file,
// no profile).
func (tx Tx) InsertImport(ctx context.Context, i Import) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO imports (tenant_id, id, merchant_id, provider_account_id, source, source_kind, status,
		                     file_sha256, file_name, file_size_bytes, raw_object_uri, csv_profile_id,
		                     csv_profile_version, requested_by)
		VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7, nullif($8, ''), nullif($9, 0), $10, nullif($11, '')::uuid,
		        nullif($12, 0), $13)`,
		i.ID, i.MerchantID, i.AccountID, i.Source, i.SourceKind, i.Status, i.FileSHA256, i.FileName, i.FileSize,
		i.RawObjectURI, i.ProfileID, i.ProfileVersion, i.RequestedBy)
	return err
}

// GetImport reads an import; lock takes a row lock for a state change.
func (tx Tx) GetImport(ctx context.Context, id string, lock bool) (Import, error) {
	q := `SELECT ` + importColumns + ` FROM imports WHERE id = $1`
	if lock {
		q += ` FOR UPDATE`
	}
	return scanImport(tx.QueryRow(ctx, q, id))
}

// CommittedDuplicate returns the committed import of the same file for the same account and source
// kind, if there is one (WF-06 step 2).
func (tx Tx) CommittedDuplicate(ctx context.Context, accountID, sourceKind string, sha []byte) (string, bool, error) {
	var id string
	err := tx.QueryRow(ctx, `
		SELECT id::text FROM imports
		 WHERE provider_account_id = $1 AND source_kind = $2 AND file_sha256 = $3 AND status = 'committed'`,
		accountID, sourceKind, sha).Scan(&id)
	if err == pgx.ErrNoRows {
		return "", false, nil
	}
	return id, err == nil, err
}

// Counts are an import's row accounting (INV-I-3).
type Counts struct {
	Rows, Created, Unchanged, Revised, Errors int
}

// SetStatus moves an import to a terminal or waiting status with its counts and failure code.
func (tx Tx) SetStatus(ctx context.Context, id, status, failureCode string, c Counts) error {
	_, err := tx.Exec(ctx, `
		UPDATE imports SET status = $2, failure_code = nullif($3, ''), rows_total = $4, records_created = $5,
		       records_unchanged = $6, records_revised = $7, error_count = $8
		 WHERE id = $1`, id, status, failureCode, c.Rows, c.Created, c.Unchanged, c.Revised, c.Errors)
	return err
}

// ErrDuplicateCommit is returned when another import of the same file committed first.
var ErrDuplicateCommit = errorString("store: the same file was committed by another import")

// Commit marks an import committed with its counts and snapshot, taking the next global commit
// sequence number: the input watermark for reconciliation runs. The database checks that every row
// is accounted for (INV-I-3).
func (tx Tx) Commit(ctx context.Context, id string, c Counts, snapshotHash []byte, snapshotURI string) (int64, time.Time, error) {
	var seq int64
	var at time.Time
	err := tx.QueryRow(ctx, `
		UPDATE imports SET status = 'committed', rows_total = $2, records_created = $3, records_unchanged = $4,
		       records_revised = $5, error_count = $6, snapshot_hash = $7, snapshot_uri = $8,
		       commit_seq = nextval('import_commit_seq'), committed_at = now()
		 WHERE id = $1
		 RETURNING commit_seq, committed_at`,
		id, c.Rows, c.Created, c.Unchanged, c.Revised, c.Errors, snapshotHash, snapshotURI).Scan(&seq, &at)
	if isUniqueViolation(err, "imports_file_committed_once") {
		return 0, time.Time{}, ErrDuplicateCommit
	}
	return seq, at, err
}

// InsertErrors writes row errors in batches. A re-parse of the same content-addressed file yields
// the same rows, so existing rows are kept (awaiting_confirmation, then commit).
func (tx Tx) InsertErrors(ctx context.Context, importID string, errs []parse.RowError) error {
	if len(errs) == 0 {
		return nil
	}
	b := &pgx.Batch{}
	for _, e := range errs {
		detail, err := json.Marshal(e.Detail)
		if err != nil {
			return err
		}
		if e.Detail == nil {
			detail = []byte("{}")
		}
		b.Queue(`
			INSERT INTO import_errors (tenant_id, import_id, row_number, reason_code, column_name, raw_row_hash, detail)
			VALUES (app_current_tenant(), $1, $2, $3, nullif($4, ''), $5, $6)
			ON CONFLICT DO NOTHING`, importID, e.Row, e.ReasonCode, e.Column, e.RawRowHash[:], detail)
	}
	return tx.SendBatch(ctx, b).Close()
}

// StoredError is a row error as the API returns it.
type StoredError struct {
	Row        int               `json:"row"`
	ReasonCode string            `json:"reason_code"`
	Column     string            `json:"column,omitempty"`
	Detail     map[string]string `json:"detail,omitempty"`
}

// ListErrors pages through an import's row errors in row order.
func (tx Tx) ListErrors(ctx context.Context, importID string, afterRow, limit int) ([]StoredError, error) {
	rows, err := tx.Query(ctx, `
		SELECT row_number, reason_code, coalesce(column_name, ''), detail FROM import_errors
		 WHERE import_id = $1 AND row_number > $2 ORDER BY row_number LIMIT $3`, importID, afterRow, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (StoredError, error) {
		var e StoredError
		err := r.Scan(&e.Row, &e.ReasonCode, &e.Column, &e.Detail)
		return e, err
	})
}
