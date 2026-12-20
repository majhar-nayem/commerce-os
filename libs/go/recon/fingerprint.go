package recon

import (
	"bufio"
	"cmp"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"time"
)

// FingerprintInput is everything a run's result depends on (D5).
type FingerprintInput struct {
	ScopeID          string
	ScopeVersion     int
	BaseOpenItems    [32]byte // zero for a scope's first run
	InputSnapshots   [][32]byte
	RuleSetHash      [32]byte
	DirectiveSetHash [32]byte
	AsOf             time.Time
}

// Fingerprint hashes a run's inputs with length-prefixed fields. Input snapshots are sorted, so the
// order imports arrived in does not matter. Equal fingerprints must give equal result hashes (INV-R-7).
func Fingerprint(f FingerprintInput) [32]byte {
	h := sha256.New()
	field := func(b []byte) {
		var n [8]byte
		binary.BigEndian.PutUint64(n[:], uint64(len(b)))
		h.Write(n[:])
		h.Write(b)
	}
	field([]byte("commerceos/recon/fingerprint/v1"))
	field([]byte(EngineVersion))
	field([]byte(f.ScopeID))
	field(binary.BigEndian.AppendUint64(nil, uint64(f.ScopeVersion)))
	field(f.BaseOpenItems[:])
	snaps := slices.Clone(f.InputSnapshots)
	slices.SortFunc(snaps, func(a, b [32]byte) int { return cmp.Compare(string(a[:]), string(b[:])) })
	field(binary.BigEndian.AppendUint64(nil, uint64(len(snaps))))
	for _, s := range snaps {
		field(s[:])
	}
	field(f.RuleSetHash[:])
	field(f.DirectiveSetHash[:])
	field([]byte(f.AsOf.UTC().Format(time.RFC3339Nano)))
	return [32]byte(h.Sum(nil))
}

// DirectiveSetHash hashes the active directives in id order.
func DirectiveSetHash(ds []Directive) ([32]byte, error) {
	sorted := slices.Clone(ds)
	slices.SortFunc(sorted, func(a, b Directive) int { return cmp.Compare(a.ID, b.ID) })
	if sorted == nil {
		sorted = []Directive{}
	}
	b, err := json.Marshal(sorted)
	return sha256.Sum256(b), err
}

// WriteOpenItems writes open items as newline-delimited JSON, the content-addressed carried-forward
// state of a scope. Its SHA-256 is the open-items hash.
func WriteOpenItems(w io.Writer, items []OpenItem) error {
	bw := bufio.NewWriter(w)
	enc := json.NewEncoder(bw)
	for _, it := range items {
		if err := enc.Encode(it); err != nil {
			return err
		}
	}
	return bw.Flush()
}

// ReadOpenItems reads what WriteOpenItems wrote.
func ReadOpenItems(r io.Reader) ([]OpenItem, error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	var out []OpenItem
	for sc.Scan() {
		var it OpenItem
		if err := json.Unmarshal(sc.Bytes(), &it); err != nil {
			return nil, fmt.Errorf("open items line %d: %w", len(out)+1, err)
		}
		out = append(out, it)
	}
	return out, sc.Err()
}
