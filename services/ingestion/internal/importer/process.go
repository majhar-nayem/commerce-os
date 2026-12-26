package importer

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	ingestionv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/ingestion/v1"
	"github.com/majhar-nayem/commerce-os/libs/go/objectstore"
	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/profile"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/events"
	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/store"
)

// errorBatch is how many row errors are written per round trip, and eventBatch how many revision
// events are buffered before they are written.
const (
	errorBatch = 500
	eventBatch = 1000
)

// recordKinds is the record kind each source kind produces.
var recordKinds = map[profile.SourceKind]parse.RecordKind{
	profile.Orders:               parse.KindOrder,
	profile.ProviderTransactions: parse.KindProviderTransaction,
	profile.Payouts:              parse.KindPayout,
	profile.BankStatement:        parse.KindBankStatementLine,
}

// attempts is how often a transaction that hit a deadlock, a serialization failure or a lock
// timeout runs again. Every step is idempotent (content-addressed objects, a rolled-back
// transaction), so a retry is safe.
const attempts = 3

// scan is the first pass over a stored file: counts, the error rate and the months its records
// fall in, before anything is written.
type scan struct {
	summary parse.Summary
	fileErr *parse.FileError
	months  []store.Month
}

func (s *Service) scan(ctx context.Context, imp store.Import, opts parse.Options) (scan, error) {
	f, err := s.Objects.Open(ctx, imp.RawObjectURI)
	if err != nil {
		return scan{}, fmt.Errorf("importer: open raw file: %w", err)
	}
	defer f.Close()
	var sc scan
	months := map[store.Month]struct{}{}
	sc.summary, err = parse.Read(f, opts, func(r *parse.Record) error {
		months[store.MonthOf(r.PartitionTime())] = struct{}{}
		return nil
	}, func(parse.RowError) error { return nil })
	if errors.As(err, &sc.fileErr) {
		return sc, nil
	}
	for m := range months {
		sc.months = append(sc.months, m)
	}
	slices.SortFunc(sc.months, func(a, b store.Month) int { return a.Compare(b.Time) })
	return sc, err
}

// overThreshold applies the profile's error-rate limit (WF-06 step 4): errors/rows > bps/10000.
func overThreshold(errs, rows, bps int) bool {
	return int64(errs)*10000 > int64(bps)*int64(rows)
}

// retry runs fn again after a transient database failure, with a short backoff.
func retry(ctx context.Context, fn func() error) error {
	var err error
	for i := range attempts {
		if err = fn(); err == nil || !store.Retryable(err) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(100<<i) * time.Millisecond):
		}
	}
	return err
}

// request is what a caller asked for when an import is processed.
type request string

const (
	uploaded  request = "" // audited when the import was stored
	confirmed request = "import.confirmed"
	retried   request = "import.retried"
)

// audited records a request about a stored import, once it is known where it left the import.
func (r request) audited(ctx context.Context, tx store.Tx, p Principal, imp store.Import) error {
	if r == uploaded {
		return nil
	}
	return auditImport(ctx, tx, p, string(r), imp)
}

// process takes a stored import from received (or awaiting_confirmation, when confirmed) to its
// next status. Everything an import writes (records, key moves, errors, status, events) commits in
// one transaction, so a failure leaves the import as it was and it can be retried.
func (s *Service) process(ctx context.Context, p Principal, importID string, l loaded, by request, correlationID string) (Result, error) {
	var imp store.Import
	if err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		var err error
		imp, err = tx.GetImport(ctx, importID, false)
		return err
	}); err != nil {
		return Result{}, err
	}
	opts, err := s.parseOptions(p.TenantID, l)
	if err != nil {
		return Result{}, err
	}
	sc, err := s.scan(ctx, imp, opts)
	if err != nil {
		return Result{}, err
	}
	if sc.fileErr != nil {
		return s.finishFailed(ctx, p, importID, sc.fileErr.Code, store.Counts{}, by, correlationID, sc.fileErr)
	}
	table, partitioned := store.PartitionedTable[recordKinds[l.def.SourceKind]]
	if !partitioned {
		sc.months = nil
	}
	if err := retry(ctx, func() error { return s.Store.EnsurePartitions(ctx, p.TenantID, table, sc.months) }); err != nil {
		if store.IsCheckViolation(err) { // a month outside 2000-01 .. one year ahead
			counts := store.Counts{Rows: sc.summary.Rows, Errors: sc.summary.Errors}
			return s.finishFailed(ctx, p, importID, "dates_out_of_range", counts, by, correlationID, nil)
		}
		return Result{}, err
	}
	want := "received"
	if by == confirmed {
		want = "awaiting_confirmation"
	}
	waiting := by != confirmed && overThreshold(sc.summary.Errors, sc.summary.Rows, l.def.MaxErrorRateBps)

	var out store.Import
	var duplicate bool
	err = retry(ctx, func() error {
		duplicate = false
		return s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
			cur, err := tx.GetImport(ctx, importID, true)
			if err != nil {
				return err
			}
			if cur.Status != want { // a concurrent request moved it first
				return &ConflictError{Status: cur.Status}
			}
			if waiting {
				if err := s.writeErrors(ctx, tx, cur, opts); err != nil {
					return err
				}
				if err := tx.SetStatus(ctx, importID, "awaiting_confirmation", "",
					store.Counts{Rows: sc.summary.Rows, Errors: sc.summary.Errors}); err != nil {
					return err
				}
			} else if err := s.commit(ctx, tx, cur, opts, correlationID); err != nil {
				duplicate = errors.Is(err, store.ErrDuplicateCommit)
				return err
			}
			if out, err = tx.GetImport(ctx, importID, false); err != nil {
				return err
			}
			return by.audited(ctx, tx, p, out)
		})
	})
	if duplicate { // another import of the same file committed between upload and commit
		err = s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
			cur, err := tx.GetImport(ctx, importID, true)
			if err != nil {
				return err
			}
			if cur.Status != want { // decided by somebody else since the attempt rolled back
				return &ConflictError{Status: cur.Status}
			}
			if err := tx.SetStatus(ctx, importID, "rejected_duplicate", "", store.Counts{}); err != nil {
				return err
			}
			if out, err = tx.GetImport(ctx, importID, false); err != nil {
				return err
			}
			return by.audited(ctx, tx, p, out)
		})
	}
	if err != nil {
		return Result{}, err
	}
	return Result{Import: &out}, nil
}

