package carrier

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"
)

func TestSandboxLabel(t *testing.T) {
	ctx, a := context.Background(), Account{ID: "acc", Mode: "sandbox"}
	r := LabelRequest{ShipmentID: "s1", OrderNumber: "1001", Service: "standard", To: Address{Name: "Test Person", Line1: "1 Example Road", PostalCode: "1207"}}
	first, err := Sandbox{}.CreateLabel(ctx, a, r)
	if err != nil {
		t.Fatal(err)
	}
	if again, _ := (Sandbox{}).CreateLabel(ctx, a, r); !reflect.DeepEqual(first, again) {
		t.Error("a repeat did not get the first label")
	}
	r.ShipmentID = "s2"
	if other, _ := (Sandbox{}).CreateLabel(ctx, a, r); other.TrackingNumber == first.TrackingNumber {
		t.Error("two parcels share a tracking number")
	}
	r.To.PostalCode = "00000"
	var no *Refused
	if _, err := (Sandbox{}).CreateLabel(ctx, a, r); !errors.As(err, &no) || no.Code != "address_not_found" {
		t.Errorf("got %v", err)
	}
}

func TestSandboxWebhook(t *testing.T) {
	const secret = "sandbox-webhook-secret"
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	body := []byte(`{"id":"e1","type":"tracking","tracking_number":"SBX0001","status":"EXCEPTION","reason_code":"address_problem","occurred_at":"2026-12-25T11:00:00Z","description":"left with Test Person"}`)
	e, err := Sandbox{}.VerifyWebhook(secret, body, Sign(secret, body, now), now)
	want := Event{ID: "e1", Type: "tracking", TrackingNumber: "SBX0001", Status: "EXCEPTION", Mapped: "exception", ReasonCode: "address_problem",
		OccurredAt: time.Date(2026, 12, 25, 11, 0, 0, 0, time.UTC)}
	if err != nil || e != want {
		t.Fatalf("got %+v %v", e, err)
	}
	for name, sig := range map[string]string{
		"none": "", "junk": "t=x,v1=y", "another secret": Sign("other", body, now), "another body": Sign(secret, []byte("{}"), now),
		"too old": Sign(secret, body, now.Add(-6*time.Minute)), "from the future": Sign(secret, body, now.Add(6*time.Minute)),
	} {
		if _, err := (Sandbox{}).VerifyWebhook(secret, body, sig, now); !errors.Is(err, ErrSignature) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := (Sandbox{}).VerifyWebhook("", body, Sign("", body, now), now); !errors.Is(err, ErrSignature) {
		t.Error("an empty secret verified a webhook")
	}
	for _, b := range []string{`{}`, `[]`, `{"id":"unverified:1","type":"tracking","tracking_number":"SBX0001","status":"DELIVERED","occurred_at":"2026-12-25T11:00:00Z"}`,
		`{"id":"e","type":"tracking","tracking_number":"SBX0001","status":"DELIVERED","occurred_at":"2027-12-25T11:00:00Z"}`} {
		if _, err := (Sandbox{}).VerifyWebhook(secret, []byte(b), Sign(secret, []byte(b), now), now); !errors.Is(err, ErrPayload) {
			t.Errorf("%s: %v", b, err)
		}
	}
}
