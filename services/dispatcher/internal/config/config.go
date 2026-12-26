// Package config reads the dispatcher's settings (twelve-factor). The defaults send no message to anybody:
// messages go to the sandbox until an SMTP server is named.
package config

import (
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/seal"
)

// SMTP is the mail server messages go through.
type SMTP struct {
	Addr               string // host:port
	Username, Password string // empty: no authentication
	From               string // the envelope and header sender
	Plain              bool   // no TLS: a fake server on this machine
}

// Config is the dispatcher's configuration.
type Config struct {
	HTTPAddr         string
	DatabaseURL      string   // login role in app_rw
	MaintDatabaseURL string   // login role in svc_maintenance: the workers' lookups and the outbox relay
	KafkaBrokers     []string // empty: no consumer and no relay
	GatewayToken     string   // console routes
	OrdersURL        string   // orders' internal API: the order and its contact at send time
	OrdersToken      string
	PlatformURL      string // platform's internal API: the address and the link of a letter about an account
	PlatformToken    string
	SecretKeys       seal.Keys // seals webhook secrets, the current key first
	AddressKey       []byte    // HMAC key for recipient addresses (suppression list)
	SMTP             *SMTP     // nil: the sandbox, which sends nothing
	Locale           string    // the locale messages are sent in [OPEN: per merchant and shopper]
	WebhookTimeout   time.Duration
	DisableAfter     time.Duration // an endpoint that failed for this long is disabled
	MaxEventAge      time.Duration // an older event is consumed and announced to nobody
	WorkInterval     time.Duration
	// AllowPrivate lets webhooks reach private addresses and any port. Development and test only.
	AllowPrivate bool
}

// FromEnv reads and validates the configuration from the process environment.
func FromEnv() (Config, error) { return Load(os.Getenv) }

var localeRE = regexp.MustCompile(`^[a-z]{2}(-[A-Z]{2})?$`)

