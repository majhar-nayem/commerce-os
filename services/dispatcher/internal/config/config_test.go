package config

import (
	"encoding/base64"
	"maps"
	"strings"
	"testing"
)

func valid() map[string]string {
	key := base64.StdEncoding.EncodeToString([]byte("synthetic-key-for-tests-32-bytes"))
	return map[string]string{
		"DATABASE_URL": "postgres://a", "MAINT_DATABASE_URL": "postgres://b", "GATEWAY_TOKEN": "synthetic-gateway-token-0123456789",
		"ORDERS_URL": "http://orders:8080", "ORDERS_TOKEN": "synthetic-orders-token-ABCDEFGHIJ", "SECRET_KEYS": "k1=" + key, "ADDRESS_KEY": key,
		"PLATFORM_URL": "http://platform:8080", "PLATFORM_TOKEN": "synthetic-platform-token-KLMNOPQRST",
	}
}

func load(m map[string]string) (Config, error) {
	return Load(func(k string) string { return m[strings.TrimPrefix(k, "DISPATCHER_")] })
}

func TestLoad(t *testing.T) {
	c, err := load(valid())
	if err != nil {
		t.Fatal(err)
	}
	if c.SMTP != nil || c.AllowPrivate || c.HTTPAddr != ":8080" {
		t.Error("the defaults must send nothing and reach nothing private")
	}
	for name, change := range map[string]map[string]string{
		"weak token":                  {"GATEWAY_TOKEN": strings.Repeat("a", 40)},
		"padded placeholder":          {"GATEWAY_TOKEN": strings.Repeat("changeme", 5)},
		"same token twice":            {"ORDERS_TOKEN": "synthetic-gateway-token-0123456789"},
		"no orders":                   {"ORDERS_URL": ""},
		"no platform":                 {"PLATFORM_URL": ""},
		"platform's token is orders'": {"PLATFORM_TOKEN": "synthetic-orders-token-ABCDEFGHIJ"},
		"short key":                   {"SECRET_KEYS": "k1=YWJj"},
		"no address key":              {"ADDRESS_KEY": ""},
		"private in production":       {"WEBHOOK_ALLOW_PRIVATE": "true"},
		"no tokens in production":     {"INSECURE_NO_TOKENS": "true"},
		"plain SMTP in production":    {"EMAIL_PROVIDER": "smtp", "SMTP_ADDR": "mail:25", "SMTP_FROM": "a@b.test", "SMTP_PLAIN": "true"},
		"SMTP without a server":       {"EMAIL_PROVIDER": "smtp", "SMTP_FROM": "a@b.test"},
		"SMTP with a name as sender":  {"EMAIL_PROVIDER": "smtp", "SMTP_ADDR": "mail:25", "SMTP_FROM": "A <a@b.test>"},
		"unknown provider":            {"EMAIL_PROVIDER": "carrier-pigeon"},
		"endless timeout":             {"WEBHOOK_TIMEOUT": "1h"},
		"events older than storage":   {"MAX_EVENT_AGE": "2000h"},
	} {
		m := valid()
		maps.Copy(m, change)
		_, err := load(m)
		if err == nil {
			t.Errorf("%s was accepted", name)
			continue
		}
		for _, secret := range []string{m["GATEWAY_TOKEN"], m["ORDERS_TOKEN"], m["PLATFORM_TOKEN"], m["ADDRESS_KEY"]} {
			if secret != "" && strings.Contains(err.Error(), secret) {
				t.Errorf("%s: the error quotes a secret", name)
			}
		}
	}
	m := valid()
	maps.Copy(m, map[string]string{"ENV": "development", "INSECURE_NO_TOKENS": "true", "GATEWAY_TOKEN": "", "ORDERS_TOKEN": "", "PLATFORM_TOKEN": "", "WEBHOOK_ALLOW_PRIVATE": "true"})
	if c, err := load(m); err != nil || c.HTTPAddr != "127.0.0.1:8080" {
		t.Errorf("development: %v %s", err, c.HTTPAddr)
	}
}
