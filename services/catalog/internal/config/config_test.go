package config

import (
	"strings"
	"testing"
	"time"
)

func env(kv map[string]string) func(string) string {
	return func(k string) string { return kv[k] }
}

func base() map[string]string {
	return map[string]string{
		"CATALOG_DATABASE_URL":       "postgres://app@db/catalog",
		"CATALOG_MAINT_DATABASE_URL": "postgres://maint@db/catalog",
		"CATALOG_OPENSEARCH_URL":     "http://search:9200/",
		"CATALOG_KAFKA_BROKERS":      "k1:9092, k2:9092,",
		"CATALOG_GATEWAY_TOKEN":      strings.Repeat("t", 32),
	}
}

func TestLoadDefaults(t *testing.T) {
	c, err := Load(env(base()))
	if err != nil {
		t.Fatal(err)
	}
	if c.Mode != ModeAll || !c.RunsAPI() || !c.RunsIndexer() || c.HTTPAddr != ":8080" ||
		c.ScheduleInterval != 15*time.Second || c.OpenSearchURL != "http://search:9200" || len(c.KafkaBrokers) != 2 {
		t.Fatalf("config: %+v", c)
	}
}

func TestLoadRefusesUnsafeOrIncompleteSettings(t *testing.T) {
	cases := map[string]map[string]string{
		"short token":            {"CATALOG_GATEWAY_TOKEN": "short"},
		"insecure in production": {"CATALOG_GATEWAY_TOKEN": "", "CATALOG_INSECURE_NO_GATEWAY_TOKEN": "true", "CATALOG_ENV": "production"},
		"unknown mode":           {"CATALOG_MODE": "both"},
		"no database":            {"CATALOG_DATABASE_URL": ""},
		"indexer without search": {"CATALOG_OPENSEARCH_URL": ""},
		"search not http":        {"CATALOG_OPENSEARCH_URL": "file:///etc/passwd"},
		"interval too short":     {"CATALOG_SCHEDULE_INTERVAL": "10ms"},
	}
	for name, change := range cases {
		kv := base()
		for k, v := range change {
			kv[k] = v
		}
		if _, err := Load(env(kv)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestIndexerModeNeedsNoToken(t *testing.T) {
	kv := base()
	kv["CATALOG_MODE"], kv["CATALOG_GATEWAY_TOKEN"] = "indexer", ""
	c, err := Load(env(kv))
	if err != nil || c.RunsAPI() || !c.RunsIndexer() {
		t.Fatalf("%+v %v", c, err)
	}
	kv["CATALOG_KAFKA_BROKERS"] = ""
	if _, err := Load(env(kv)); err == nil {
		t.Fatal("an indexer without brokers has nothing to do")
	}
	for _, name := range []string{"CATALOG_DATABASE_URL", "CATALOG_MAINT_DATABASE_URL"} {
		kv := base()
		kv["CATALOG_MODE"], kv[name] = "indexer", ""
		if _, err := Load(env(kv)); err == nil {
			t.Errorf("the indexer keeps prices and stock in the database: %s", name)
		}
	}
}

func TestInsecureDevelopmentDropsTheToken(t *testing.T) {
	kv := base()
	kv["CATALOG_INSECURE_NO_GATEWAY_TOKEN"], kv["CATALOG_ENV"], kv["CATALOG_GATEWAY_TOKEN"] = "true", "development", "x"
	c, err := Load(env(kv))
	if err != nil || c.GatewayToken != "" {
		t.Fatalf("%+v %v", c, err)
	}
}
