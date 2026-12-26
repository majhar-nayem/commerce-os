package outbox

import (
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
)

func TestAnAuditEntryIsWhatTheWriterAccepts(t *testing.T) {
	const tenant, merchant = "0190a1b2-0000-7000-8000-000000000001", "0190a1b2-0000-7000-8000-000000000002"
	m := Meta{TenantID: tenant, MerchantID: merchant, CorrelationID: "c1"}
	ok := Audit{ActorType: "user", ActorID: "u1", Action: "run.cancelled", Subject: "run", SubjectID: "r1", ClientIP: "203.0.113.9"}
	row, err := AuditEvent("recon", m, ok)
	if err != nil || row.Topic != "platform.audit.v1" || row.PartitionKey != tenant {
		t.Fatalf("%+v %v", row, err)
	}
	var env eventsv1.Envelope
	var rec platformv1.AuditRecorded
	if err := proto.Unmarshal(row.Payload, &env); err != nil {
		t.Fatal(err)
	}
	if err := proto.Unmarshal(env.Data, &rec); err != nil {
		t.Fatal(err)
	}
	if env.Source != "recon" || env.MerchantId != merchant || env.OccurredAt.GetSeconds() == 0 || rec.Action != "recon.run.cancelled" ||
		rec.RequestId != "c1" || rec.ClientIp != "203.0.113.9" || rec.DetailsJson != "{}" {
		t.Fatalf("%+v %+v", &env, &rec)
	}

	for name, change := range map[string]func(*Audit){
		"action":  func(a *Audit) { a.Action = "Run Cancelled" },
		"subject": func(a *Audit) { a.Subject = "a run" },
		"actor":   func(a *Audit) { a.ActorID = "" },
		"robot":   func(a *Audit) { a.ActorType = "robot" },
		"id":      func(a *Audit) { a.SubjectID = strings.Repeat("x", 201) },
		"details": func(a *Audit) { a.Details = map[string]any{"x": strings.Repeat("a", 16<<10)} },
	} {
		bad := ok
		change(&bad)
		if _, err := AuditEvent("recon", m, bad); err == nil {
			t.Errorf("%s: an entry the writer would skip was sent", name)
		}
	}
	for name, bad := range map[string]Meta{
		"tenant":   {TenantID: strings.ToUpper(tenant)},
		"merchant": {TenantID: tenant, MerchantID: "m1"},
		"request":  {TenantID: tenant, CorrelationID: strings.Repeat("x", 201)},
	} {
		if _, err := AuditEvent("recon", bad, ok); err == nil {
			t.Errorf("%s: an entry the writer would skip was sent", name)
		}
	}
	for in, want := range map[string]string{"2001:db8::1": "2001:db8::1", "fe80::1%en0": "", "unknown": "", "": ""} {
		if got := AuditIP(in); got != want {
			t.Errorf("AuditIP(%q) = %q, want %q", in, got, want)
		}
	}
}
