package config

import (
	"encoding/base64"
	"errors"
	"maps"
	"strings"
	"testing"
)

const tenant, merchant = "00000000-0000-7000-8000-00000000000a", "00000000-0000-7000-8000-0000000000a1"

func key(seed byte) string {
	k := make([]byte, 32)
	for i := range k {
		k[i] = seed + byte(i)*7
	}
	return base64.StdEncoding.EncodeToString(k)
}

const file = `[{"tenant_id":"` + tenant + `","merchant_id":"` + merchant + `","ref":"vault://carrier/sandbox","value":"synthetic-carrier-secret"}]`

func load(change map[string]string, secretsFile string) (Config, error) {
	env := map[string]string{
		"DATABASE_URL": "postgres://a", "MAINT_DATABASE_URL": "postgres://b",
		"GATEWAY_TOKEN": "gateway-token-ABCDEFGHIJKLMNOPQR", "SERVICE_TOKEN": "service-token-ABCDEFGHIJKLMNOPQR",
		"INVENTORY_URL": "http://inventory:8080/", "INVENTORY_TOKEN": "inventory-token-ABCDEFGHIJKLMNOP",
		"ORDERS_URL": "http://orders:8080", "ORDERS_TOKEN": "orders-token-ABCDEFGHIJKLMNOPQRS",
		"PII_KEYS": "k1=" + key(1), "PICKUP_CODE_KEY": key(2), "SECRETS_FILE": "/secrets.json",
	}
	maps.Copy(env, change)
	return Load(func(k string) string { return env[strings.TrimPrefix(k, "FULFILMENT_")] }, func(string) ([]byte, error) {
		if secretsFile == "" {
			return nil, errors.New("missing")
		}
		return []byte(secretsFile), nil
	})
}

func TestLoad(t *testing.T) {
	c, err := load(nil, file)
	if err != nil {
		t.Fatal(err)
	}
	if c.InventoryURL != "http://inventory:8080" || c.HTTPAddr != ":8080" || c.WebhookAddr != ":8081" || len(c.KafkaBrokers) != 0 {
		t.Errorf("got %+v", c)
	}
	if v, ok := c.Secrets.Resolve(tenant, merchant, "vault://carrier/sandbox"); !ok || v != "synthetic-carrier-secret" {
		t.Error("the merchant's own secret was not found")
	}
	if _, ok := c.Secrets.Resolve(tenant, tenant, "vault://carrier/sandbox"); ok {
		t.Error("another merchant's secret was found")
	}
}

func TestLoadRefuses(t *testing.T) {
	for want, change := range map[string]map[string]string{
		"FULFILMENT_DATABASE_URL":                {"DATABASE_URL": ""},
		"FULFILMENT_ORDERS_URL":                  {"ORDERS_URL": "http://user:pw@orders"},
		"FULFILMENT_SERVICE_TOKEN":               {"SERVICE_TOKEN": "short"},
		"must differ from":                       {"SERVICE_TOKEN": "gateway-token-ABCDEFGHIJKLMNOPQR"},
		"FULFILMENT_INSECURE_NO_TOKENS":          {"INSECURE_NO_TOKENS": "true"},
		"FULFILMENT_PII_KEYS":                    {"PII_KEYS": ""},
		"FULFILMENT_PICKUP_CODE_KEY":             {"PICKUP_CODE_KEY": "abc"},
		"FULFILMENT_COLLECT_FOR":                 {"COLLECT_FOR": "1m"},
		"WEBHOOK_ADDR must differ":               {"WEBHOOK_ADDR": ":8080"},
		"FULFILMENT_SECRETS_FILE is required":    {"SECRETS_FILE": ""},
		"FULFILMENT_CARRIER_TIMEOUT must be a d": {"CARRIER_TIMEOUT": "1h"},
	} {
		if _, err := load(change, file); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%v: %v", change, err)
		}
	}
}

func TestInsecureOnlyLocallyAndOnLoopback(t *testing.T) {
	c, err := load(map[string]string{"INSECURE_NO_TOKENS": "true", "ENV": "development"}, file)
	if err != nil || c.ServiceToken != "" || !strings.HasPrefix(c.HTTPAddr, "127.0.0.1:") || !strings.HasPrefix(c.WebhookAddr, "127.0.0.1:") {
		t.Errorf("got %q %q %v", c.HTTPAddr, c.WebhookAddr, err)
	}
}

func TestSecretsFileErrorsQuoteNothing(t *testing.T) {
	for _, bad := range []string{"", "{}", file + file, strings.Replace(file, "vault://carrier/sandbox", "pasted-secret-value", 1),
		strings.Replace(file, tenant, "synthetic-carrier-secret", 1), strings.Replace(file, `]`, `,`+file[1:], 1),
		strings.Replace(file, `"value"`, `"synthetic-carrier-secret"`, 1)} {
		_, err := load(nil, bad)
		if err == nil {
			t.Errorf("accepted %s", bad)
		} else if strings.Contains(err.Error(), "synthetic-carrier-secret") || strings.Contains(err.Error(), "pasted-secret") {
			t.Errorf("the error quotes the file: %v", err)
		}
	}
}
