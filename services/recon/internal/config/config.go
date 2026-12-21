// Package config reads the recon service's settings from the environment (twelve-factor). Secrets
// come from the environment only and are never logged.
package config

import (
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config is the recon service's configuration.
type Config struct {
	HTTPAddr          string
	DatabaseURL       string   // login role in app_rw
	MaintDatabaseURL  string   // login role in svc_maintenance: run queue and outbox relay
	KafkaBrokers      []string // empty disables the consumer and the relay
	ObjectDir         string   // shared with ingestion: snapshots are read from it
	GatewayToken      string
	Workers           int
	Lease             time.Duration
	Debounce, MaxWait time.Duration
	PodName           string
}

// FromEnv reads and validates the configuration.
func FromEnv() (Config, error) {
	c := Config{
		HTTPAddr:         get("RECON_HTTP_ADDR", ":8080"),
		DatabaseURL:      os.Getenv("RECON_DATABASE_URL"),
		MaintDatabaseURL: os.Getenv("RECON_MAINT_DATABASE_URL"),
		ObjectDir:        os.Getenv("RECON_OBJECT_DIR"),
		GatewayToken:     os.Getenv("RECON_GATEWAY_TOKEN"),
		PodName:          get("HOSTNAME", "recon"),
	}
	var errs []error
	for k, v := range map[string]string{"RECON_DATABASE_URL": c.DatabaseURL, "RECON_MAINT_DATABASE_URL": c.MaintDatabaseURL,
		"RECON_OBJECT_DIR": c.ObjectDir} {
		if v == "" {
			errs = append(errs, errors.New(k+" is required"))
		}
	}
	if b := os.Getenv("RECON_KAFKA_BROKERS"); b != "" {
		c.KafkaBrokers = strings.Split(b, ",")
	}
	if c.GatewayToken == "" && os.Getenv("RECON_INSECURE_NO_GATEWAY_TOKEN") != "true" {
		errs = append(errs, errors.New("RECON_GATEWAY_TOKEN is required "+
			"(RECON_INSECURE_NO_GATEWAY_TOKEN=true disables the check for local development only)"))
	}
	var err error
	durations := []struct {
		key, def string
		dst      *time.Duration
	}{{"RECON_RUN_LEASE", "60s", &c.Lease}, {"RECON_DEBOUNCE", "60s", &c.Debounce}, {"RECON_MAX_WAIT", "10m", &c.MaxWait}}
	for _, d := range durations {
		if *d.dst, err = time.ParseDuration(get(d.key, d.def)); err != nil || *d.dst < 0 {
			errs = append(errs, errors.New(d.key+" must be a non-negative duration"))
		}
	}
	if n, err := strconv.Atoi(get("RECON_WORKERS", "2")); err != nil || n < 1 || n > 64 {
		errs = append(errs, errors.New("RECON_WORKERS must be 1 to 64"))
	} else {
		c.Workers = n
	}
	if c.Lease < 3*time.Second {
		errs = append(errs, errors.New("RECON_RUN_LEASE must be at least 3s"))
	}
	return c, errors.Join(errs...)
}

func get(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
