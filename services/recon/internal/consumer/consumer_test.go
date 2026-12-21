package consumer

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	ingestionv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/ingestion/v1"
)

func envelope(t *testing.T, typ, source string, mutate func(*ingestionv1.ImportCommitted)) []byte {
	t.Helper()
	merchant := uuid.NewString()
	ev := &ingestionv1.ImportCommitted{ImportId: uuid.NewString(), MerchantId: merchant,
		ProviderAccountId: uuid.NewString(), SourceKind: ingestionv1.SourceKind_SOURCE_KIND_PAYOUTS, CommitSeq: 7,
		SnapshotHash: strings.Repeat("ab", 32), SnapshotUri: "snapshots/t/" + strings.Repeat("ab", 32),
		CommittedAt: timestamppb.New(time.Now())}
	if mutate != nil {
		mutate(ev)
	}
	data, err := proto.Marshal(ev)
	if err != nil {
		t.Fatal(err)
	}
	b, err := proto.Marshal(&eventsv1.Envelope{Id: uuid.NewString(), Type: typ, Source: source,
		TenantId: strings.ToUpper(uuid.NewString()), MerchantId: merchant, Data: data})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestDecodeImportCommitted(t *testing.T) {
	id, tenant, in, ok, err := Decode(envelope(t, "commerceos.ingestion.import.committed.v1", "ingestion", nil))
	if err != nil || !ok || id == "" || in.SourceKind != "payouts" || len(in.SnapshotHash) != 32 || in.CommitSeq != 7 {
		t.Fatalf("decode: %v %v %+v", err, ok, in)
	}
	if tenant != strings.ToLower(tenant) {
		t.Fatalf("tenant id must be canonical: %s", tenant)
	}
}

func TestDecodeCanonicalisesIDs(t *testing.T) {
	_, _, in, ok, err := Decode(envelope(t, "commerceos.ingestion.import.committed.v1", "ingestion", func(e *ingestionv1.ImportCommitted) {
		e.MerchantId, e.ProviderAccountId = strings.ToUpper(e.MerchantId), "{"+strings.ToUpper(e.ProviderAccountId)+"}"
		e.ImportId = strings.ReplaceAll(e.ImportId, "-", "")
	}))
	if err != nil || !ok {
		t.Fatalf("decode: %v", err)
	}
	for _, id := range []string{in.MerchantID, in.AccountID, in.ImportID} {
		if u, err := uuid.Parse(id); err != nil || u.String() != id {
			t.Errorf("not canonical: %q", id)
		}
	}
}

func TestDecodeIgnoresOtherEvents(t *testing.T) {
	if _, _, _, ok, err := Decode(envelope(t, "commerceos.ingestion.import.failed.v1", "ingestion", nil)); ok || err != nil {
		t.Fatalf("other event types are skipped quietly: %v %v", ok, err)
	}
}

func TestDecodeRefusesMalformedFacts(t *testing.T) {
	cases := map[string][]byte{
		"not protobuf":   []byte("\xff\xff\xff"),
		"wrong source":   envelope(t, "commerceos.ingestion.import.committed.v1", "orders", nil),
		"short hash":     envelope(t, "commerceos.ingestion.import.committed.v1", "ingestion", func(e *ingestionv1.ImportCommitted) { e.SnapshotHash = "ab" }),
		"no source kind": envelope(t, "commerceos.ingestion.import.committed.v1", "ingestion", func(e *ingestionv1.ImportCommitted) { e.SourceKind = 0 }),
		"zero sequence":  envelope(t, "commerceos.ingestion.import.committed.v1", "ingestion", func(e *ingestionv1.ImportCommitted) { e.CommitSeq = 0 }),
		"other merchant": envelope(t, "commerceos.ingestion.import.committed.v1", "ingestion", func(e *ingestionv1.ImportCommitted) { e.MerchantId = uuid.NewString() }),
	}
	for name, b := range cases {
		if _, _, _, _, err := Decode(b); !errors.Is(err, errMalformed) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
