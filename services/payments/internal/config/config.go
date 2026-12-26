// Package config reads the payments service's settings (twelve-factor). Provider credentials come from
// one mounted file, never from the database, and are never logged.
package config

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/payments/internal/provider"
)

// Account is one provider account this service may move money on. It is the only place in CommerceOS a
// write-scoped provider key exists (ADR-003).
type Account struct {
	TenantID      string `json:"tenant_id"`
	MerchantID    string `json:"merchant_id"`
	AccountID     string `json:"account_id"` // replica_provider_accounts.id
	Provider      string `json:"provider"`   // "stripe"
	SecretKey     string `json:"secret_key"`
	WebhookSecret string `json:"webhook_secret"`
	// CaptureMethod is "automatic" (capture when the shopper pays) or "manual" (authorise, then capture as
	// parcels ship, S7) [OPEN: a merchant setting owned by platform].
	CaptureMethod string `json:"capture_method"`
}

// Live reports whether the key moves real money.
func (a Account) Live() bool {
	return !strings.HasPrefix(a.SecretKey, "sk_test_") && !strings.HasPrefix(a.SecretKey, "rk_test_")
}

// Config is the payments service's configuration.
type Config struct {
	HTTPAddr         string   // health and internal routes: never exposed
	WebhookAddr      string   // the provider's webhooks: the only port the ingress publishes
	DatabaseURL      string   // login role in app_rw
	MaintDatabaseURL string   // login role in svc_maintenance: outbox relay and the workers' lookups
	KafkaBrokers     []string // empty disables the relay and the command consumer
	ServiceToken     string   // internal routes [OPEN: per-service credentials, mTLS]
	CheckoutURL      string   // checkout's internal API (S9)
	CheckoutToken    string
	StripeURL        string
	Accounts         []Account
	WebhookDir       string        // raw webhook bodies [OPEN: S3 adapter in libs/go/objectstore]
	ProviderTimeout  time.Duration // one provider call; checkout waits 5s for the whole request
	WorkInterval     time.Duration
}

// FromEnv reads and validates the configuration from the process environment.
func FromEnv() (Config, error) { return Load(os.Getenv, os.ReadFile) }

