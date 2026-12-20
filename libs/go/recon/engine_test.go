package recon

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"slices"
	"testing"
	"time"
)

var asOf = time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)

const starter = `{"format": 1,
 "rules": [{"key": "capture_to_order", "priority": 10, "kind": "one_to_one",
   "left": {"record": "provider_transaction", "txn_kinds": ["capture"]}, "right": {"record": "order"},
   "block": {"left": "order_reference", "right": "external_id"},
   "amount": {"left": "amount", "right": "amount", "abs_minor": 100, "bps": 0},
   "date_window_days": 3, "confidence": "auto"}],
 "payouts": {"enabled": true, "bank_window_days": 5}}`

func rules(t *testing.T, def string) RuleSet {
	t.Helper()
	rs, _, _, err := ParseRuleSet([]byte(def), Ceiling{AbsMinor: 10_000, Bps: 100})
	if err != nil {
		t.Fatal(err)
	}
	return rs
}

func day(d int, h int) time.Time { return time.Date(2026, 12, d, h, 0, 0, 0, time.UTC) }

func order(id string, amount int64, at time.Time) Record {
	return Record{ID: "o-" + id, Revision: 1, Kind: KindOrder, AccountID: "shop", ExternalID: id, Currency: "BDT",
		Amount: amount, At: at}
}

func capture(id, orderRef, payout string, gross, fee int64, at time.Time) Record {
	f := map[string]string{"order_reference": orderRef}
	if payout != "" {
		f["payout_external_id"] = payout
	}
	return Record{ID: "t-" + id, Revision: 1, Kind: KindProviderTransaction, AccountID: "psp", ExternalID: id,
		Currency: "BDT", Amount: gross, Fee: fee, Net: gross + fee, TxnKind: "capture", At: at, Fields: f}
}

func feeTxn(id, payout string, amount int64, at time.Time) Record {
	return Record{ID: "t-" + id, Revision: 1, Kind: KindProviderTransaction, AccountID: "psp", ExternalID: id,
		Currency: "BDT", Amount: amount, Net: amount, TxnKind: "fee", At: at,
		Fields: map[string]string{"payout_external_id": payout}}
}

func payout(id string, amount int64, at time.Time) Record {
	return Record{ID: "p-" + id, Revision: 1, Kind: KindPayout, AccountID: "psp", ExternalID: id, Currency: "BDT",
		Amount: amount, At: at, PayoutStatus: "paid", PayoutDate: dateOf(at)}
}

func bankLine(id string, amount int64, at time.Time) Record {
	return Record{ID: "b-" + id, Revision: 1, Kind: KindBankLine, AccountID: "bank", ExternalID: id, Currency: "BDT",
		Amount: amount, At: dateOf(at), Fields: map[string]string{"description": "PSP PAYOUT"}}
}

