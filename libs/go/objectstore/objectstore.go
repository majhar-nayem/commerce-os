// Package objectstore stores raw uploads and import snapshots under content-addressed keys, so a
// write is idempotent (INV-I-5). The filesystem adapter is for development and Compose; production
// uses an S3-compatible store with server-side encryption [OPEN: S3 adapter, next ingestion PR].
package objectstore

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Store is the port the importer uses.
type Store interface {
	// Put writes the object unless it already exists, and returns its URI.
	Put(ctx context.Context, key string, r io.Reader) (string, error)
	// Open reads an object by key.
	Open(ctx context.Context, key string) (io.ReadCloser, error)
}

// FS keeps objects under a root directory.
type FS struct{ root string }

// NewFS uses root, creating it if needed.
func NewFS(root string) (*FS, error) {
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, err
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	return &FS{root: abs}, nil
}

// path refuses keys that could escape the root: keys are built by the service from tenant IDs and
// hex digests, so anything else is a bug, never user input.
func (f *FS) path(key string) (string, error) {
	if key == "" || strings.Contains(key, "..") || strings.HasPrefix(key, "/") || strings.ContainsRune(key, '\\') {
		return "", fmt.Errorf("objectstore: invalid key %q", key)
	}
	return filepath.Join(f.root, filepath.FromSlash(key)), nil
}

// Put writes to a temporary file and renames it into place, so readers never see a partial object.
func (f *FS) Put(_ context.Context, key string, r io.Reader) (string, error) {
	p, err := f.path(key)
	if err != nil {
		return "", err
	}
	uri := "file://" + filepath.ToSlash(p)
	if _, err := os.Stat(p); err == nil {
		_, _ = io.Copy(io.Discard, r) // same key means same content: already stored
		return uri, nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(filepath.Dir(p), ".tmp-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name()) // no-op after a successful rename
	if _, err := io.Copy(tmp, r); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(tmp.Name(), p); err != nil {
		return "", err
	}
	return uri, nil
}

// SweepTemp removes temporary upload files older than maxAge, left behind when the process died
// mid-upload. Only files this package creates (".tmp-*", ".upload-*") are touched.
func (f *FS) SweepTemp(maxAge time.Duration) (int, error) {
	cutoff := time.Now().Add(-maxAge)
	removed := 0
	err := filepath.WalkDir(f.root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		name := d.Name()
		if !strings.HasPrefix(name, ".tmp-") && !strings.HasPrefix(name, ".upload-") {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.ModTime().After(cutoff) {
			return err
		}
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		removed++
		return nil
	})
	return removed, err
}

// ErrNotFound is returned by Open for a missing object.
var ErrNotFound = errors.New("objectstore: not found")

// Open reads an object.
func (f *FS) Open(_ context.Context, key string) (io.ReadCloser, error) {
	p, err := f.path(key)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	return file, err
}