// Load reads and validates the configuration. Its errors name settings, never values.
func Load(getenv func(string) string) (Config, error) {
	get := func(key, fallback string) string {
		if v := getenv("DISPATCHER_" + key); v != "" {
			return v
		}
		return fallback
	}
	c := Config{
		DatabaseURL:      get("DATABASE_URL", ""),
		MaintDatabaseURL: get("MAINT_DATABASE_URL", ""),
		GatewayToken:     get("GATEWAY_TOKEN", ""),
		OrdersURL:        strings.TrimRight(get("ORDERS_URL", ""), "/"),
		OrdersToken:      get("ORDERS_TOKEN", ""),
		PlatformURL:      strings.TrimRight(get("PLATFORM_URL", ""), "/"),
		PlatformToken:    get("PLATFORM_TOKEN", ""),
		Locale:           get("LOCALE", "en"),
	}
	var errs []error
	fail := func(format string, args ...any) { errs = append(errs, fmt.Errorf("DISPATCHER_"+format, args...)) }
	env := get("ENV", "")
	local := env == "development" || env == "test"
	if c.DatabaseURL == "" {
		fail("DATABASE_URL is required")
	}
	if c.MaintDatabaseURL == "" {
		fail("MAINT_DATABASE_URL is required")
	}
	for _, b := range strings.Split(get("KAFKA_BROKERS", ""), ",") {
		if b = strings.TrimSpace(b); b != "" {
			c.KafkaBrokers = append(c.KafkaBrokers, b)
		}
	}
	insecure := get("INSECURE_NO_TOKENS", "") == "true"
	switch {
	case insecure && !local:
		fail("INSECURE_NO_TOKENS needs DISPATCHER_ENV=development or test")
	case insecure:
		c.GatewayToken, c.OrdersToken = "", "" // platform asks for its token everywhere
	default:
		if !strong(c.GatewayToken) {
			fail("GATEWAY_TOKEN must be at least 32 characters with at least 10 distinct")
		}
		if !strong(c.OrdersToken) {
			fail("ORDERS_TOKEN must be at least 32 characters with at least 10 distinct")
		}
		if !strong(c.PlatformToken) {
			fail("PLATFORM_TOKEN must be at least 32 characters with at least 10 distinct")
		}
		same := func(a, b string) bool { return a != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }
		if same(c.GatewayToken, c.OrdersToken) || same(c.GatewayToken, c.PlatformToken) || same(c.OrdersToken, c.PlatformToken) {
			fail("GATEWAY_TOKEN, DISPATCHER_ORDERS_TOKEN and DISPATCHER_PLATFORM_TOKEN must differ")
		}
	}
	if !plainURL(c.OrdersURL) {
		fail("ORDERS_URL must be an http(s) URL without credentials, query or fragment")
	}
	if !plainURL(c.PlatformURL) {
		fail("PLATFORM_URL must be an http(s) URL without credentials, query or fragment")
	}
	var err error
	if c.SecretKeys, err = seal.Parse(get("SECRET_KEYS", "")); err != nil {
		fail("SECRET_KEYS: %w", err)
	}
	if c.AddressKey, err = base64.StdEncoding.DecodeString(get("ADDRESS_KEY", "")); err != nil || len(c.AddressKey) != 32 {
		fail("ADDRESS_KEY must be 32 random bytes in base64")
	}
	if !localeRE.MatchString(c.Locale) {
		fail("LOCALE must look like en or en-GB")
	}
	switch get("EMAIL_PROVIDER", "sandbox") {
	case "sandbox":
	case "smtp":
		s := &SMTP{Addr: get("SMTP_ADDR", ""), Username: get("SMTP_USERNAME", ""), Password: get("SMTP_PASSWORD", ""),
			From: get("SMTP_FROM", ""), Plain: get("SMTP_PLAIN", "") == "true"}
		host, port, err := net.SplitHostPort(s.Addr)
		if err != nil || host == "" || port == "" {
			fail("SMTP_ADDR must be host:port")
		}
		if a, err := mail.ParseAddress(s.From); err != nil || a.Address != s.From {
			fail("SMTP_FROM must be one plain email address")
		}
		if (s.Username == "") != (s.Password == "") {
			fail("SMTP_USERNAME and DISPATCHER_SMTP_PASSWORD go together")
		}
		if s.Plain && !local {
			fail("SMTP_PLAIN needs DISPATCHER_ENV=development or test")
		}
		c.SMTP = s
	default:
		fail("EMAIL_PROVIDER must be sandbox or smtp")
	}
	if c.AllowPrivate = get("WEBHOOK_ALLOW_PRIVATE", "") == "true"; c.AllowPrivate && !local {
		fail("WEBHOOK_ALLOW_PRIVATE needs DISPATCHER_ENV=development or test")
	}
	duration := func(key, fallback string, low, high time.Duration) time.Duration {
		d, err := time.ParseDuration(get(key, fallback))
		if err != nil || d < low || d > high {
			fail("%s must be a duration from %s to %s", key, low, high)
		}
		return d
	}
	c.WebhookTimeout = duration("WEBHOOK_TIMEOUT", "10s", 100*time.Millisecond, 30*time.Second)
	c.DisableAfter = duration("WEBHOOK_DISABLE_AFTER", "72h", time.Hour, 30*24*time.Hour)
	// The database keeps partitions from last month on, so an event may be at most about a month old.
	c.MaxEventAge = duration("MAX_EVENT_AGE", "72h", time.Hour, 28*24*time.Hour)
	c.WorkInterval = duration("WORK_INTERVAL", "1s", 50*time.Millisecond, time.Minute)
	addr := ":8080"
	if insecure {
		addr = "127.0.0.1:8080"
	}
	c.HTTPAddr = get("HTTP_ADDR", addr)
	return c, errors.Join(errs...)
}

func plainURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && u.User == nil &&
		u.RawQuery == "" && u.Fragment == ""
}

// strong accepts printable tokens of at least 32 bytes with at least 10 distinct bytes, which refuses
// placeholders such as a repeated character or "changeme" padded out, and accepts random hex.
func strong(t string) bool {
	if len(t) < 32 || len(t) > 512 {
		return false
	}
	distinct := map[byte]bool{}
	for i := 0; i < len(t); i++ {
		if t[i] < 0x21 || t[i] > 0x7e {
			return false
		}
		distinct[t[i]] = true
	}
	return len(distinct) >= 10
}
