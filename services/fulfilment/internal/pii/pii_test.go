package pii

import (
	"bytes"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
)

func key(seed byte) string {
	k := make([]byte, 32)
	for i := range k {
		k[i] = seed + byte(i)*7
	}
	return base64.StdEncoding.EncodeToString(k)
}

func TestSealBindsToItsPlace(t *testing.T) {
	s, err := NewSealer("k1=" + key(1))
	if err != nil {
		t.Fatal(err)
	}
	blob, err := s.Seal("tenant", "label", "id", []byte("12 Example Road"))
	if err != nil || bytes.Contains(blob, []byte("Example")) {
		t.Fatalf("sealed badly: %v", err)
	}
	if plain, err := s.Open("tenant", "label", "id", blob); err != nil || string(plain) != "12 Example Road" {
		t.Fatalf("got %q %v", plain, err)
	}
	for _, c := range [][3]string{{"other", "label", "id"}, {"tenant", "webhook", "id"}, {"tenant", "label", "other"}} {
		if _, err := s.Open(c[0], c[1], c[2], blob); !errors.Is(err, ErrSealed) {
			t.Errorf("%v opened: %v", c, err)
		}
	}
	for n := range blob {
		if _, err := s.Open("tenant", "label", "id", blob[:n]); !errors.Is(err, ErrSealed) {
			t.Fatalf("a blob cut to %d opened", n)
		}
	}
}

func TestKeyRotation(t *testing.T) {
	old, _ := NewSealer("k1=" + key(1))
	blob, _ := old.Seal("t", "label", "i", []byte("x"))
	both, err := NewSealer("k2=" + key(2) + ", k1=" + key(1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := both.Open("t", "label", "i", blob); err != nil {
		t.Error("an older key no longer opens what it sealed")
	}
	fresh, _ := both.Seal("t", "label", "i", []byte("x"))
	if _, err := old.Open("t", "label", "i", fresh); err == nil {
		t.Error("a new object was sealed with the old key")
	}
}

func TestBadKeysAreRefusedUnquoted(t *testing.T) {
	weak := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	for _, spec := range []string{"", "k1", "k1=" + weak, "k1=not-base64!", "K1=" + key(1), "k1=" + key(1) + ",k1=" + key(2)} {
		_, err := NewSealer(spec)
		if err == nil {
			t.Errorf("%q was accepted", spec)
		} else if strings.Contains(err.Error(), weak) || strings.Contains(err.Error(), key(1)) || strings.Contains(err.Error(), "not-base64") {
			t.Errorf("the error quotes a key: %v", err)
		}
	}
	if _, err := NewCodes(weak); err == nil {
		t.Error("a weak code key was accepted")
	}
}

func TestCodes(t *testing.T) {
	c, err := NewCodes(key(3))
	if err != nil {
		t.Fatal(err)
	}
	code := c.For("t", "p1")
	if len(code) != 8 || strings.Trim(code, "0123456789") != "" {
		t.Fatalf("code %q is not eight digits", code)
	}
	hash := c.Hash("t", "p1", code)
	if code != c.For("t", "p1") || !c.Matches("t", "p1", code, hash) {
		t.Error("the code does not repeat or match")
	}
	if c.Matches("t", "p2", code, hash) || c.Matches("t", "p1", "x"+code[1:], hash) || c.Matches("t", "p1", "", nil) {
		t.Error("a wrong code matched")
	}
}
