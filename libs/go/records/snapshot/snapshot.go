// Package snapshot is the format of an import snapshot: the reproducible input of reconciliation
// runs (INV-I-5, Part 08 §8.21). Ingestion writes one per committed import, content-addressed in
// the object store; recon reads it as a run input instead of reading ingestion's database (the
// claim check of ImportCommitted).
//
// A snapshot is newline-delimited JSON, one line per row that produced a record, in file row order.
// Each line carries the stored record identity (id and revision from the natural-key registry) and
// the canonical record itself, so a consumer needs nothing else.
//
// [OPEN] Part 08 names Parquet with a canonical-row content hash; this format is hashed as bytes,
// which is equally deterministic for a given writer and is what ingestion stores today.
package snapshot

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
)

// Version is the snapshot line format version.
const Version = 1

// Line is one row of an import that produced a record.
type Line struct {
	V           int           `json:"v"`
	Row         int           `json:"row"`
	AccountID   string        `json:"account_id"`
	RecordID    string        `json:"record_id"`
	Revision    int           `json:"revision"`
	Outcome     string        `json:"outcome"` // created | unchanged | revised
	ContentHash string        `json:"content_hash"`
	Record      *parse.Record `json:"record"`
	// TenderIDs are the stored identities of the order's tenders, in their order. A tender keeps its
	// identity in every revision of its order; the content hash does not cover it.
	TenderIDs []string `json:"tender_ids,omitempty"`
}

// MaxLineBytes bounds one line when reading; a record is at most a few KiB.
const MaxLineBytes = 1 << 20

// Read calls fn for every line of a snapshot, in order, and checks each line's content hash
// against its record, so a corrupted or tampered object fails the read instead of the matching.
func Read(r io.Reader, fn func(Line) error) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64<<10), MaxLineBytes)
	n := 0
	for sc.Scan() {
		n++
		var l Line
		if err := json.Unmarshal(sc.Bytes(), &l); err != nil {
			return fmt.Errorf("snapshot line %d: %w", n, err)
		}
		if l.V != Version || l.Record == nil || l.RecordID == "" || l.Revision < 1 {
			return fmt.Errorf("snapshot line %d: unsupported or incomplete line", n)
		}
		if o := l.Record.Order; o != nil && len(o.Tenders) != len(l.TenderIDs) || o == nil && len(l.TenderIDs) > 0 {
			return fmt.Errorf("snapshot line %d: tenders and their ids do not match", n)
		}
		want, err := hex.DecodeString(l.ContentHash)
		if err != nil || len(want) != 32 {
			return fmt.Errorf("snapshot line %d: bad content hash", n)
		}
		if err := l.Record.Rehash(); err != nil {
			return fmt.Errorf("snapshot line %d: %w", n, err)
		}
		if [32]byte(want) != l.Record.ContentHash {
			return fmt.Errorf("snapshot line %d: %w", n, ErrContentMismatch)
		}
		if err := fn(l); err != nil {
			return err
		}
	}
	return sc.Err()
}

// ErrContentMismatch is a line whose record does not hash to its recorded content hash.
var ErrContentMismatch = errors.New("record does not match its content hash")
