// Package config reads the fulfilment service's settings (twelve-factor). Carrier secrets come from one
// mounted file, never from the database; no error here quotes a secret.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/majhar-nayem/commerce-os/services/fulfilment/internal/pii"
)

// Config is the fulfilment service's configuration.
type Config struct {
	HTTPAddr         string   // health, console and internal routes
	WebhookAddr      string   // the carriers' webhooks: the only port the internet may reach
	DatabaseURL      string   // login role in app_rw
	MaintDatabaseURL string   // login role in svc_maintenance: outbox relay and the workers' lookups
	KafkaBrokers     []string // empty disables the relay and the consumer
	GatewayToken     string   // console routes
	ServiceToken     string   // internal routes [OPEN: per-service credentials, mTLS]
	InventoryURL     string
	InventoryToken   string
	OrdersURL        string
	OrdersToken      string
	Sealer           *pii.Sealer // labels and webhook bodies
	Codes            *pii.Codes  // collection codes
	Secrets          Secrets     // carrier credentials and webhook secrets
	ObjectDir        string      // sealed objects [OPEN: S3 adapter in libs/go/objectstore]
	CallTimeout      time.Duration
	CarrierTimeout   time.Duration
	CollectFor       time.Duration
	WorkInterval     time.Duration
}

type secretKey struct{ tenant, merchant, ref string }

// Secrets are the carrier secrets by the merchant they were issued to and their reference.
type Secrets map[secretKey]string

// Resolve finds a secret. A reference that belongs to another merchant is as unknown as one nobody has.
func (s Secrets) Resolve(tenantID, merchantID, ref string) (string, bool) {
	v, ok := s[secretKey{tenantID, merchantID, ref}]
	return v, ok
}

// FromEnv reads and validates the configuration from the process environment.
func FromEnv() (Config, error) { return Load(os.Getenv, os.ReadFile) }

