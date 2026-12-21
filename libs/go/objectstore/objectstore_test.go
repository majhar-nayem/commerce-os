package objectstore

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestPutHashedIsContentAddressedAndIdempotent(t *testing.T) {
	fs, err := NewFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	a, err := fs.PutHashed(ctx, "raw/t1", strings.NewReader("id,amount\n1,2\n"), 0)
	if err != nil {
		t.Fatal(err)
	}
	b, err := fs.PutHashed(ctx, "raw/t1", strings.NewReader("id,amount\n1,2\n"), 0)
	if err != nil {
		t.Fatal(err)
	}
	if a.Key != b.Key || a.Size != 14 || len(a.SHA256) != 32 {
		t.Fatalf("a=%+v b=%+v", a, b)
	}
	r, err := fs.Open(ctx, a.Key)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	got, _ := io.ReadAll(r)
	if string(got) != "id,amount\n1,2\n" {
		t.Errorf("read back %q", got)
	}
}

func TestPutHashedEnforcesTheLimit(t *testing.T) {
	fs, _ := NewFS(t.TempDir())
	if _, err := fs.PutHashed(context.Background(), "raw/t1", strings.NewReader("0123456789"), 9); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("err = %v", err)
	}
	if _, err := fs.PutHashed(context.Background(), "raw/t1", strings.NewReader("0123456789"), 10); err != nil {
		t.Fatalf("a file at the limit is accepted: %v", err)
	}
}

func TestKeysCannotEscapeTheRoot(t *testing.T) {
	fs, _ := NewFS(t.TempDir())
	for _, key := range []string{"", "../x", "/etc/passwd", "a/../../b", `a\b`} {
		if _, err := fs.Open(context.Background(), key); err == nil || errors.Is(err, ErrNotFound) {
			t.Errorf("key %q was not refused: %v", key, err)
		}
	}
	if _, err := fs.Open(context.Background(), "raw/missing"); !errors.Is(err, ErrNotFound) {
		t.Errorf("missing object: %v", err)
	}
}