func run(t *testing.T, in Input) *Result {
	t.Helper()
	if in.AsOf.IsZero() {
		in.AsOf = asOf
	}
	in.Ceiling = Ceiling{AbsMinor: 10_000, Bps: 100}
	res, err := Run(in)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func item(t *testing.T, res *Result, id string) Item {
	t.Helper()
	for _, it := range res.Items {
		if it.RecordID == id {
			return it
		}
	}
	t.Fatalf("no item for %s", id)
	return Item{}
}

func traceOf(res *Result, it Item) Trace {
	for _, tr := range res.Traces {
		if tr.ID == it.TraceID {
			return tr
		}
	}
	return Trace{}
}

func TestOneToOneOutcomes(t *testing.T) {
	res := run(t, Input{Rules: rules(t, starter), Records: []Record{
		order("A", 10_000, day(1, 10)), capture("c1", "A", "", 10_000, -300, day(1, 11)), // exact
		order("B", 10_000, day(1, 10)), capture("c2", "b", "", 10_050, -300, day(2, 9)), // within 100, ref case differs
		order("C", 10_000, day(1, 10)), capture("c3", "C", "", 10_500, -300, day(1, 11)), // outside tolerance
		order("D", 10_000, day(1, 10)), capture("c4", "D", "", 10_000, -300, day(9, 11)), // outside date window
	}})
	if it := item(t, res, "t-c1"); it.Outcome != OutcomeMatched || it.Variance != 0 || it.RuleKey != "capture_to_order" {
		t.Errorf("exact: %+v", it)
	}
	if it := item(t, res, "t-c2"); it.Outcome != OutcomeVariance || it.Variance != 50 {
		t.Errorf("within tolerance: %+v", it)
	}
	for id, failed := range map[string]string{"t-c3": "amount_tolerance", "t-c4": "date_window"} {
		it := item(t, res, id)
		tr := traceOf(res, it)
		if it.Outcome != OutcomeUnmatched || tr.Reason != "candidates_rejected" || len(tr.Detail.Candidates) != 1 ||
			tr.Detail.Candidates[0].Failed != failed {
			t.Errorf("%s: %+v %+v", id, it, tr)
		}
	}
	// Unmatched records are findings; the matched ones are not.
	kinds := map[string]int{}
	for _, f := range res.Findings {
		kinds[f.Kind]++
	}
	if kinds["unmatched_order"] != 2 || kinds["unmatched_provider_transaction"] != 2 || len(res.Findings) != 4 {
		t.Errorf("findings %+v", res.Findings)
	}
	if len(res.OpenItems) != 4 {
		t.Errorf("open items = %d, want the 4 unmatched records", len(res.OpenItems))
	}
}

// Two captures compete for one order: exactly one wins (INV-R-1), deterministically the closer one.
func TestAPairWinsOnce(t *testing.T) {
	res := run(t, Input{Rules: rules(t, starter), Records: []Record{
		order("A", 10_000, day(1, 10)),
		capture("far", "A", "", 10_000, 0, day(3, 10)),
		capture("near", "A", "", 10_000, 0, day(1, 12)),
	}})
	if item(t, res, "t-near").Outcome != OutcomeMatched || item(t, res, "t-far").Outcome != OutcomeUnmatched {
		t.Fatalf("items %+v", res.Items)
	}
	if c := traceOf(res, item(t, res, "t-far")).Detail.Candidates; len(c) != 1 || c[0].RecordID != "o-A" || c[0].Failed != "" {
		t.Fatalf("the loser must name the candidate it lost: %+v", c)
	}
}

func TestPayoutBalancesAndSettlesInOneRun(t *testing.T) {
	res := run(t, Input{Rules: rules(t, starter), Records: []Record{
		order("A", 10_000, day(1, 10)), capture("c1", "A", "po1", 10_000, -300, day(1, 11)),
		order("B", 5_000, day(1, 10)), capture("c2", "B", "po1", 5_000, -150, day(1, 12)),
		feeTxn("f1", "po1", -50, day(2, 0)),
		payout("po1", -(9_700 + 4_850 - 50), day(3, 9)),
		bankLine("dep1", 9_700+4_850-50, day(4, 0)),
	}})
	if len(res.Decompositions) != 1 {
		t.Fatalf("decompositions %+v", res.Decompositions)
	}
	d := res.Decompositions[0]
	want := []Component{{"capture", 15_000, 2}, {"fee", -500, 1}}
	if d.Status != "balanced" || d.Residual != 0 || !slices.Equal(d.Components, want) || d.BankLineIDs[0] != "b-dep1" {
		t.Fatalf("decomposition %+v", d)
	}
	for _, id := range []string{"p-po1", "b-dep1", "t-f1"} {
		if it := item(t, res, id); it.Outcome != OutcomeMatched || it.RuleKey != ruleKeyPayoutSettle {
			t.Errorf("%s: %+v", id, it)
		}
	}
	if len(res.OpenItems) != 0 || len(res.Findings) != 0 {
		t.Fatalf("everything is explained: open %+v findings %+v", res.OpenItems, res.Findings)
	}
}

// A capture matched in one run is carried as settled until its payout arrives in a later run.
func TestSettledRecordsWaitForTheirPayout(t *testing.T) {
	rs := rules(t, starter)
	first := run(t, Input{Rules: rs, Records: []Record{
		order("A", 10_000, day(1, 10)), capture("c1", "A", "po1", 10_000, -300, day(1, 11)),
	}})
	if len(first.OpenItems) != 1 || first.OpenItems[0].State != StateSettled || len(first.Findings) != 0 {
		t.Fatalf("first run open items %+v findings %+v", first.OpenItems, first.Findings)
	}
	second := run(t, Input{Rules: rs, Base: first.OpenItems, Records: []Record{
		payout("po1", -9_700, day(3, 9)), bankLine("dep1", 9_700, day(5, 0)),
	}})
	if second.Decompositions[0].Status != "balanced" || len(second.OpenItems) != 0 {
		t.Fatalf("second run %+v open %+v", second.Decompositions, second.OpenItems)
	}
	if it := item(t, second, "t-c1"); it.Outcome != OutcomeMatched || it.RuleKey != ruleKeyPayoutSettle {
		t.Fatalf("the settled capture closes with its payout: %+v", it)
	}
}

func TestPayoutResidualAndMissingDeposit(t *testing.T) {
	res := run(t, Input{Rules: rules(t, starter), Records: []Record{
		capture("c1", "A", "po1", 10_000, -300, day(1, 11)),
		payout("po1", -9_600, day(3, 9)), // 100 more than the capture's net left the balance
		capture("c2", "B", "po2", 2_000, 0, day(1, 11)),
		payout("po2", -2_000, day(3, 9)), // explained, but no deposit yet
	}})
	got := map[string]string{}
	for _, d := range res.Decompositions {
		got[d.PayoutID] = fmt.Sprintf("%s/%d", d.Status, d.Residual)
	}
	if got["p-po1"] != "residual/-100" || got["p-po2"] != "awaiting_deposit/0" {
		t.Fatalf("decompositions %v", got)
	}
	kinds := map[string]bool{}
	for _, f := range res.Findings {
		kinds[f.Kind] = true
	}
	if !kinds["payout_residual"] || !kinds["payout_awaiting_deposit"] {
		t.Fatalf("findings %+v", res.Findings)
	}
}

func TestDirectives(t *testing.T) {
	recs := []Record{
		order("A", 10_000, day(1, 10)), capture("c1", "A", "", 10_000, 0, day(1, 11)),
		order("B", 10_000, day(1, 10)), capture("c2", "B", "", 10_000, 0, day(1, 11)),
		order("C", 10_000, day(1, 10)), capture("c3", "zz", "", 12_000, 0, day(1, 11)),
		order("D", 10_000, day(1, 10)),
	}
	usd := order("E", 1_000, day(1, 10))
	usd.Currency = "USD"
	recs = append(recs, usd)
	res := run(t, Input{Rules: rules(t, starter), Records: recs, Directives: []Directive{
		{ID: "d1", Kind: "exclude_record", Subjects: []string{"o-A"}},
		{ID: "d2", Kind: "force_unmatch", Subjects: []string{"t-c2", "o-B"}},
		{ID: "d3", Kind: "accept_variance", Subjects: []string{"t-c3", "o-C"}},
		{ID: "d4", Kind: "force_match", Subjects: []string{"o-D", "o-E"}},
		{ID: "d5", Kind: "force_match", Subjects: []string{"o-missing", "o-D"}},
	}})
	if it := item(t, res, "o-A"); it.Outcome != OutcomeExcluded || it.TraceID != "" {
		t.Errorf("excluded: %+v", it)
	}
	if item(t, res, "t-c1").Outcome != OutcomeUnmatched || item(t, res, "t-c2").Outcome != OutcomeUnmatched {
		t.Errorf("an excluded record and a forbidden pair must not match")
	}
	if tr := traceOf(res, item(t, res, "t-c2")); tr.Detail.Candidates[0].Failed != "forbidden_by_directive" {
		t.Errorf("forbidden pair trace %+v", tr)
	}
	if it := item(t, res, "t-c3"); it.Outcome != OutcomeVariance || it.Variance != 2_000 {
		t.Errorf("accepted variance: %+v", it)
	}
	want := []Unapplied{{"d4", "mixed_currencies"}, {"d5", "subjects_not_open"}}
	if !slices.Equal(res.Unapplied, want) {
		t.Errorf("unapplied %+v", res.Unapplied)
	}
	for _, g := range res.Groups {
		if g.DirectiveID == "d3" && g.RuleKey != "" {
			t.Errorf("a directive group has no rule: %+v", g)
		}
	}
}

func TestForcedGroupOverflowIsRefused(t *testing.T) {
	recs := []Record{order("A", 1, day(1, 10)), order("B", math.MaxInt64/2+1, day(1, 10)),
		order("C", math.MaxInt64/2+1, day(1, 10)), order("D", math.MaxInt64/2+1, day(1, 10))}
	res := run(t, Input{Rules: rules(t, starter), Records: recs, Directives: []Directive{
		{ID: "d1", Kind: "force_match", Subjects: []string{"o-A", "o-B", "o-C", "o-D"}}}})
	if !slices.Equal(res.Unapplied, []Unapplied{{"d1", "amount_overflow"}}) {
		t.Fatalf("an overflowing variance must not apply: %+v", res.Unapplied)
	}
}

func TestTrailingDataIsRefused(t *testing.T) {
	if _, _, _, err := ParseRuleSet([]byte(starter+"}"), Ceiling{AbsMinor: 10_000, Bps: 100}); !errors.Is(err, ErrInvalidRuleSet) {
		t.Fatalf("trailing data: %v", err)
	}
}

func TestLatestRevisionWins(t *testing.T) {
	old := order("A", 9_000, day(1, 10))
	newer := order("A", 10_000, day(1, 10))
	newer.ID, newer.Revision = "o-A2", 2
	res := run(t, Input{Rules: rules(t, starter), Base: []OpenItem{{StateOpen, old}},
		Records: []Record{newer, capture("c1", "A", "", 10_000, 0, day(1, 11))}})
	if item(t, res, "o-A2").Outcome != OutcomeMatched {
		t.Fatalf("items %+v", res.Items)
	}
	for _, it := range res.Items {
		if it.RecordID == "o-A" {
			t.Fatal("a superseded revision must not be considered")
		}
	}
	// A different record claiming the same key and revision is a duplicate, whatever the order.
	clash := order("A", 10_000, day(1, 10))
	clash.ID, clash.Revision = "o-A0", 2
	for _, recs := range [][]Record{{newer, clash}, {clash, newer}} {
		res := run(t, Input{Rules: rules(t, starter), Records: recs})
		if item(t, res, "o-A2").Outcome != OutcomeDuplicate || item(t, res, "o-A0").Outcome != OutcomeUnmatched {
			t.Fatalf("duplicate handling depends on order: %+v", res.Items)
		}
	}
}

func TestToleranceCeiling(t *testing.T) {
	if _, _, _, err := ParseRuleSet([]byte(starter), Ceiling{AbsMinor: 99, Bps: 100}); !errors.Is(err, ErrInvalidRuleSet) {
		t.Fatalf("a tolerance above the ceiling was accepted: %v", err)
	}
	rs := rules(t, starter)
	// The tenant lowered its ceiling after activation: the run fails instead of applying it (INV-R-5).
	if _, err := Run(Input{Rules: rs, AsOf: asOf, Ceiling: Ceiling{AbsMinor: 50}}); !errors.Is(err, ErrInvalidRuleSet) {
		t.Fatalf("run under a lowered ceiling: %v", err)
	}
	for _, bad := range []string{
		`{"format": 1, "rules": [], "payouts": {"enabled": false}}`,
		`{"format": 1, "rules": [{"key": "x", "priority": 1, "kind": "one_to_one"}], "payouts": {}}`,
		`{"format": 1, "rules": [{"key": "a_rule", "priority": 1, "kind": "aggregate", "left": {"record": "order"},
		  "right": {"record": "order"}, "block": {"left": "external_id", "right": "external_id"},
		  "amount": {"left": "amount", "right": "amount"}, "confidence": "auto"}], "payouts": {}}`,
		`{"format": 1, "rules": [], "payouts": {"enabled": true}, "extra": 1}`,
	} {
		if _, _, _, err := ParseRuleSet([]byte(bad), Ceiling{AbsMinor: 10_000, Bps: 100}); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
}

func TestOversizedBlockIsReportedNotQuadratic(t *testing.T) {
	var recs []Record
	for i := range 101 {
		recs = append(recs, order(fmt.Sprintf("X%03d", i), 100, day(1, 10)))
		c := capture(fmt.Sprintf("c%03d", i), "same", "", 100, 0, day(1, 11))
		recs = append(recs, c)
	}
	recs = append(recs, order("same", 100, day(1, 10)))
	def := `{"format": 1, "rules": [{"key": "by_amount", "priority": 1, "kind": "one_to_one",
	  "left": {"record": "provider_transaction"}, "right": {"record": "order"},
	  "block": {"left": "description", "right": "description"},
	  "amount": {"left": "amount", "right": "amount"}, "date_window_days": 1, "confidence": "auto"}],
	  "payouts": {"enabled": false}}`
	for i := range recs {
		recs[i].Fields = map[string]string{"description": "same"}
	}
	res := run(t, Input{Rules: rules(t, def), Records: recs})
	if tr := traceOf(res, item(t, res, "t-c000")); tr.Reason != "block_too_large" {
		t.Fatalf("trace %+v", tr)
	}
}

// INV-R-7 as a property: over randomised datasets, the order records arrive in never changes the
// result or the carried-forward state.
func TestDeterminismUnderShuffling(t *testing.T) {
	rs := rules(t, starter)
	rng := rand.New(rand.NewPCG(7, 11))
	for trial := range 25 {
		var recs []Record
		for i := range 60 {
			ref := fmt.Sprintf("R%02d", rng.IntN(40))
			amt := int64(1000 + rng.IntN(5)*25)
			recs = append(recs, order(fmt.Sprintf("O%d-%d", trial, i), amt, day(1+rng.IntN(5), rng.IntN(24))))
			recs[len(recs)-1].ExternalID = ref
			recs[len(recs)-1].ID = fmt.Sprintf("o-%d-%d", trial, i)
			recs = append(recs, capture(fmt.Sprintf("c%d-%d", trial, i), ref, fmt.Sprintf("po%d", rng.IntN(3)),
				amt+int64(rng.IntN(3)*50), -int64(rng.IntN(30)), day(1+rng.IntN(5), rng.IntN(24))))
		}
		var fp [32]byte
		fp[0] = byte(trial)
		base, err := Run(Input{Fingerprint: fp, AsOf: asOf, Rules: rs, Ceiling: Ceiling{10_000, 100}, Records: recs})
		if err != nil {
			t.Fatal(err)
		}
		want, _ := base.Hash()
		for range 4 {
			rng.Shuffle(len(recs), func(i, j int) { recs[i], recs[j] = recs[j], recs[i] })
			res, err := Run(Input{Fingerprint: fp, AsOf: asOf, Rules: rs, Ceiling: Ceiling{10_000, 100}, Records: recs})
			if err != nil {
				t.Fatal(err)
			}
			got, _ := res.Hash()
			if got != want {
				t.Fatalf("trial %d: shuffled input changed the result", trial)
			}
		}
	}
}

func TestOpenItemsRoundTripAndFingerprint(t *testing.T) {
	res := run(t, Input{Rules: rules(t, starter), Records: []Record{order("A", 1, day(1, 1)), capture("c", "Z", "po", 5, 0, day(1, 1))}})
	var buf bytes.Buffer
	if err := WriteOpenItems(&buf, res.OpenItems); err != nil {
		t.Fatal(err)
	}
	back, err := ReadOpenItems(&buf)
	if err != nil || len(back) != len(res.OpenItems) {
		t.Fatalf("round trip: %v", err)
	}
	again := run(t, Input{Rules: rules(t, starter), Base: back})
	a, _ := res.Hash()
	b, _ := again.Hash()
	if a.OpenItems != b.OpenItems {
		t.Fatal("carrying open items through a run with no new input must not change them")
	}
	f1 := Fingerprint(FingerprintInput{ScopeID: "s", ScopeVersion: 1, InputSnapshots: [][32]byte{{1}, {2}}, AsOf: asOf})
	f2 := Fingerprint(FingerprintInput{ScopeID: "s", ScopeVersion: 1, InputSnapshots: [][32]byte{{2}, {1}}, AsOf: asOf})
	f3 := Fingerprint(FingerprintInput{ScopeID: "s", ScopeVersion: 2, InputSnapshots: [][32]byte{{2}, {1}}, AsOf: asOf})
	if f1 != f2 || f1 == f3 {
		t.Fatal("fingerprints must ignore snapshot order and include the scope version")
	}
}
