package webhooks

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func TestPublic(t *testing.T) {
	for _, addr := range []string{"1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8"} {
		if !Public(netip.MustParseAddr(addr)) {
			t.Errorf("%s is public", addr)
		}
	}
	for _, addr := range []string{
		"10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "127.0.0.1", "127.8.8.8", "0.0.0.0", "100.64.0.1", "192.0.0.192",
		"169.254.169.254", "fd00:ec2::254", // cloud metadata
		"224.0.0.1", "255.255.255.255", "198.18.0.1", "203.0.113.5",
		"::1", "::", "fe80::1", "fe80::1%eth0", "fc00::1", "ff02::1", "2001:db8::1", "3fff::1",
		"::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:10.0.0.1", "::127.0.0.1", // IPv4 inside IPv6
		"64:ff9b::7f00:1", "64:ff9b:1::1", "2002:7f00:1::", "2001:0:1::1",
	} {
		if Public(netip.MustParseAddr(addr)) {
			t.Errorf("%s is not public", addr)
		}
	}
	if Public(netip.Addr{}) {
		t.Error("the zero address is not public")
	}
}

func TestCheckURL(t *testing.T) {
	for _, ok := range []string{"https://hooks.shop.com/x?a=1", "https://hooks.shop.com:8443/x", "https://1.1.1.1/", "https://[2606:4700:4700::1111]/"} {
		if _, err := (Guard{}).CheckURL(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"", "http://hooks.shop.com/", "ftp://shop.com", "https://", "https:///x", "https:shop.com", "https://user:pw@shop.com/", "https://shop.com/#x", "https://shop.com/#",
		"https://shop.com:22/", "https://localhost/", "https://LOCALHOST./", "https://a.localhost/", "https://db.internal/", "https://intranet/",
		"https://127.0.0.1/", "https://127.1/", "https://2130706433/", "https://0x7f.1/", "https://0x7f000001/", "https://0177.0.0.1/", "https://169.254.169.254/latest/meta-data/",
		"https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[fe80::1%25eth0]/", "https://shop.com/ x", "https://shöp.com/", "https://shop.com/\r\nX: y",
		"https://shop.com/" + strings.Repeat("a", 2048),
	} {
		if _, err := (Guard{}).CheckURL(bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
	if _, err := (Guard{AllowPrivate: true}).CheckURL("http://127.0.0.1/"); err == nil {
		t.Error("http is refused even in development: the database takes https only")
	}
}

func TestSignature(t *testing.T) {
	a, err := NewSecret()
	if err != nil {
		t.Fatal(err)
	}
	b, _ := NewSecret()
	if a == b || !strings.HasPrefix(a, "whsec_") {
		t.Fatal("secrets must be random and recognisable")
	}
	at := time.Unix(1700000000, 0)
	sig, err := Sign("evt_1", at, []byte(`{"a":1}`), a, b)
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(sig, " ")
	if len(parts) != 2 {
		t.Fatalf("one signature per secret, got %q", sig)
	}
	for i, s := range []string{a, b} { // as a receiver checks it
		key, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(s, "whsec_"))
		m := hmac.New(sha256.New, key)
		m.Write([]byte(`evt_1.1700000000.{"a":1}`))
		if want := "v1," + base64.StdEncoding.EncodeToString(m.Sum(nil)); parts[i] != want {
			t.Errorf("signature %d = %s, want %s", i, parts[i], want)
		}
	}
	if _, err := Sign("x", at, nil, "whsec_"); err == nil {
		t.Error("an empty secret must not sign")
	}
}

func TestSender(t *testing.T) {
	secret, _ := NewSecret()
	var hits atomic.Int64
	var target string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		raw, _ := io.ReadAll(r.Body) // read first, or the server does not notice that the sender left
		switch r.URL.Path {
		case "/ok":
			secs, _ := strconv.ParseInt(r.Header.Get("webhook-timestamp"), 10, 64)
			want, _ := Sign("evt", time.Unix(secs, 0), raw, secret)
			if r.Header.Get("webhook-signature") != want || r.Header.Get("webhook-id") != "evt" || r.Method != http.MethodPost {
				w.WriteHeader(http.StatusBadRequest)
			}
		case "/redirect":
			http.Redirect(w, r, target+"/ok", http.StatusTemporaryRedirect)
		case "/busy":
			w.Header().Set("Retry-After", "120")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("bad\x00 \xff bytes " + strings.Repeat("é", 5000)))
		case "/slow":
			<-r.Context().Done()
		case "/drip": // an answer that never ends
			for r.Context().Err() == nil {
				if _, err := w.Write([]byte("x")); err != nil {
					return
				}
				w.(http.Flusher).Flush()
				time.Sleep(20 * time.Millisecond)
			}
		case "/headers":
			w.Header().Set("X-Big", strings.Repeat("a", 64<<10))
		}
	}))
	defer srv.Close()
	roots := x509.NewCertPool()
	roots.AddCert(srv.Certificate())
	target = srv.URL
	send := func(s *Sender, url string) Result {
		return s.Send(context.Background(), Request{URL: url, EventID: "evt", Body: []byte(`{}`), Secrets: []string{secret}})
	}
	local := NewSender(Guard{AllowPrivate: true}, 300*time.Millisecond, roots)
	if r := send(local, srv.URL+"/ok"); !r.Delivered() || r.StatusCode != 200 {
		t.Errorf("ok: %+v", r)
	}
	before := hits.Load()
	if r := send(local, srv.URL+"/redirect"); r.ErrorCode != "redirect_refused" || hits.Load() != before+1 {
		t.Errorf("a redirect must not be followed: %+v", r)
	}
	r := send(local, srv.URL+"/busy")
	if r.ErrorCode != "http_503" || r.RetryAfter != 2*time.Minute {
		t.Errorf("busy: %+v", r)
	}
	if len(r.Snippet) > 1024 || !utf8.ValidString(r.Snippet) || strings.ContainsRune(r.Snippet, 0) {
		t.Errorf("snippet is not safe to store: %d bytes", len(r.Snippet))
	}
	if r := send(local, srv.URL+"/slow"); r.ErrorCode != "timeout" || r.Duration > 3*time.Second {
		t.Errorf("slow: %+v", r)
	}
	if r := send(local, srv.URL+"/drip"); r.Duration > 3*time.Second {
		t.Errorf("an endless answer held us for %s", r.Duration)
	}
	if r := send(local, srv.URL+"/headers"); r.Delivered() {
		t.Error("oversized headers were read")
	}
	if r := send(NewSender(Guard{AllowPrivate: true}, time.Second, x509.NewCertPool()), srv.URL+"/ok"); r.ErrorCode != "tls_failed" {
		t.Errorf("an unknown certificate: %+v", r)
	}

	// The guard: a name that passed the URL check but resolves to this machine never gets a connection.
	before = hits.Load()
	guarded := NewSender(Guard{}, time.Second, roots)
	port := srv.URL[strings.LastIndex(srv.URL, ":"):]
	for _, url := range []string{srv.URL + "/ok", "https://localhost" + port + "/ok", "https://[::ffff:127.0.0.1]" + port + "/ok"} {
		if r := send(guarded, url); r.ErrorCode != "address_unusable" || r.Reason != "address_blocked" {
			t.Errorf("%s: %+v", url, r)
		}
	}
	if hits.Load() != before {
		t.Error("a blocked address was reached")
	}
}

func TestGuardControl(t *testing.T) {
	for addr, ok := range map[string]bool{"1.1.1.1:443": true, "1.1.1.1:8443": true, "[2606:4700:4700::1111]:443": true,
		"1.1.1.1:22": false, "10.0.0.1:443": false, "[::ffff:10.0.0.1]:443": false, "[fe80::1%eth0]:443": false, "nonsense": false} {
		if err := (Guard{}).control(context.Background(), "tcp", addr, nil); (err == nil) != ok {
			t.Errorf("%s: %v", addr, err)
		}
	}
}

func TestWait(t *testing.T) {
	var total time.Duration
	for i := 1; i < 12; i++ {
		base := waits[i-1]
		if d := wait(i, 0); d < base*3/4 || d > base*5/4+1 {
			t.Errorf("wait %d = %s, base %s", i, d, base)
		}
		total += base
	}
	if total < 24*time.Hour || total > 48*time.Hour {
		t.Errorf("retries span %s", total)
	}
	if wait(1, time.Hour) < time.Hour {
		t.Error("Retry-After is a lower bound")
	}
	if wait(1, 1000*time.Hour) > 12*time.Hour {
		t.Error("Retry-After is capped")
	}
}