// Load reads and validates the configuration, and reports every problem at once.
func Load(getenv func(string) string, readFile func(string) ([]byte, error)) (Config, error) {
	get := func(key, fallback string) string {
		if v := getenv("FULFILMENT_" + key); v != "" {
			return v
		}
		return fallback
	}
	var errs []error
	fail := func(format string, args ...any) { errs = append(errs, fmt.Errorf("FULFILMENT_"+format, args...)) }
	c := Config{
		DatabaseURL:      get("DATABASE_URL", ""),
		MaintDatabaseURL: get("MAINT_DATABASE_URL", ""),
		GatewayToken:     get("GATEWAY_TOKEN", ""),
		ServiceToken:     get("SERVICE_TOKEN", ""),
		InventoryURL:     strings.TrimRight(get("INVENTORY_URL", ""), "/"),
		InventoryToken:   get("INVENTORY_TOKEN", ""),
		OrdersURL:        strings.TrimRight(get("ORDERS_URL", ""), "/"),
		OrdersToken:      get("ORDERS_TOKEN", ""),
		ObjectDir:        get("OBJECT_DIR", "/var/lib/fulfilment/objects"),
	}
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
	if !plainURL(c.InventoryURL) {
		fail("INVENTORY_URL must be an http(s) URL without credentials, query or fragment")
	}
	if !plainURL(c.OrdersURL) {
		fail("ORDERS_URL must be an http(s) URL without credentials, query or fragment")
	}

	env := get("ENV", "")
	insecure := get("INSECURE_NO_TOKENS", "") == "true"
	tokens := []struct {
		name  string
		value *string
	}{{"GATEWAY_TOKEN", &c.GatewayToken}, {"SERVICE_TOKEN", &c.ServiceToken}, {"INVENTORY_TOKEN", &c.InventoryToken}, {"ORDERS_TOKEN", &c.OrdersToken}}
	switch {
	case insecure && env != "development" && env != "test":
		// Without the tokens anyone who reaches the port can ship goods.
		fail("INSECURE_NO_TOKENS needs FULFILMENT_ENV=development or test")
	case insecure:
		for _, t := range tokens {
			*t.value = ""
		}
	default:
		seen := map[string]string{}
		for _, t := range tokens {
			if !strong(*t.value) {
				fail("%s must be at least 32 characters with at least 10 distinct", t.name)
			} else if other, dup := seen[*t.value]; dup {
				fail("%s must differ from FULFILMENT_%s", t.name, other)
			}
			seen[*t.value] = t.name
		}
	}

	var err error
	if c.Sealer, err = pii.NewSealer(get("PII_KEYS", "")); err != nil {
		fail("PII_KEYS: %w", err)
	}
	if c.Codes, err = pii.NewCodes(get("PICKUP_CODE_KEY", "")); err != nil {
		fail("PICKUP_CODE_KEY %w", err)
	}
	if file := get("SECRETS_FILE", ""); file == "" {
		fail("SECRETS_FILE is required")
	} else if raw, err := readFile(file); err != nil {
		fail("SECRETS_FILE cannot be read")
	} else if c.Secrets, err = secrets(raw); err != nil {
		fail("SECRETS_FILE %w", err)
	}

	httpAddr, webhookAddr := ":8080", ":8081"
	if insecure {
		httpAddr, webhookAddr = "127.0.0.1:8080", "127.0.0.1:8081"
	}
	c.HTTPAddr = get("HTTP_ADDR", httpAddr)
	if c.WebhookAddr = get("WEBHOOK_ADDR", webhookAddr); c.WebhookAddr == c.HTTPAddr {
		fail("WEBHOOK_ADDR must differ from FULFILMENT_HTTP_ADDR")
	}
	for _, d := range []struct {
		name, fallback string
		to             *time.Duration
		low, high      time.Duration
	}{
		{"CALL_TIMEOUT", "5s", &c.CallTimeout, 100 * time.Millisecond, 10 * time.Second},
		{"CARRIER_TIMEOUT", "10s", &c.CarrierTimeout, 100 * time.Millisecond, 15 * time.Second},
		{"COLLECT_FOR", "168h", &c.CollectFor, time.Hour, 60 * 24 * time.Hour},
		{"WORK_INTERVAL", "2s", &c.WorkInterval, 100 * time.Millisecond, 5 * time.Minute},
	} {
		if *d.to, err = time.ParseDuration(get(d.name, d.fallback)); err != nil || *d.to < d.low || *d.to > d.high {
			fail("%s must be a duration from %s to %s", d.name, d.low, d.high)
		}
	}
	return c, errors.Join(errs...)
}

var refRE = regexp.MustCompile(`^(vault|kms|sm)://[A-Za-z0-9/_.-]{1,200}$`)

// secrets parses the secrets file. Its errors number the entries and quote nothing.
func secrets(raw []byte) (Secrets, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var list []struct {
		TenantID   string `json:"tenant_id"`
		MerchantID string `json:"merchant_id"`
		Ref        string `json:"ref"`
		Value      string `json:"value"`
	}
	if dec.Decode(&list) != nil || dec.Decode(&struct{}{}) != io.EOF {
		return nil, errors.New("must hold one JSON array of {tenant_id, merchant_id, ref, value}")
	}
	out := Secrets{}
	for i, s := range list {
		tenant, terr := uuid.Parse(s.TenantID)
		merchant, merr := uuid.Parse(s.MerchantID)
		k := secretKey{tenant.String(), merchant.String(), s.Ref}
		_, dup := out[k]
		switch {
		case terr != nil || merr != nil:
			return nil, fmt.Errorf("entry %d: tenant_id and merchant_id must be UUIDs", i)
		case !refRE.MatchString(s.Ref):
			return nil, fmt.Errorf("entry %d: ref must be a vault://, kms:// or sm:// reference", i)
		case len(s.Value) < 16:
			return nil, fmt.Errorf("entry %d: value must have at least 16 characters", i)
		case dup:
			return nil, fmt.Errorf("entry %d: listed twice", i)
		}
		out[k] = s.Value
	}
	return out, nil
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
