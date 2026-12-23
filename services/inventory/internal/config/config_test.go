package config

import (
	"strings"
	"testing"
	"time"
)

const (
	gateway = "gw-0123456789abcdefghijklmnopqrstuv"
	service = "svc-ZYXWVUTSRQPONMLKJIHGFEDCBA98765"
)

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func base() map[string]string {
	return map[string]string{
		"INVENTORY_DATABASE_URL":       "postgres://app@db/inventory",
		"INVENTORY_MAINT_DATABASE_URL": "postgres://maint@db/inventory",
		"INVENTORY_GATEWAY_TOKEN":      gateway,
		"INVENTORY_SERVICE_TOKEN":      service,
	}
}

func TestDefaults(t *testing.T) {
	c, err := Load(env(base()))
	if err != nil {
		t.Fatal(err)
	}
	if c.HTTPAddr != ":8080" || c.SweepInterval != 5*time.Second || c.Hold != 15*time.Minute || len(c.KafkaBrokers) != 0 {
		t.Fatalf("defaults: %+v", c)
	}
}

func TestRefusals(t *testing.T) {
	cases := map[string]struct {
		set  map[string]string
		want string
	}{
		"no database":         {map[string]string{"INVENTORY_DATABASE_URL": ""}, "INVENTORY_DATABASE_URL"},
		"short gateway token": {map[string]string{"INVENTORY_GATEWAY_TOKEN": "short"}, "INVENTORY_GATEWAY_TOKEN"},
		"placeholder token":   {map[string]string{"INVENTORY_SERVICE_TOKEN": strings.Repeat("ab", 20)}, "INVENTORY_SERVICE_TOKEN"},
		"shared token":        {map[string]string{"INVENTORY_SERVICE_TOKEN": gateway}, "must differ"},
		"insecure in prod":    {map[string]string{"INVENTORY_INSECURE_NO_TOKENS": "true", "INVENTORY_ENV": "production"}, "development or test"},
		"hold too long":       {map[string]string{"INVENTORY_CHECKOUT_HOLD": "2h"}, "INVENTORY_CHECKOUT_HOLD"},
		"sweep too fast":      {map[string]string{"INVENTORY_SWEEP_INTERVAL": "10ms"}, "INVENTORY_SWEEP_INTERVAL"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			m := base()
			for k, v := range tc.set {
				m[k] = v
			}
			if _, err := Load(env(m)); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want an error naming %q", err, tc.want)
			}
		})
	}
}

func TestInsecureDevelopment(t *testing.T) {
	m := base()
	m["INVENTORY_INSECURE_NO_TOKENS"], m["INVENTORY_ENV"] = "true", "development"
	m["INVENTORY_KAFKA_BROKERS"] = " kafka-1:9092, ,kafka-2:9092"
	c, err := Load(env(m))
	if err != nil {
		t.Fatal(err)
	}
	if c.GatewayToken != "" || c.ServiceToken != "" {
		t.Fatal("insecure mode must drop both tokens")
	}
	if c.HTTPAddr != "127.0.0.1:8080" {
		t.Fatalf("insecure mode listens on loopback by default, got %q", c.HTTPAddr)
	}
	if len(c.KafkaBrokers) != 2 {
		t.Fatalf("brokers: %v", c.KafkaBrokers)
	}
}
