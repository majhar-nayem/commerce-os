package events

import (
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	ingestionv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/ingestion/v1"
)

func TestEventWrapsThePayloadKeyedByMerchant(t *testing.T) {
	m := Meta{TenantID: "t", MerchantID: "m-1", CorrelationID: "c", CausationID: "imp-1",
		OccurredAt: time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC)}
	ev, err := Event(m, TopicImports, TypeImportFailed, &ingestionv1.ImportFailed{ImportId: "imp-1", FailureCode: "header_mismatch"})
	if err != nil {
		t.Fatal(err)
	}
	if ev.Topic != TopicImports || ev.PartitionKey != "m-1" || ev.EventType != TypeImportFailed {
		t.Fatalf("event = %+v", ev)
	}
	var env eventsv1.Envelope
	if err := proto.Unmarshal(ev.Payload, &env); err != nil {
		t.Fatal(err)
	}
	if env.GetPartitionKey() != "m-1" || env.GetSource() != "ingestion" || env.GetSchemaVersion() != 1 ||
		env.GetCausationId() != "imp-1" || env.GetId() == "" || !env.GetOccurredAt().AsTime().Equal(m.OccurredAt) {
		t.Fatalf("envelope = %v", &env)
	}
	var data ingestionv1.ImportFailed
	if err := proto.Unmarshal(env.GetData(), &data); err != nil || data.GetFailureCode() != "header_mismatch" {
		t.Fatalf("data = %v, %v", &data, err)
	}
}

func TestSourceKindCoversEveryProfileKind(t *testing.T) {
	for _, k := range []string{"orders", "provider_transactions", "payouts", "bank_statement"} {
		if SourceKind(k) == ingestionv1.SourceKind_SOURCE_KIND_UNSPECIFIED {
			t.Errorf("%s maps to unspecified", k)
		}
	}
}
