package objectstore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
)

// ErrTooLarge is returned when an upload exceeds the size limit (WF-06: 413 with guidance).
var ErrTooLarge = errors.New("objectstore: object exceeds the size limit")

// Object is a stored content-addressed object.
type Object struct {
	Key    string
	URI    string
	SHA256 []byte
	Size   int64
}

// PutHashed streams r into the store under prefix/<sha256 hex>, computing the hash on the way, so
// identical content always lands on the same key (INV-I-5). limit <= 0 means no limit.
func (f *FS) PutHashed(ctx context.Context, prefix string, r io.Reader, limit int64) (Object, error) {
	dir, err := f.path(prefix)
	if err != nil {
		return Object{}, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Object{}, err
	}
	tmp, err := os.CreateTemp(dir, ".upload-*")
	if err != nil {
		return Object{}, err
	}
	defer os.Remove(tmp.Name()) // no-op after a successful rename
	h := sha256.New()
	src := r
	if limit > 0 {
		src = io.LimitReader(r, limit+1)
	}
	n, err := io.Copy(io.MultiWriter(tmp, h), src)
	if err == nil && limit > 0 && n > limit {
		err = ErrTooLarge
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return Object{}, err
	}
	if err := ctx.Err(); err != nil {
		return Object{}, err
	}
	sum := h.Sum(nil)
	key := prefix + "/" + hex.EncodeToString(sum)
	p, err := f.path(key)
	if err != nil {
		return Object{}, err
	}
	if err := os.Rename(tmp.Name(), p); err != nil {
		return Object{}, err
	}
	return Object{Key: key, URI: "file://" + filepath.ToSlash(p), SHA256: sum, Size: n}, nil
}
