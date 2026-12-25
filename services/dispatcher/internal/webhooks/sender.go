package webhooks

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const (
	dialTimeout  = 5 * time.Second
	snippetBytes = 512      // of the receiver's answer kept with the attempt
	maxHeaders   = 16 << 10 // of the receiver's answer read at all
	secretPrefix = "whsec_" // Standard Webhooks
	secretBytes  = 32       //
	userAgent    = "CommerceOS-Webhooks/1"
)

// NewSecret makes a signing secret in the form a person copies: whsec_ and 32 random bytes in base64.
func NewSecret() (string, error) {
	raw := make([]byte, secretBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return secretPrefix + base64.StdEncoding.EncodeToString(raw), nil
}

// Sign returns one signature per secret over "id.timestamp.body" (INV-N-2), in the Standard Webhooks form:
// "v1,<base64 HMAC-SHA256>", separated by spaces. The timestamp is signed, so a receiver can refuse an old
// request somebody replays.
func Sign(id string, at time.Time, body []byte, secrets ...string) (string, error) {
	var out []string
	for _, s := range secrets {
		key, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(s, secretPrefix))
		if err != nil || len(key) == 0 {
			return "", errors.New("webhooks: malformed secret")
		}
		m := hmac.New(sha256.New, key)
		m.Write([]byte(id + "." + strconv.FormatInt(at.Unix(), 10) + "."))
		m.Write(body)
		out = append(out, "v1,"+base64.StdEncoding.EncodeToString(m.Sum(nil)))
	}
	return strings.Join(out, " "), nil
}

// Request is one signed attempt.
type Request struct {
	URL     string
	EventID string // the webhook-id: the same on every attempt, so the receiver can drop repeats
	Body    []byte
	Secrets []string
}

// Result is what an attempt came to.
type Result struct {
	StatusCode int    // 0: no answer
	ErrorCode  string // "" when delivered
	Reason     string // more about it, for our own log only
	Snippet    string // the start of the answer
	RetryAfter time.Duration
	Duration   time.Duration
}

// Delivered reports whether the receiver took the event.
func (r Result) Delivered() bool { return r.ErrorCode == "" }

// Sender posts webhooks.
type Sender struct {
	client  *http.Client
	timeout time.Duration
}

// NewSender builds a client that follows no redirect, uses no proxy, connects only where the guard allows
// and gives up after timeout. roots replaces the system's certificate authorities; nil keeps them.
func NewSender(g Guard, timeout time.Duration, roots *x509.CertPool) *Sender {
	return &Sender{timeout: timeout, client: &http.Client{
		// A redirect would carry a signed payload to an address nobody registered.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{
			Proxy:                  nil, // a proxy would make the connection, out of the guard's sight
			DialContext:            g.dialer().DialContext,
			TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots},
			TLSHandshakeTimeout:    dialTimeout,
			MaxResponseHeaderBytes: maxHeaders,
			DisableCompression:     true,
			ForceAttemptHTTP2:      true,
			MaxIdleConns:           100,
			MaxIdleConnsPerHost:    2,
			IdleConnTimeout:        30 * time.Second,
		}}}
}

// Send makes one attempt. It never fails: whatever went wrong is the attempt's result, as a code. The
// error's own text is dropped, because it can hold the URL.
func (s *Sender) Send(ctx context.Context, r Request) Result {
	start := time.Now()
	done := func(res Result) Result {
		res.Duration = time.Since(start)
		return res
	}
	sig, err := Sign(r.EventID, start, r.Body, r.Secrets...)
	if err != nil {
		return done(Result{ErrorCode: "secret_unusable"})
	}
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.URL, bytes.NewReader(r.Body))
	if err != nil {
		return done(Result{ErrorCode: "invalid_url"})
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("webhook-id", r.EventID)
	req.Header.Set("webhook-timestamp", strconv.FormatInt(start.Unix(), 10))
	req.Header.Set("webhook-signature", sig)
	res, err := s.client.Do(req)
	if err != nil {
		code := classify(err)
		if code == "address_blocked" || code == "dns_failed" {
			// Told apart, the two would let anybody ask which names exist in our network. Our log may know.
			return done(Result{ErrorCode: "address_unusable", Reason: code})
		}
		return done(Result{ErrorCode: code})
	}
	defer res.Body.Close()
	// Only the start is read, and the deadline covers it: a receiver cannot keep us with an endless answer.
	raw, _ := io.ReadAll(io.LimitReader(res.Body, snippetBytes))
	out := Result{StatusCode: res.StatusCode, Snippet: snippet(raw)}
	switch {
	case res.StatusCode >= 200 && res.StatusCode <= 299:
	case res.StatusCode >= 300 && res.StatusCode <= 399:
		out.ErrorCode = "redirect_refused"
	default:
		out.ErrorCode = "http_" + strconv.Itoa(res.StatusCode)
		out.RetryAfter = retryAfter(res.Header.Get("Retry-After"), start)
	}
	return done(out)
}

// retryAfter reads the header in both of its forms, seconds and a date. 0: none, or nothing usable.
func retryAfter(v string, now time.Time) time.Duration {
	d := time.Duration(0)
	if n, err := strconv.Atoi(v); err == nil {
		d = time.Duration(min(max(n, 0), 86400)) * time.Second
	} else if at, err := http.ParseTime(v); err == nil {
		d = at.Sub(now)
	}
	return min(max(d, 0), 24*time.Hour)
}

func classify(err error) string {
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var record tls.RecordHeaderError
	var alert tls.AlertError
	var timeout net.Error
	switch {
	case errors.Is(err, ErrBlocked):
		return "address_blocked"
	case errors.As(err, &dns):
		return "dns_failed"
	case errors.As(err, &cert), errors.As(err, &record), errors.As(err, &alert):
		return "tls_failed"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &timeout) && timeout.Timeout():
		return "timeout"
	}
	return "connection_failed"
}

// snippet makes a receiver's answer safe to store and show: text without control characters.
func snippet(raw []byte) string {
	return strings.Map(func(r rune) rune {
		if r == unicode.ReplacementChar || unicode.IsControl(r) {
			return ' '
		}
		return r
	}, strings.ToValidUTF8(string(raw), " "))
}
