package parse

import (
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/majhar-nayem/commerce-os/services/ingestion/internal/profile"
)

const txnProfile = `{
  "format": 1, "source_kind": "provider_transactions", "delimiter": ",", "decimal_mark": ".",
  "excess_precision": "reject", "timezone": "Asia/Dhaka", "datetime_format": "iso_datetime",
  "date_format": "iso_date", "currency": {"column": "currency"},
  "columns": {"external_id": "id", "occurred_at": "created", "kind": "type", "amount": "amount",
              "fee": "fee", "net": "net", "payout_external_id": "payout",
              "source_amount": "src_amount", "source_currency": "src_currency", "fx_rate": "rate"},
  "negate": ["fee"],
  "kind_map": {"charge": "capture", "refund": "refund", "stripe_fee": "fee"},
  "max_error_rate_bps": 100
}`

type collected struct {
	records []*Record
	errors  []RowError
}

func run(t *testing.T, def, csv string, o Options) (collected, Summary, error) {
	t.Helper()
	p, err := profile.Parse([]byte(def))
	if err != nil {
		t.Fatalf("profile: %v", err)
	}
	o.Profile = p
	if o.HashKey == nil {
		o.HashKey = []byte("test-key-0123456789abcdef0123456")
	}
	if o.AccountID == "" {
		o.AccountID = "00000000-0000-7000-8000-0000000000d1"
	}
	var c collected
	s, err := Read(strings.NewReader(csv), o,
		func(r *Record) error { c.records = append(c.records, r); return nil },
		func(e RowError) error { c.errors = append(c.errors, e); return nil })
	return c, s, err
}

