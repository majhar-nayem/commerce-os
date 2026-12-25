// Package config reads the service's settings from the environment (twelve-factor). Secrets come
// from the environment only and are never logged.
package config

import (
	"encoding/hex"
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config is the ingestion service's configuration.
type Config struct {
	HTTPAddr         string
	DatabaseURL      string   // login role in app_rw
	RelayDatabaseURL string   // login role in svc_maintenance; empty disables the outbox relay and the commerceos connector
	KafkaBrokers     []string // required when they run
	StoreInterval    time.Duration
	ObjectDir        string
	HashKey          []byte
	MaxUploadBytes   int64
	MaxConcurrent    int
	GatewayToken     string
}

// FromEnv reads and validates the configuration.
func FromEnv() (Config, error) {
	c := Config{
		HTTPAddr:         get("INGESTION_HTTP_ADDR", ":8080"),
		DatabaseURL:      os.Getenv("INGESTION_DATABASE_URL"),
		RelayDatabaseURL: os.Getenv("INGESTION_RELAY_DATABASE_URL"),
		ObjectDir:        os.Getenv("INGESTION_OBJECT_DIR"),
		GatewayToken:     os.Getenv("INGESTION_GATEWAY_TOKEN"),
	}
	var errs []error
	if c.DatabaseURL == "" {
		errs = append(errs, errors.New("INGESTION_DATABASE_URL is required"))
	}
	if c.ObjectDir == "" {
		errs = append(errs, errors.New("INGESTION_OBJECT_DIR is required"))
	}
	if b := os.Getenv("INGESTION_KAFKA_BROKERS"); b != "" {
		c.KafkaBrokers = strings.Split(b, ",")
	}
	if c.RelayDatabaseURL != "" && len(c.KafkaBrokers) == 0 {
		errs = append(errs, errors.New("INGESTION_KAFKA_BROKERS is required when the relay runs"))
	}
	// Fail closed: without the token any network peer could assert any tenant's identity.
	if c.GatewayToken == "" && os.Getenv("INGESTION_INSECURE_NO_GATEWAY_TOKEN") != "true" {
		errs = append(errs, errors.New("INGESTION_GATEWAY_TOKEN is required "+
			"(INGESTION_INSECURE_NO_GATEWAY_TOKEN=true disables the check for local development only)"))
	}
	key, err := hex.DecodeString(os.Getenv("INGESTION_HASH_KEY"))
	if err != nil || len(key) < 32 {
		errs = append(errs, errors.New("INGESTION_HASH_KEY must be at least 32 bytes, hex encoded"))
	}
	c.HashKey = key
	conc, err := strconv.Atoi(get("INGESTION_MAX_CONCURRENT_IMPORTS", "4"))
	if err != nil || conc < 1 {
		errs = append(errs, errors.New("INGESTION_MAX_CONCURRENT_IMPORTS must be a positive integer"))
	}
	c.MaxConcurrent = conc
	max, err := strconv.ParseInt(get("INGESTION_MAX_UPLOAD_BYTES", strconv.Itoa(256<<20)), 10, 64)
	if err != nil || max < 1 {
		errs = append(errs, errors.New("INGESTION_MAX_UPLOAD_BYTES must be a positive integer"))
	}
	c.MaxUploadBytes = max
	if c.StoreInterval, err = time.ParseDuration(get("INGESTION_STORE_INTERVAL", "30s")); err != nil || c.StoreInterval < time.Second {
		errs = append(errs, errors.New("INGESTION_STORE_INTERVAL must be a duration of at least 1s"))
	}
	return c, errors.Join(errs...)
}

func get(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