// writeErrors stores the row errors of a waiting import, so the user can review them before
// confirming. Records are not written until the import commits.
func (s *Service) writeErrors(ctx context.Context, tx store.Tx, imp store.Import, opts parse.Options) error {
	f, err := s.Objects.Open(ctx, imp.RawObjectURI)
	if err != nil {
		return err
	}
	defer f.Close()
	var batch []parse.RowError
	_, err = parse.Read(f, opts, func(*parse.Record) error { return nil },
		func(e parse.RowError) error {
			batch = append(batch, e)
			if len(batch) == errorBatch {
				err := tx.InsertErrors(ctx, imp.ID, batch)
				batch = batch[:0]
				return err
			}
			return nil
		})
	if err != nil {
		return err
	}
	return tx.InsertErrors(ctx, imp.ID, batch)
}

// commit writes every record through the natural-key registry, the row errors, the revision events
// and a content-addressed snapshot, then takes the next commit sequence number and announces it.
//
// Locks, in order: the account (so overlapping imports cannot deadlock on record_keys), then the
// commit tail (so sequence numbers and ImportCommitted events become visible in commit order).
// The tail lock covers only the statements after it: the commit, its event, and the audit entry of a confirm or retry.
func (s *Service) commit(ctx context.Context, tx store.Tx, imp store.Import, opts parse.Options, correlationID string) error {
	if err := tx.LockAccount(ctx, imp.AccountID); err != nil {
		return err
	}
	f, err := s.Objects.Open(ctx, imp.RawObjectURI)
	if err != nil {
		return err
	}
	defer f.Close()

	// The snapshot streams into the object store through a pipe while the records are written.
	pr, pw := io.Pipe()
	type put struct {
		key  string
		hash []byte
		err  error
	}
	stored := make(chan put, 1)
	go func() {
		obj, err := s.Objects.PutHashed(ctx, "snapshots/"+tx.TenantID, pr, 0)
		_ = pr.CloseWithError(err) // unblock the writer if the store failed
		stored <- put{key: obj.Key, hash: obj.SHA256, err: err}
	}()
	w := bufio.NewWriter(pw)
	enc := json.NewEncoder(w)

	meta := events.Meta{TenantID: tx.TenantID, MerchantID: imp.MerchantID, CorrelationID: correlationID,
		CausationID: imp.ID, OccurredAt: time.Now().UTC()}
	var counts store.Counts
	var batch []parse.RowError
	// Revision events are written in row order as the file is read, in batches, so a re-import that
	// revises every row neither holds them all in memory nor writes them under the tail lock. The
	// account lock already orders revisions of the same keys.
	var revisions []store.OutboxEvent
	sum, err := parse.Read(f, opts, func(r *parse.Record) error {
		u, err := tx.UpsertRecord(ctx, imp.ID, imp.MerchantID, imp.AccountID, r)
		if err != nil {
			return err
		}
		switch u.Outcome {
		case store.Created:
			counts.Created++
		case store.Unchanged:
			counts.Unchanged++
		case store.Revised:
			counts.Revised++
			ev, err := events.Event(meta, events.TopicRecords, events.TypeRecordRevised, &ingestionv1.RecordRevised{
				RecordKind: string(r.Kind), AccountId: imp.AccountID, ExternalId: r.ExternalID,
				PreviousRecordId: u.PreviousRecordID, RecordId: u.RecordID, Revision: int32(u.Revision),
				ImportId: imp.ID, MerchantId: imp.MerchantID,
			})
			if err != nil {
				return err
			}
			if revisions = append(revisions, ev); len(revisions) == eventBatch {
				err := tx.AppendOutbox(ctx, revisions...)
				revisions = revisions[:0]
				if err != nil {
					return err
				}
			}
		}
		return enc.Encode(snapshot.Line{V: snapshot.Version, Row: r.Row, AccountID: imp.AccountID,
			RecordID: u.RecordID, Revision: u.Revision, Outcome: string(u.Outcome),
			ContentHash: hex.EncodeToString(r.ContentHash[:]), Record: r})
	}, func(e parse.RowError) error {
		batch = append(batch, e)
		if len(batch) == errorBatch {
			err := tx.InsertErrors(ctx, imp.ID, batch)
			batch = batch[:0]
			return err
		}
		return nil
	})
	if err == nil {
		err = tx.InsertErrors(ctx, imp.ID, batch)
	}
	if err == nil {
		err = w.Flush()
	}
	_ = pw.CloseWithError(err) // nil closes cleanly and completes the snapshot
	snap := <-stored
	if err != nil {
		var fe *parse.FileError
		if errors.As(err, &fe) { // the file passed the first scan; content-addressed objects do not change
			return fmt.Errorf("importer: raw file failed its second parse: %w", err)
		}
		return err
	}
	if snap.err != nil {
		return fmt.Errorf("importer: store snapshot: %w", snap.err)
	}
	counts.Rows, counts.Errors = sum.Rows, sum.Errors
	if err := tx.AppendOutbox(ctx, revisions...); err != nil {
		return err
	}

	// Revisions were announced above, before the commit that contains them.
	return s.announce(ctx, tx, imp, meta, counts, objectstore.Object{Key: snap.key, SHA256: snap.hash})
}

