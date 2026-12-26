// Package config reads the inventory service's settings from the environment (twelve-factor). Secrets
// come from the environment only and are never logged.
package config

import (
	"crypto/subtle"
	"errors"
	"os"
	"strings"
	"time"
)

// Config is the inventory service's configuration.
type Config struct {
	HTTPAddr         string
	DatabaseURL      string   // login role in app_rw
	MaintDatabaseURL string   // login role in svc_maintenance: outbox relay and the expiry sweeper
	KafkaBrokers     []string // empty disables the relay and the catalog replica's consumer
	GatewayToken     string   // console and storefront routes: the edge's shared token
	ServiceToken     string   // internal routes: checkout, orders, fulfilment [OPEN: per-service credentials, mTLS]
	SweepInterval    time.Duration
	Hold             time.Duration // a checkout hold's default length
}

// FromEnv reads and validates the configuration from the process environment.
func FromEnv() (Config, error) { return Load(os.Getenv) }

// Load reads and validates the configuration from getenv.
func Load(getenv func(string) string) (Config, error) {
	get := func(key, fallback string) string {
		if v := getenv(key); v != "" {
			return v
		}
		return fallback
	}
	c := Config{
		DatabaseURL:      getenv("INVENTORY_DATABASE_URL"),
		MaintDatabaseURL: getenv("INVENTORY_MAINT_DATABASE_URL"),
		GatewayToken:     getenv("INVENTORY_GATEWAY_TOKEN"),
		ServiceToken:     getenv("INVENTORY_SERVICE_TOKEN"),
	}
	var errs []error
	if c.DatabaseURL == "" {
		errs = append(errs, errors.New("INVENTORY_DATABASE_URL is required"))
	}
	if c.MaintDatabaseURL == "" {
		errs = append(errs, errors.New("INVENTORY_MAINT_DATABASE_URL is required"))
	}
	for _, b := range strings.Split(getenv("INVENTORY_KAFKA_BROKERS"), ",") {
		if b = strings.TrimSpace(b); b != "" {
			c.KafkaBrokers = append(c.KafkaBrokers, b)
		}
	}
	insecure := getenv("INVENTORY_INSECURE_NO_TOKENS") == "true"
	switch env := getenv("INVENTORY_ENV"); {
	case insecure && env != "development" && env != "test":
		// Without the tokens anyone who reaches the port can claim any identity or service.
		errs = append(errs, errors.New("INVENTORY_INSECURE_NO_TOKENS needs INVENTORY_ENV=development or test"))
	case insecure:
		c.GatewayToken, c.ServiceToken = "", ""
	default:
		if !strong(c.GatewayToken) {
			errs = append(errs, errors.New("INVENTORY_GATEWAY_TOKEN must be at least 32 characters with at least 10 distinct"))
		}
		if !strong(c.ServiceToken) {
			errs = append(errs, errors.New("INVENTORY_SERVICE_TOKEN must be at least 32 characters with at least 10 distinct"))
		}
		if c.GatewayToken != "" && subtle.ConstantTimeCompare([]byte(c.GatewayToken), []byte(c.ServiceToken)) == 1 {
			// The edge's token would otherwise also open the internal routes.
			errs = append(errs, errors.New("INVENTORY_SERVICE_TOKEN must differ from INVENTORY_GATEWAY_TOKEN"))
		}
	}
	// Without tokens, listen on loopback unless told otherwise.
	defaultAddr := ":8080"
	if insecure {
		defaultAddr = "127.0.0.1:8080"
	}
	c.HTTPAddr = get("INVENTORY_HTTP_ADDR", defaultAddr)
	var err error
	if c.SweepInterval, err = time.ParseDuration(get("INVENTORY_SWEEP_INTERVAL", "5s")); err != nil || c.SweepInterval < time.Second {
		errs = append(errs, errors.New("INVENTORY_SWEEP_INTERVAL must be a duration of at least 1s"))
	}
	if c.Hold, err = time.ParseDuration(get("INVENTORY_CHECKOUT_HOLD", "15m")); err != nil ||
		c.Hold < time.Minute || c.Hold > time.Hour {
		errs = append(errs, errors.New("INVENTORY_CHECKOUT_HOLD must be a duration from 1m to 1h"))
	}
	return c, errors.Join(errs...)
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
