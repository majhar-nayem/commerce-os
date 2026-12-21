// Package config reads the catalog service's settings from the environment (twelve-factor). Secrets
// come from the environment only and are never logged.
package config

import (
	"errors"
	"net/url"
	"os"
	"strings"
	"time"
)

// Mode selects what one process runs. The API and the indexer are separate deployments of the same
// binary (ADR-002: catalog and catalog-indexer); "all" runs both, for local use.
type Mode string

const (
	ModeAll     Mode = "all"
	ModeAPI     Mode = "api"     // HTTP API, scheduled publishing, outbox relay
	ModeIndexer Mode = "indexer" // catalog.products.v1 → OpenSearch
)

// Config is the catalog service's configuration.
type Config struct {
	Mode             Mode
	HTTPAddr         string
	DatabaseURL      string   // login role in app_rw
	MaintDatabaseURL string   // login role in svc_maintenance: outbox relay and the schedule
	KafkaBrokers     []string // empty disables the relay and the indexer's consumer
	OpenSearchURL    string   // the indexer writes it; the API searches it (search is 503 without it)
	GatewayToken     string
	ScheduleInterval time.Duration
}

// RunsAPI reports whether this process serves HTTP and publishes scheduled products.
func (c Config) RunsAPI() bool { return c.Mode == ModeAll || c.Mode == ModeAPI }

// RunsIndexer reports whether this process consumes catalog events into OpenSearch.
func (c Config) RunsIndexer() bool { return c.Mode == ModeAll || c.Mode == ModeIndexer }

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
		Mode:             Mode(get("CATALOG_MODE", string(ModeAll))),
		HTTPAddr:         get("CATALOG_HTTP_ADDR", ":8080"),
		DatabaseURL:      getenv("CATALOG_DATABASE_URL"),
		MaintDatabaseURL: getenv("CATALOG_MAINT_DATABASE_URL"),
		OpenSearchURL:    strings.TrimRight(getenv("CATALOG_OPENSEARCH_URL"), "/"),
		GatewayToken:     getenv("CATALOG_GATEWAY_TOKEN"),
	}
	var errs []error
	if c.Mode != ModeAll && c.Mode != ModeAPI && c.Mode != ModeIndexer {
		errs = append(errs, errors.New("CATALOG_MODE must be all, api or indexer"))
	}
	if c.DatabaseURL == "" && c.RunsAPI() {
		errs = append(errs, errors.New("CATALOG_DATABASE_URL is required"))
	}
	if c.MaintDatabaseURL == "" && c.RunsAPI() {
		errs = append(errs, errors.New("CATALOG_MAINT_DATABASE_URL is required"))
	}
	for _, b := range strings.Split(getenv("CATALOG_KAFKA_BROKERS"), ",") {
		if b = strings.TrimSpace(b); b != "" {
			c.KafkaBrokers = append(c.KafkaBrokers, b)
		}
	}
	if c.RunsIndexer() {
		if c.OpenSearchURL == "" {
			errs = append(errs, errors.New("CATALOG_OPENSEARCH_URL is required to run the indexer"))
		}
		if len(c.KafkaBrokers) == 0 && c.Mode == ModeIndexer {
			errs = append(errs, errors.New("CATALOG_KAFKA_BROKERS is required to run the indexer"))
		}
	}
	if c.OpenSearchURL != "" {
		if u, err := url.Parse(c.OpenSearchURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			errs = append(errs, errors.New("CATALOG_OPENSEARCH_URL must be an http(s) URL"))
		}
	}
	if c.RunsAPI() {
		insecure := getenv("CATALOG_INSECURE_NO_GATEWAY_TOKEN") == "true"
		switch env := getenv("CATALOG_ENV"); {
		case insecure && env != "development" && env != "test":
			// Without the gateway token anyone who reaches the port can claim any identity.
			errs = append(errs, errors.New("CATALOG_INSECURE_NO_GATEWAY_TOKEN needs CATALOG_ENV=development or test"))
		case !insecure && len(c.GatewayToken) < 32:
			errs = append(errs, errors.New("CATALOG_GATEWAY_TOKEN must be at least 32 characters"))
		case insecure:
			c.GatewayToken = "" // identity headers are trusted from any caller
		}
	}
	var err error
	if c.ScheduleInterval, err = time.ParseDuration(get("CATALOG_SCHEDULE_INTERVAL", "15s")); err != nil ||
		c.ScheduleInterval < time.Second {
		errs = append(errs, errors.New("CATALOG_SCHEDULE_INTERVAL must be a duration of at least 1s"))
	}
	return c, errors.Join(errs...)
}
