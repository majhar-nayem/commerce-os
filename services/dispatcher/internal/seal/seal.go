// Package seal keeps webhook signing secrets unreadable in the database. A secret is sealed with
// AES-256-GCM and bound to its tenant and endpoint, so a sealed value copied to another row does not open.
// The keys are the service's, named by reference so they can rotate [OPEN: a KMS].
package seal

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const version = 1

type key struct {
	ref  string
	aead cipher.AEAD
}

// Keys seals with the first key and opens with whichever a value names.
type Keys []key

var refRE = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)

// Parse reads "ref=base64key,ref=base64key", the current key first. Its errors never quote a key.
func Parse(s string) (Keys, error) {
	var ks Keys
	seen := map[string]bool{}
	for i, part := range strings.Split(s, ",") {
		ref, enc, ok := strings.Cut(strings.TrimSpace(part), "=")
		raw, err := base64.StdEncoding.DecodeString(enc)
		if !ok || !refRE.MatchString(ref) || seen[ref] || err != nil || len(raw) != 32 {
			return nil, fmt.Errorf("key %d must be ref=<32 random bytes in base64>, each ref once", i+1)
		}
		seen[ref] = true
		block, err := aes.NewCipher(raw)
		if err != nil {
			return nil, err
		}
		aead, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		ks = append(ks, key{ref, aead})
	}
	return ks, nil
}

func aad(tenantID, endpointID string) []byte {
	return []byte("dispatcher/v1\n" + tenantID + "\n" + endpointID + "\nwebhook-secret")
}

// Seal returns the sealed secret and the key it is under.
func (ks Keys) Seal(tenantID, endpointID string, secret []byte) (sealed []byte, ref string, err error) {
	if len(ks) == 0 {
		return nil, "", errors.New("seal: no key configured")
	}
	k := ks[0]
	nonce := make([]byte, k.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, "", err
	}
	return k.aead.Seal(append([]byte{version}, nonce...), nonce, secret, aad(tenantID, endpointID)), k.ref, nil
}

// Open returns what Seal was given; it fails when the key is gone or anything was altered.
func (ks Keys) Open(tenantID, endpointID, ref string, sealed []byte) ([]byte, error) {
	for _, k := range ks {
		if k.ref != ref {
			continue
		}
		n := k.aead.NonceSize()
		if len(sealed) < 1+n || sealed[0] != version {
			return nil, errors.New("seal: malformed value")
		}
		return k.aead.Open(nil, sealed[1:1+n], sealed[1+n:], aad(tenantID, endpointID))
	}
	return nil, fmt.Errorf("seal: key %q is not configured", ref)
}
