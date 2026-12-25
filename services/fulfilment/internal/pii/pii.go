// Package pii protects what fulfilment may not keep in the open: labels and webhook bodies, which carry a
// name and an address, are sealed before they reach the object store, and collection codes are derived
// from a key instead of being stored.
package pii

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// ErrSealed is returned for anything that does not open: the wrong key, tenant, purpose or bytes.
var ErrSealed = errors.New("pii: the sealed object cannot be opened")

var refRE = regexp.MustCompile(`^[a-z0-9:/._-]{1,100}$`)

const version = 1

// Sealer seals with AES-256-GCM. New objects use the first key; older keys still open what they sealed.
type Sealer struct {
	current string
	keys    map[string]cipher.AEAD
}

// NewSealer reads "ref=base64key,…", 32 random bytes per key, the current key first. Its errors never
// quote a key.
func NewSealer(spec string) (*Sealer, error) {
	s := &Sealer{keys: map[string]cipher.AEAD{}}
	for i, part := range strings.Split(spec, ",") {
		ref, enc, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok || !refRE.MatchString(ref) {
			return nil, fmt.Errorf("key %d must be ref=base64key", i+1)
		}
		key, err := base64.StdEncoding.DecodeString(enc)
		if err != nil || !randomLooking(key) {
			return nil, fmt.Errorf("key %q must be 32 random bytes in base64", ref)
		}
		if _, dup := s.keys[ref]; dup {
			return nil, fmt.Errorf("key %q is listed twice", ref)
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		if s.keys[ref], err = cipher.NewGCM(block); err != nil {
			return nil, err
		}
		if i == 0 {
			s.current = ref
		}
	}
	return s, nil
}

func randomLooking(key []byte) bool {
	distinct := map[byte]bool{}
	for _, b := range key {
		distinct[b] = true
	}
	return len(key) == 32 && len(distinct) >= 12
}

// aad binds a sealed object to where it belongs, so one copied elsewhere does not open.
func aad(tenantID, purpose, id string) []byte {
	return fmt.Appendf(nil, "%d|%s|%s|%s", version, tenantID, purpose, id)
}

// Seal returns version, key reference, nonce and ciphertext in one blob.
func (s *Sealer) Seal(tenantID, purpose, id string, plain []byte) ([]byte, error) {
	a := s.keys[s.current]
	nonce := make([]byte, a.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	out := append([]byte{version, byte(len(s.current))}, s.current...)
	return a.Seal(append(out, nonce...), nonce, plain, aad(tenantID, purpose, id)), nil
}

// Open reverses Seal for the same tenant, purpose and id.
func (s *Sealer) Open(tenantID, purpose, id string, blob []byte) ([]byte, error) {
	if len(blob) < 2 || blob[0] != version || len(blob) < 2+int(blob[1]) {
		return nil, ErrSealed
	}
	ref, rest := string(blob[2:2+int(blob[1])]), blob[2+int(blob[1]):]
	a, ok := s.keys[ref]
	if !ok || len(rest) < a.NonceSize() {
		return nil, ErrSealed
	}
	plain, err := a.Open(nil, rest[:a.NonceSize()], rest[a.NonceSize():], aad(tenantID, purpose, id))
	if err != nil {
		return nil, ErrSealed
	}
	return plain, nil
}

// Codes makes collection codes. A code is derived from the pickup and a key, so dispatcher can be told it
// when the message is sent although only its hash is stored; the hash is keyed too, because eight digits
// can be tried out against a plain one.
type Codes struct{ key []byte }

// NewCodes reads 32 random bytes in base64.
func NewCodes(enc string) (*Codes, error) {
	key, err := base64.StdEncoding.DecodeString(enc)
	if err != nil || !randomLooking(key) {
		return nil, errors.New("must be 32 random bytes in base64")
	}
	return &Codes{key: key}, nil
}

func (c *Codes) mac(parts ...string) []byte {
	m := hmac.New(sha256.New, c.key)
	m.Write([]byte(strings.Join(parts, "|")))
	return m.Sum(nil)
}

// For returns a pickup's eight-digit code.
func (c *Codes) For(tenantID, pickupID string) string {
	return fmt.Sprintf("%08d", binary.BigEndian.Uint64(c.mac("code", tenantID, pickupID))%100_000_000)
}

// Hash is what the database keeps.
func (c *Codes) Hash(tenantID, pickupID, code string) []byte {
	return c.mac("hash", tenantID, pickupID, code)
}

// Matches compares in constant time.
func (c *Codes) Matches(tenantID, pickupID, code string, hash []byte) bool {
	return hmac.Equal(c.Hash(tenantID, pickupID, code), hash)
}