func TestProviderTransactionsEveryRowAccounted(t *testing.T) {
	file := "\ufeffid,created,type,amount,fee,net,currency,payout,src_amount,src_currency,rate\n" +
		"t1,2026-12-10 15:00:00,charge,1250.50,36.27,1214.23,BDT,po_1,,,\n" + // fee negated: 125050 - 3627
		"t2,2026-12-10 15:05:00,refund,-100.00,,,BDT,po_1,,,\n" +
		"t3,2026-12-10 15:06:00,charge,10.00,,,BDT,,9.10,USD,1.098901\n" +
		"t4,2026-12-10 15:07:00,mystery,1.00,,,BDT,,,,\n" + // unknown_kind
		"t5,2026-12-10 15:08:00,charge,-1.00,,,BDT,,,,\n" + // sign_violates_kind
		"t6,2026-12-10 15:09:00,charge,1.005,,,BDT,,,,\n" + // excess_precision
		"t7,2026-12-10 15:10:00,charge,1.00,0.10,1.00,BDT,,,,\n" + // net_mismatch
		"t1,2026-12-10 15:11:00,charge,1.00,,,BDT,,,,\n" + // duplicate_external_id
		"t8,not a date,charge,1.00,,,BDT,,,,\n" + // invalid_datetime
		"t9,2026-12-10 15:12:00,charge,1.00,,,XXX,,,,\n" + // unknown_currency
		"t10,2026-12-10 15:13:00,charge,1.00,,,BDT,,9.10,,\n" + // incomplete_fx
		"t11,2026-12-10 15:14:00,stripe_fee,-5.00,1.00,,BDT,,,,\n" + // fee_on_fee_kind
		"t12,2026-12-10 15:15:00\n" // field_count
	c, s, err := run(t, txnProfile, file, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if s.Rows != 13 || s.Records != 3 || s.Errors != 10 || s.Rows != s.Records+s.Errors {
		t.Fatalf("summary = %+v", s)
	}
	want := []string{"unknown_kind", "sign_violates_kind", "excess_precision", "net_mismatch", "duplicate_external_id",
		"invalid_datetime", "unknown_currency", "incomplete_fx", "fee_on_fee_kind", "field_count"}
	for i, e := range c.errors {
		if e.ReasonCode != want[i] {
			t.Errorf("row %d: reason %q, want %q", e.Row, e.ReasonCode, want[i])
		}
	}
	t1 := c.records[0].Transaction
	if t1.Amount != 125050 || t1.Fee != -3627 || t1.Net != 121423 || *t1.PayoutExternalID != "po_1" {
		t.Errorf("t1 = %+v", t1)
	}
	// 15:00 in Dhaka (UTC+6) is 09:00 UTC.
	if got := t1.OccurredAt.Format("2006-01-02T15:04Z07:00"); got != "2026-12-10T09:00Z" {
		t.Errorf("occurred_at = %s", got)
	}
	t3 := c.records[2].Transaction
	if *t3.SourceAmount != 910 || *t3.SourceCurrency != "USD" || *t3.FxRate != "1.098901" {
		t.Errorf("t3 fx = %+v", t3)
	}
}

func TestContentHashIsStableAndContentSensitive(t *testing.T) {
	head := "id,created,type,amount,fee,net,currency,payout,src_amount,src_currency,rate\n"
	a, _, _ := run(t, txnProfile, head+"t1,2026-12-10 15:00:00,charge,1.00,,,BDT,,,,\n", Options{})
	b, _, _ := run(t, txnProfile, head+"t1,2026-12-10 15:00:00,charge,1.00,,,BDT,,,,\n", Options{})
	c, _, _ := run(t, txnProfile, head+"t1,2026-12-10 15:00:00,charge,1.01,,,BDT,,,,\n", Options{})
	if a.records[0].ContentHash != b.records[0].ContentHash {
		t.Error("the same row hashed differently")
	}
	if a.records[0].ContentHash == c.records[0].ContentHash {
		t.Error("a changed amount kept the same hash")
	}
}

func TestHeaderMismatchFailsTheFile(t *testing.T) {
	_, _, err := run(t, txnProfile, "id,created,amount,currency,extra\n", Options{})
	var fe *FileError
	if !errors.As(err, &fe) || fe.Code != "header_mismatch" {
		t.Fatalf("err = %v", err)
	}
	if strings.Join(fe.Missing, ",") != "fee,net,payout,rate,src_amount,src_currency,type" ||
		strings.Join(fe.Unexpected, ",") != "extra" {
		t.Errorf("diff = missing %v, unexpected %v", fe.Missing, fe.Unexpected)
	}
}

const bankProfile = `{
  "format": 1, "source_kind": "bank_statement", "delimiter": ";", "decimal_mark": ",",
  "excess_precision": "reject", "timezone": "UTC", "datetime_format": "rfc3339",
  "date_format": "dmy_slash", "currency": {"fixed": "BDT"},
  "columns": {"booked_date": "Date", "description": "Narrative"},
  "debit_credit": {"debit": "Debit", "credit": "Credit"},
  "max_error_rate_bps": 0
}`

func TestBankDebitCreditAndSyntheticIdentity(t *testing.T) {
	file := "Date;Narrative;Debit;Credit\n" +
		"03/04/2026;STRIPE  PAYOUT;;1214,23\n" +
		"03/04/2026;stripe payout;;1214,23\n" + // identical after normalisation: a second occurrence
		"03/04/2026;Bank fee;50,00;\n" +
		"03/04/2026;Both;1,00;1,00\n" // ambiguous_debit_credit
	c, s, err := run(t, bankProfile, file, Options{AccountCurrency: "BDT"})
	if err != nil {
		t.Fatal(err)
	}
	if s.Records != 3 || s.Errors != 1 || c.errors[0].ReasonCode != "ambiguous_debit_credit" {
		t.Fatalf("summary %+v, errors %+v", s, c.errors)
	}
	a, b, fee := c.records[0], c.records[1], c.records[2]
	if a.Identity != "synthetic" || a.ExternalID == b.ExternalID {
		t.Errorf("identical lines need distinct synthetic identities: %s %s", a.ExternalID, b.ExternalID)
	}
	if a.BankLine.Amount != 121423 || fee.BankLine.Amount != -5000 {
		t.Errorf("amounts %d %d", a.BankLine.Amount, fee.BankLine.Amount)
	}
	if got := a.BankLine.BookedDate.Format("2006-01-02"); got != "2026-04-03" { // declared DMY, never guessed
		t.Errorf("booked %s", got)
	}
	// Re-reading the same file yields the same synthetic identities, so a re-import is a no-op.
	again, _, _ := run(t, bankProfile, file, Options{AccountCurrency: "BDT"})
	if again.records[0].ExternalID != a.ExternalID || again.records[1].ExternalID != b.ExternalID {
		t.Error("synthetic identities are not deterministic")
	}
}

func TestCustomerReferenceIsHashedNeverStored(t *testing.T) {
	def := `{"format": 1, "source_kind": "orders", "delimiter": ",", "decimal_mark": ".",
	  "excess_precision": "reject", "timezone": "UTC", "datetime_format": "rfc3339", "date_format": "iso_date",
	  "currency": {"fixed": "USD"},
	  "columns": {"external_id": "id", "ordered_at": "at", "amount": "total", "customer_ref": "email"},
	  "max_error_rate_bps": 0}`
	file := "id,at,total,email\nA1,2026-12-10T09:00:00Z,19.99,shopper@example.com\n"
	if _, _, err := run(t, def, file, Options{HashKey: []byte{}}); err == nil {
		t.Fatal("a parse without a hashing key must fail the file")
	}
	c, _, err := run(t, def, file, Options{})
	if err != nil {
		t.Fatal(err)
	}
	o := c.records[0].Order
	if len(o.CustomerRefHash) != 32 || strings.Contains(string(o.CustomerRefHash), "shopper") || o.Amount != 1999 {
		t.Errorf("order = %+v", o)
	}
}

func TestProfileValidation(t *testing.T) {
	bad := map[string]string{
		"unknown field":     `{"format":1,"source_kind":"orders","typo":1}`,
		"no currency":       `{"format":1,"source_kind":"orders","delimiter":",","decimal_mark":".","excess_precision":"reject","timezone":"UTC","datetime_format":"rfc3339","date_format":"iso_date","currency":{},"columns":{"external_id":"a","ordered_at":"b","amount":"c"}}`,
		"missing required":  `{"format":1,"source_kind":"orders","delimiter":",","decimal_mark":".","excess_precision":"reject","timezone":"UTC","datetime_format":"rfc3339","date_format":"iso_date","currency":{"fixed":"USD"},"columns":{"external_id":"a","amount":"c"}}`,
		"guessed date":      `{"format":1,"source_kind":"orders","delimiter":",","decimal_mark":".","excess_precision":"reject","timezone":"UTC","datetime_format":"rfc3339","date_format":"auto","currency":{"fixed":"USD"},"columns":{"external_id":"a","ordered_at":"b","amount":"c"}}`,
		"kind map required": `{"format":1,"source_kind":"provider_transactions","delimiter":",","decimal_mark":".","excess_precision":"reject","timezone":"UTC","datetime_format":"rfc3339","date_format":"iso_date","currency":{"fixed":"USD"},"columns":{"external_id":"a","occurred_at":"b","kind":"k","amount":"c"}}`,
		"mark equals delim": `{"format":1,"source_kind":"orders","delimiter":",","decimal_mark":",","excess_precision":"reject","timezone":"UTC","datetime_format":"rfc3339","date_format":"iso_date","currency":{"fixed":"USD"},"columns":{"external_id":"a","ordered_at":"b","amount":"c"}}`,
		"negate non-amount": `{"format":1,"source_kind":"orders","delimiter":",","decimal_mark":".","excess_precision":"reject","timezone":"UTC","datetime_format":"rfc3339","date_format":"iso_date","currency":{"fixed":"USD"},"columns":{"external_id":"a","ordered_at":"b","amount":"c"},"negate":["external_id"]}`,
	}
	for name, def := range bad {
		if _, err := profile.Parse([]byte(def)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

const unixProfile = `{"format": 1, "source_kind": "orders", "delimiter": ",", "decimal_mark": ".",
  "excess_precision": "reject", "timezone": "UTC", "datetime_format": "unix_seconds", "date_format": "iso_date",
  "currency": {"fixed": "USD"}, "columns": {"external_id": "id", "ordered_at": "at", "amount": "total",
  "merchant_status": "status"}, "max_error_rate_bps": 0}`

func TestOutOfRangeTimestampIsARowErrorNotACrash(t *testing.T) {
	file := "id,at,total,status\nA1,99999999999999,1.00,paid\nA2,1765357200,1.00,paid\n"
	c, s, err := run(t, unixProfile, file, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if s.Records != 1 || s.Errors != 1 || c.errors[0].ReasonCode != "invalid_datetime" {
		t.Fatalf("summary %+v errors %+v", s, c.errors)
	}
}

func TestCardNumbersInFreeTextAreRefused(t *testing.T) {
	file := "id,at,total,status\n" +
		"A1,1765357200,1.00,paid with 4111 1111 1111 1111\n" + // Luhn-valid test PAN, grouped
		"A2,1765357200,1.00,ref 4111111111111112\n" + // fails Luhn: not a card number
		"A3,1765357200,1.00,order 12345\n"
	c, s, err := run(t, unixProfile, file, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if s.Records != 2 || s.Errors != 1 || c.errors[0].ReasonCode != "possible_card_number" || c.errors[0].Row != 1 {
		t.Fatalf("summary %+v errors %+v", s, c.errors)
	}
}

func TestLimitsFailTheFile(t *testing.T) {
	long := "id,at,total,status\nA1,1765357200,1.00," + strings.Repeat("x", MaxLineBytes+1) + "\n"
	_, _, err := run(t, unixProfile, long, Options{})
	var fe *FileError
	if !errors.As(err, &fe) || fe.Code != "line_too_long" {
		t.Fatalf("err = %v", err)
	}
	c, _, err := run(t, unixProfile, "id,at,total,status\nA1,1765357200,"+strings.Repeat("9", 500)+",paid\n", Options{})
	if err != nil || len(c.errors) != 1 || len(c.errors[0].Detail["value"]) > maxEcho+3 {
		t.Fatalf("a huge bad value must be a clipped row error: %+v, %v", c.errors, err)
	}
}

func TestRateNormalisation(t *testing.T) {
	for in, want := range map[string]string{"1.10": "1.1", "01.098900": "1.0989", "2": "2", "2.000": "2", "0.5": "0.5"} {
		if got := normaliseRate(in); got != want {
			t.Errorf("normaliseRate(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestSyntheticIdentitySeparatesLinesThatDifferAnywhere(t *testing.T) {
	def := `{"format": 1, "source_kind": "bank_statement", "delimiter": ",", "decimal_mark": ".",
	  "excess_precision": "reject", "timezone": "UTC", "datetime_format": "rfc3339", "date_format": "iso_date",
	  "currency": {"fixed": "BDT"}, "columns": {"booked_date": "d", "amount": "a", "description": "n",
	  "counterparty_name": "c"}, "max_error_rate_bps": 0}`
	one := "d,a,n,c\n2026-04-03,10.00,fee,Bank A\n2026-04-03,10.00,fee,Bank B\n"
	two := "d,a,n,c\n2026-04-03,10.00,fee,Bank B\n2026-04-03,10.00,fee,Bank A\n"
	a, _, _ := run(t, def, one, Options{})
	b, _, _ := run(t, def, two, Options{})
	// Reordering the export must not swap identities between the two lines.
	if a.records[0].ExternalID != b.records[1].ExternalID || a.records[1].ExternalID != b.records[0].ExternalID {
		t.Fatal("identities depend on file order for lines that differ in the counterparty")
	}
}

func TestContainsPAN(t *testing.T) {
	for text, want := range map[string]bool{
		"4111111111111111":                  true,
		"paid with 4111 1111 1111 1111":     true,
		"2026-12-21 4111 1111 1111 1111":    true, // a date joined to the card number by spaces
		"INV 20261221 4111111111111111":     true,
		"card 5555-5555-5555-4444 refunded": true,
		"ts 1765357200123 ok":               false, // 13-digit millisecond timestamp
		"ref 4111111111111112":              false, // fails Luhn
		"bank ref 9999999999999995":         false, // Luhn-valid, no card brand prefix
		"order 12345":                       false,
	} {
		if got := containsPAN(text); got != want {
			t.Errorf("containsPAN(%q) = %v, want %v", text, got, want)
		}
	}
	if clip("x 4111111111111111") == "x 4111111111111111" {
		t.Error("a card number must never be echoed")
	}
}

func TestQuotedNewlinesDoNotResetTheRecordLimit(t *testing.T) {
	big := "id,at,total,status\nA1,1765357200,1.00,\"" + strings.Repeat("line\n", MaxLineBytes/5+1) + "\"\n"
	_, _, err := run(t, unixProfile, big, Options{})
	var fe *FileError
	if !errors.As(err, &fe) || fe.Code != "line_too_long" {
		t.Fatalf("err = %v", err)
	}
}

type failingReader struct{ data io.Reader }

func (f failingReader) Read(p []byte) (int, error) {
	n, err := f.data.Read(p)
	if err == io.EOF {
		return n, errors.New("connection reset")
	}
	return n, err
}

func TestSourceErrorsAreNotFileErrors(t *testing.T) {
	def, err := profile.Parse([]byte(unixProfile))
	if err != nil {
		t.Fatal(err)
	}
	_, err = Read(failingReader{strings.NewReader("id,at,total,status\nA1,1765357200,1.00,paid\n")},
		Options{Profile: def, AccountID: "00000000-0000-7000-8000-0000000000d1", HashKey: []byte("k")},
		func(*Record) error { return nil }, func(RowError) error { return nil })
	var fe *FileError
	if err == nil || errors.As(err, &fe) {
		t.Fatalf("a broken source must surface as its own error, got %v", err)
	}
}

func TestBareQuoteDoesNotDesyncTheRecordLimit(t *testing.T) {
	// A stray quote mid-field is one row error; the short rows after it are not one giant record.
	b := strings.Builder{}
	b.WriteString("id,at,total,status\nA0,1765357200,1.00,ab\"c\n")
	for i := 0; b.Len() < MaxLineBytes*2; i++ {
		fmt.Fprintf(&b, "A%d,1765357200,1.00,paid\n", i+1)
	}
	if _, s, err := run(t, unixProfile, b.String(), Options{}); err != nil || s.Errors != 1 {
		t.Fatalf("summary %+v, err %v", s, err)
	}
	// ...and it cannot be used to slip a huge multi-line quoted field past the limit.
	big := "id,at,total,status\nA0,1765357200,1.00,ab\"c\nA1,1765357200,1.00,\"" +
		strings.Repeat("line\n", MaxLineBytes/5+1) + "\"\n"
	_, _, err := run(t, unixProfile, big, Options{})
	var fe *FileError
	if !errors.As(err, &fe) || fe.Code != "line_too_long" {
		t.Fatalf("err = %v", err)
	}
}

// The scan must stay linear on long digit runs. Wall-clock limits flake on shared CI runners, so
// this compares sizes instead: 16 times the input may cost about 16 times the time, while a
// quadratic scan would cost about 256 times. The best of three runs damps scheduler noise.
func TestContainsPANStaysCheapOnLongDigitRuns(t *testing.T) {
	cost := func(n int) time.Duration {
		runs, spaced := strings.Repeat("7", n), strings.Repeat("7 ", n/2)
		best := time.Duration(math.MaxInt64)
		for range 3 {
			start := time.Now()
			containsPAN(runs)
			containsPAN(spaced)
			best = min(best, time.Since(start))
		}
		return max(best, time.Microsecond)
	}
	small, large := cost(1<<16), cost(1<<20)
	if ratio := float64(large) / float64(small); ratio > 64 {
		t.Fatalf("16x the digits cost %.0fx the time (%v vs %v): the scan is not linear", ratio, large, small)
	}
	if !containsPAN(strings.Repeat("7", 500) + " 4111111111111111") {
		t.Fatal("a card number after a long run must still be found")
	}
}