// announce ends every commit: the next commit sequence number, and ImportCommitted.
func (s *Service) announce(ctx context.Context, tx store.Tx, imp store.Import, meta events.Meta, counts store.Counts, snap objectstore.Object) error {
	if err := tx.LockCommitTail(ctx); err != nil {
		return err
	}
	seq, at, err := tx.Commit(ctx, imp.ID, counts, snap.SHA256, snap.Key)
	if err != nil {
		return err
	}
	committed, err := events.Event(meta, events.TopicImports, events.TypeImportCommitted, &ingestionv1.ImportCommitted{
		ImportId: imp.ID, MerchantId: imp.MerchantID, ProviderAccountId: imp.AccountID,
		SourceKind: events.SourceKind(imp.SourceKind), CommitSeq: seq, SnapshotHash: hex.EncodeToString(snap.SHA256),
		SnapshotUri: snap.Key, RowsTotal: int32(counts.Rows), RecordsCreated: int32(counts.Created),
		RecordsUnchanged: int32(counts.Unchanged), RecordsRevised: int32(counts.Revised),
		ErrorCount: int32(counts.Errors), CommittedAt: timestamppb.New(at),
	})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, committed)
}

// fail marks an import failed and announces it, inside the caller's transaction.
func (s *Service) fail(ctx context.Context, tx store.Tx, imp store.Import, code string, counts store.Counts, correlationID string) error {
	if err := tx.SetStatus(ctx, imp.ID, "failed", code, counts); err != nil {
		return err
	}
	ev, err := events.Event(events.Meta{TenantID: tx.TenantID, MerchantID: imp.MerchantID,
		CorrelationID: correlationID, CausationID: imp.ID, OccurredAt: time.Now().UTC()},
		events.TopicImports, events.TypeImportFailed, &ingestionv1.ImportFailed{
			ImportId: imp.ID, MerchantId: imp.MerchantID, ProviderAccountId: imp.AccountID,
			SourceKind: events.SourceKind(imp.SourceKind), FailureCode: code,
		})
	if err != nil {
		return err
	}
	return tx.AppendOutbox(ctx, ev)
}

// finishFailed fails a received import in its own transaction.
func (s *Service) finishFailed(ctx context.Context, p Principal, importID, code string, counts store.Counts, by request, correlationID string, fe *parse.FileError) (Result, error) {
	var out store.Import
	err := s.Store.InTenant(ctx, p.TenantID, func(tx store.Tx) error {
		cur, err := tx.GetImport(ctx, importID, true)
		if err != nil {
			return err
		}
		if cur.Status != "received" && cur.Status != "awaiting_confirmation" {
			return &ConflictError{Status: cur.Status}
		}
		if err := s.fail(ctx, tx, cur, code, counts, correlationID); err != nil {
			return err
		}
		if out, err = tx.GetImport(ctx, importID, false); err != nil {
			return err
		}
		return by.audited(ctx, tx, p, out)
	})
	if err != nil {
		return Result{}, err
	}
	return Result{Import: &out, FileError: fe}, nil
}