// Load reads and validates the configuration.
func Load(getenv func(string) string, readFile func(string) ([]byte, error)) (Config, error) {
	get := func(key, fallback string) string {
		if v := getenv(key); v != "" {
			return v
		}
		return fallback
	}
	c := Config{
		DatabaseURL:      getenv("PAYMENTS_DATABASE_URL"),
		MaintDatabaseURL: getenv("PAYMENTS_MAINT_DATABASE_URL"),
		ServiceToken:     getenv("PAYMENTS_SERVICE_TOKEN"),
		CheckoutURL:      strings.TrimRight(getenv("PAYMENTS_CHECKOUT_URL"), "/"),
		CheckoutToken:    getenv("PAYMENTS_CHECKOUT_TOKEN"),
		StripeURL:        strings.TrimRight(get("PAYMENTS_STRIPE_URL", provider.StripeURL), "/"),
		WebhookDir:       get("PAYMENTS_WEBHOOK_DIR", "/var/lib/payments/webhooks"),
	}
	var errs []error
	fail := func(format string, args ...any) { errs = append(errs, fmt.Errorf(format, args...)) }
	env := getenv("PAYMENTS_ENV")
	local := env == "development" || env == "test"
	for name, v := range map[string]string{"PAYMENTS_DATABASE_URL": c.DatabaseURL, "PAYMENTS_MAINT_DATABASE_URL": c.MaintDatabaseURL} {
		if v == "" {
			fail("%s is required", name)
		}
	}
	for _, b := range strings.Split(getenv("PAYMENTS_KAFKA_BROKERS"), ",") {
		if b = strings.TrimSpace(b); b != "" {
			c.KafkaBrokers = append(c.KafkaBrokers, b)
		}
	}
	insecure := getenv("PAYMENTS_INSECURE_NO_TOKENS") == "true"
	switch {
	case insecure && !local:
		// Without the token anyone who reaches the port can refund and capture.
		fail("PAYMENTS_INSECURE_NO_TOKENS needs PAYMENTS_ENV=development or test")
	case insecure:
		c.ServiceToken, c.CheckoutToken = "", ""
	default:
		if !strong(c.ServiceToken) {
			fail("PAYMENTS_SERVICE_TOKEN must be at least 32 characters with at least 10 distinct")
		}
		if !strong(c.CheckoutToken) {
			fail("PAYMENTS_CHECKOUT_TOKEN must be at least 32 characters with at least 10 distinct")
		}
		if c.ServiceToken != "" && subtle.ConstantTimeCompare([]byte(c.ServiceToken), []byte(c.CheckoutToken)) == 1 {
			fail("PAYMENTS_CHECKOUT_TOKEN must differ from PAYMENTS_SERVICE_TOKEN")
		}
	}
	if !plainURL(c.CheckoutURL) {
		fail("PAYMENTS_CHECKOUT_URL must be an http(s) URL without credentials, query or fragment")
	}
	// The provider's key goes to this host: outside development it can only be Stripe itself.
	if c.StripeURL != provider.StripeURL && (!local || !plainURL(c.StripeURL)) {
		fail("PAYMENTS_STRIPE_URL may be changed only with PAYMENTS_ENV=development or test")
	}
	if file := getenv("PAYMENTS_ACCOUNTS_FILE"); file == "" {
		fail("PAYMENTS_ACCOUNTS_FILE is required")
	} else if raw, err := readFile(file); err != nil {
		fail("PAYMENTS_ACCOUNTS_FILE cannot be read")
	} else if c.Accounts, err = accounts(raw); err != nil {
		errs = append(errs, err)
	} else if getenv("PAYMENTS_ALLOW_LIVE") != "true" {
		for _, a := range c.Accounts {
			if a.Live() {
				fail("account %s has a live key; real money needs PAYMENTS_ALLOW_LIVE=true", a.AccountID)
			}
		}
	}
	defaultAddr, webhookAddr := ":8080", ":8081"
	if insecure {
		defaultAddr, webhookAddr = "127.0.0.1:8080", "127.0.0.1:8081"
	}
	c.HTTPAddr = get("PAYMENTS_HTTP_ADDR", defaultAddr)
	if c.WebhookAddr = get("PAYMENTS_WEBHOOK_ADDR", webhookAddr); c.WebhookAddr == c.HTTPAddr {
		fail("PAYMENTS_WEBHOOK_ADDR must differ from PAYMENTS_HTTP_ADDR")
	}
	var err error
	if c.ProviderTimeout, err = time.ParseDuration(get("PAYMENTS_PROVIDER_TIMEOUT", "4s")); err != nil ||
		c.ProviderTimeout < 100*time.Millisecond || c.ProviderTimeout > 20*time.Second {
		fail("PAYMENTS_PROVIDER_TIMEOUT must be a duration from 100ms to 20s")
	}
	if c.WorkInterval, err = time.ParseDuration(get("PAYMENTS_WORK_INTERVAL", "2s")); err != nil || c.WorkInterval < 100*time.Millisecond {
		fail("PAYMENTS_WORK_INTERVAL must be a duration of at least 100ms")
	}
	return c, errors.Join(errs...)
}

// accounts parses the credentials file. Its errors name accounts, never keys.
func accounts(raw []byte) ([]Account, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var list []Account
	if err := dec.Decode(&list); err != nil || dec.Decode(&struct{}{}) != io.EOF {
		return nil, errors.New("PAYMENTS_ACCOUNTS_FILE must hold one JSON array of accounts")
	}
	if len(list) == 0 {
		return nil, errors.New("PAYMENTS_ACCOUNTS_FILE names no account")
	}
	seen := map[string]bool{}
	for i := range list {
		a := &list[i]
		for _, id := range []*string{&a.TenantID, &a.MerchantID, &a.AccountID} {
			u, err := uuid.Parse(*id)
			if err != nil {
				return nil, fmt.Errorf("account %d: tenant_id, merchant_id and account_id must be UUIDs", i)
			}
			*id = u.String()
		}
		switch {
		case seen[a.AccountID]:
			return nil, fmt.Errorf("account %s is listed twice", a.AccountID)
		case a.Provider != "stripe":
			return nil, fmt.Errorf("account %s: provider must be stripe", a.AccountID)
		case !strings.HasPrefix(a.SecretKey, "sk_") && !strings.HasPrefix(a.SecretKey, "rk_"):
			return nil, fmt.Errorf("account %s: secret_key is not a Stripe secret or restricted key", a.AccountID)
		case !strings.HasPrefix(a.WebhookSecret, "whsec_"):
			return nil, fmt.Errorf("account %s: webhook_secret is not a Stripe webhook secret", a.AccountID)
		case a.CaptureMethod != "automatic" && a.CaptureMethod != "manual":
			return nil, fmt.Errorf("account %s: capture_method must be automatic or manual", a.AccountID)
		}
		seen[a.AccountID] = true
	}
	return list, nil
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
