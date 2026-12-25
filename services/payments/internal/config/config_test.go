package config

import (
	"strings"
	"testing"
)

const account = `{"tenant_id":"00000000-0000-7000-8000-00000000000a","merchant_id":"00000000-0000-7000-8000-0000000000a1",
 "account_id":"00000000-0000-7000-8000-0000000000d1","provider":"stripe","secret_key":"sk_test_example",
 "webhook_secret":"whsec_example","capture_method":"manual"}`

func load(set map[string]string, file string) (Config, error) {
	m := map[string]string{
		"PAYMENTS_DATABASE_URL":       "postgres://app@db/payments",
		"PAYMENTS_MAINT_DATABASE_URL": "postgres://maint@db/payments",
		"PAYMENTS_SERVICE_TOKEN":      "svc-ZYXWVUTSRQPONMLKJIHGFEDCBA98765",
		"PAYMENTS_CHECKOUT_TOKEN":     "chk-0123456789abcdefghijklmnopqrstuv",
		"PAYMENTS_CHECKOUT_URL":       "http://checkout:8080",
		"PAYMENTS_ACCOUNTS_FILE":      "/run/secrets/accounts.json",
	}
	for k, v := range set {
		m[k] = v
	}
	return Load(func(k string) string { return m[k] }, func(string) ([]byte, error) { return []byte(file), nil })
}

func TestDefaults(t *testing.T) {
	c, err := load(nil, "["+account+"]")
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Accounts) != 1 || c.Accounts[0].Live() || c.StripeURL != "https://api.stripe.com" {
		t.Fatalf("defaults: %+v", c.Accounts)
	}
}

func TestRefusals(t *testing.T) {
	live := strings.Replace(account, "sk_test_example", "sk_live_example", 1)
	cases := map[string]struct {
		set  map[string]string
		file string
		want string
	}{
		"live key by accident":       {nil, "[" + live + "]", "PAYMENTS_ALLOW_LIVE"},
		"key that is not a key":      {nil, "[" + strings.Replace(account, "sk_test_example", "pk_test_x", 1) + "]", "secret_key"},
		"no accounts":                {nil, "[]", "names no account"},
		"unknown field":              {nil, `[{"secret":"x"}]`, "JSON array"},
		"same account twice":         {nil, "[" + account + "," + account + "]", "twice"},
		"provider key sent off-site": {map[string]string{"PAYMENTS_STRIPE_URL": "https://stripe.example"}, "[" + account + "]", "PAYMENTS_STRIPE_URL"},
		"insecure in production":     {map[string]string{"PAYMENTS_INSECURE_NO_TOKENS": "true"}, "[" + account + "]", "development or test"},
		"credentials in a URL":       {map[string]string{"PAYMENTS_CHECKOUT_URL": "http://u:p@checkout"}, "[" + account + "]", "PAYMENTS_CHECKOUT_URL"},
		"one token for both":         {map[string]string{"PAYMENTS_CHECKOUT_TOKEN": "svc-ZYXWVUTSRQPONMLKJIHGFEDCBA98765"}, "[" + account + "]", "must differ"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := load(tc.set, tc.file)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want an error naming %q", err, tc.want)
			}
			if strings.Contains(err.Error(), "sk_live_example") {
				t.Fatal("the error shows the key")
			}
		})
	}
	if _, err := load(map[string]string{"PAYMENTS_ALLOW_LIVE": "true"}, "["+live+"]"); err != nil {
		t.Fatalf("a live key that was allowed: %v", err)
	}
}
