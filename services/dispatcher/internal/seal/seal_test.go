package seal

import (
	"bytes"
	"encoding/base64"
	"testing"
)

func TestSeal(t *testing.T) {
	enc := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	oldKey, newKey := "old="+enc("synthetic-old-key-for-test-32-by"), "new="+enc("synthetic-new-key-for-test-32-by")
	old, err := Parse(oldKey)
	if err != nil {
		t.Fatal(err)
	}
	sealed, ref, err := old.Seal("t1", "e1", []byte("whsec_x"))
	if err != nil || ref != "old" || bytes.Contains(sealed, []byte("whsec_x")) {
		t.Fatal(ref, err)
	}
	both, err := Parse(newKey + "," + oldKey)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := both.Open("t1", "e1", ref, sealed); err != nil || string(got) != "whsec_x" {
		t.Errorf("after a key rotation: %q %v", got, err)
	}
	if _, ref, _ := both.Seal("t1", "e1", []byte("x")); ref != "new" {
		t.Errorf("sealed under %s", ref)
	}
	for name, open := range map[string]func() ([]byte, error){
		"another endpoint": func() ([]byte, error) { return both.Open("t1", "e2", ref, sealed) },
		"another tenant":   func() ([]byte, error) { return both.Open("t2", "e1", ref, sealed) },
		"another key":      func() ([]byte, error) { return both.Open("t1", "e1", "new", sealed) },
		"a lost key":       func() ([]byte, error) { return both.Open("t1", "e1", "gone", sealed) },
		"altered":          func() ([]byte, error) { return both.Open("t1", "e1", ref, append(bytes.Clone(sealed), 0)) },
		"cut":              func() ([]byte, error) { return both.Open("t1", "e1", ref, sealed[:5]) },
	} {
		if _, err := open(); err == nil {
			t.Errorf("%s opened it", name)
		}
	}
	for _, bad := range []string{"", "k", "k=short", oldKey + "," + oldKey, "K!=" + enc("synthetic-old-key-for-test-32-by")} {
		if _, err := Parse(bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}
