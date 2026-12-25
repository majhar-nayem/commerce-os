package snapshot

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/profile"
)

const txnProfile = `{
  "format": 1, "source_kind": "provider_transactions", "delimiter": ",", "decimal_mark": ".",
  "excess_precision": "reject", "timezone": "Asia/Dhaka", "datetime_format": "iso_datetime",
  "date_format": "iso_date", "currency": {"column": "currency"},
  "columns": {"external_id": "id", "occurred_at": "created", "kind": "type", "amount": "amount",
              "fee": "fee", "net": "net", "payout_external_id": "payout", "settlement_date": "settled"},
  "negate": ["fee"], "kind_map": {"charge": "capture"}, "max_error_rate_bps": 0
}`

// Every field of a parsed record survives the JSON round trip with its content hash, so a snapshot
// reader rebuilds exactly the records ingestion stored.
func TestRoundTripKeepsContentHashes(t *testing.T) {
	def, err := profile.Parse([]byte(txnProfile))
	if err != nil {
		t.Fatal(err)
	}
	file := "id,created,type,amount,fee,net,currency,payout,settled\n" +
		"t1,2026-12-10 15:00:00,charge,1250.50,36.27,1214.23,BDT,po_1,2026-12-12\n" +
		"t2,2026-12-10 16:30:00,charge,10.00,0.29,9.71,BDT,,\n"
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	var want [][32]byte
	_, err = parse.Read(strings.NewReader(file), parse.Options{Profile: def, AccountID: "00000000-0000-7000-8000-0000000000d1",
		HashKey: []byte("k")}, func(r *parse.Record) error {
		want = append(want, r.ContentHash)
		return enc.Encode(Line{V: Version, Row: r.Row, AccountID: "a", RecordID: "r", Revision: 1, Outcome: "created",
			ContentHash: hex.EncodeToString(r.ContentHash[:]), Record: r})
	}, func(parse.RowError) error { t.Fatal("row error"); return nil })
	if err != nil {
		t.Fatal(err)
	}
	var got [][32]byte
	if err := Read(bytes.NewReader(buf.Bytes()), func(l Line) error {
		got = append(got, l.Record.ContentHash)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("hashes changed in the round trip: %x vs %x", got, want)
	}

	// A line whose record was altered is refused.
	tampered := strings.Replace(buf.String(), `"amount_minor":125050`, `"amount_minor":125051`, 1)
	if err := Read(strings.NewReader(tampered), func(Line) error { return nil }); !errors.Is(err, ErrContentMismatch) {
		t.Fatalf("tampered snapshot: %v", err)
	}
}

// A first-party order carries its tenders and their stored identities; the hash covers the tenders, and a
// line that names more or fewer identities than tenders is refused.
func TestRoundTripKeepsTenders(t *testing.T) {
	rec := &parse.Record{Kind: parse.KindOrder, ExternalID: "COS-1", Identity: "provider", Currency: "BDT", Order: &parse.Order{
		OrderedAt: time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC), Amount: 7000, MerchantStatus: "placed", Tenders: []parse.Tender{
			{Index: 1, Kind: parse.TenderProvider, ProviderAccountID: "psp", PaymentIntentID: "pi", Amount: 7000, Captured: 4000, Refunded: 500}}}}
	if err := rec.Rehash(); err != nil {
		t.Fatal(err)
	}
	line := Line{V: Version, Row: 1, AccountID: "a", RecordID: "r", Revision: 4, Outcome: "revised",
		ContentHash: hex.EncodeToString(rec.ContentHash[:]), Record: rec, TenderIDs: []string{"t1"}}
	encode := func(l Line) string {
		b, err := json.Marshal(l)
		if err != nil {
			t.Fatal(err)
		}
		return string(b) + "\n"
	}
	var got Line
	keep := func(l Line) error { got = l; return nil }
	if err := Read(strings.NewReader(encode(line)), keep); err != nil || !reflect.DeepEqual(got, line) {
		t.Fatalf("got %+v, %v", got, err)
	}
	if err := Read(strings.NewReader(strings.Replace(encode(line), `"captured_minor":4000`, `"captured_minor":4001`, 1)), keep); !errors.Is(err, ErrContentMismatch) {
		t.Errorf("an altered tender: %v", err)
	}
	line.TenderIDs = nil
	if err := Read(strings.NewReader(encode(line)), keep); err == nil {
		t.Error("a tender without its identity was accepted")
	}
}
