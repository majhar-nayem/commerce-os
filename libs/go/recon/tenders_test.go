package recon

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/majhar-nayem/commerce-os/libs/go/records/parse"
	"github.com/majhar-nayem/commerce-os/libs/go/records/snapshot"
)

// tender is order id's tender, paid with intent "pi-"+id, at one revision of the order.
func tender(id string, rev int, captured, refunded int64) Record {
	return Record{ID: "td-" + id, Revision: rev, Kind: KindOrderTender, AccountID: "store", ExternalID: id + "#1",
		Currency: "BDT", Amount: captured - refunded, Captured: captured, Refunded: refunded, At: day(1, 9),
		Fields: map[string]string{"payment_reference": "pi-" + id, "provider_account_id": "psp"}}
}

func onIntent(ext, id, kind string, amount int64, at time.Time) Record {
	return Record{ID: "t-" + ext, Revision: 1, Kind: KindProviderTransaction, AccountID: "psp", ExternalID: ext,
		Currency: "BDT", Amount: amount, Net: amount, TxnKind: kind, At: at,
		Fields: map[string]string{"payment_reference": "pi-" + id}}
}

func with(r Record, change func(*Record)) Record {
	f := map[string]string{}
	for k, v := range r.Fields {
		f[k] = v
	}
	r.Fields = f
	change(&r)
	return r
}

// verdict is what a run says about one record: its outcome, why, and the kind of finding, if any.
func verdict(t *testing.T, res *Result, id string) string {
	t.Helper()
	it := item(t, res, id)
	out := it.Outcome + "/" + traceOf(res, it).Reason
	for _, f := range res.Findings {
		if f.RecordID == id {
			out += fmt.Sprintf("/%s %d", f.Kind, f.Amount)
		}
	}
	return out
}

func check(t *testing.T, res *Result, want map[string]string) {
	t.Helper()
	for id, w := range want {
		if got := verdict(t, res, id); got != w {
			t.Errorf("%s: %s, want %s", id, got, w)
		}
	}
	if len(res.Items) != len(want) {
		t.Errorf("%d items, want %d: %+v", len(res.Items), len(want), res.Items)
	}
}

const byIntent = "matched/matched_by_payment_intent"

func TestTenderVerdicts(t *testing.T) {
	usd := func(r Record) Record { return with(r, func(r *Record) { r.Currency = "USD" }) }
	for name, c := range map[string]struct {
		records []Record
		want    map[string]string
	}{
		"one capture": {[]Record{tender("A", 1, 100, 0), onIntent("c", "A", "capture", 100, day(1, 10))},
			map[string]string{"td-A": byIntent, "t-c": byIntent}},
		"parcels and refunds": {[]Record{tender("A", 4, 100, 30), onIntent("c1", "A", "capture", 60, day(1, 10)),
			onIntent("c2", "A", "capture", 40, day(9, 10)), onIntent("r", "A", "refund", -30, day(12, 1))},
			map[string]string{"td-A": byIntent, "t-c1": byIntent, "t-c2": byIntent, "t-r": byIntent}},
		"a refund that failed and was sent again": {[]Record{tender("A", 2, 100, 30), onIntent("c", "A", "capture", 100, day(1, 10)),
			onIntent("r1", "A", "refund", -30, day(2, 1)), onIntent("rf", "A", "refund_failure", 30, day(3, 1)),
			onIntent("r2", "A", "refund", -30, day(4, 1))},
			map[string]string{"td-A": byIntent, "t-c": byIntent, "t-r1": byIntent, "t-rf": byIntent, "t-r2": byIntent}},
		"a refund that failed": {[]Record{tender("A", 2, 100, 30), onIntent("c", "A", "capture", 100, day(1, 10)),
			onIntent("r1", "A", "refund", -30, day(2, 1)), onIntent("rf", "A", "refund_failure", 30, day(3, 1))},
			map[string]string{"td-A": byIntent, "t-c": byIntent, "t-r1": byIntent,
				"t-rf": "unmatched/exceeds_tender/unmatched_provider_transaction 30"}},
		"captured twice": {[]Record{tender("A", 1, 100, 0), onIntent("c1", "A", "capture", 100, day(1, 10)),
			onIntent("c2", "A", "capture", 100, day(1, 11))},
			map[string]string{"td-A": byIntent, "t-c1": byIntent,
				"t-c2": "unmatched/exceeds_tender/unmatched_provider_transaction 100"}},
		"one minor unit less": {[]Record{tender("A", 1, 100, 0), onIntent("c", "A", "capture", 99, day(1, 10))},
			map[string]string{"td-A": "unmatched/capture_not_reported/unmatched_order 100", "t-c": "unmatched/tender_incomplete"}},
		"one minor unit more": {[]Record{tender("A", 1, 100, 0), onIntent("c", "A", "capture", 101, day(1, 10))},
			map[string]string{"td-A": "unmatched/captures_differ/unmatched_order 100",
				"t-c": "unmatched/exceeds_tender/unmatched_provider_transaction 101"}},
		"nothing reported yet": {[]Record{tender("A", 1, 100, 0)},
			map[string]string{"td-A": "unmatched/capture_not_reported/unmatched_order 100"}},
		"the provider has not shown a refund": {[]Record{tender("A", 2, 100, 30), onIntent("c", "A", "capture", 100, day(1, 10)),
			onIntent("r", "A", "refund", -10, day(2, 10))},
			map[string]string{"td-A": "unmatched/refund_not_reported/unsettled_refund 20", "t-c": "unmatched/tender_incomplete",
				"t-r": "unmatched/tender_incomplete"}},
		"refunded more than the order says": {[]Record{tender("A", 2, 100, 30), onIntent("c", "A", "capture", 100, day(1, 10)),
			onIntent("r", "A", "refund", -31, day(2, 10))},
			map[string]string{"td-A": "unmatched/refunds_differ/unmatched_order 100", "t-c": "unmatched/tender_incomplete",
				"t-r": "unmatched/exceeds_tender/unmatched_provider_transaction -31"}},
		"a refund the store never made": {[]Record{tender("A", 1, 100, 0), onIntent("c", "A", "capture", 100, day(1, 10)),
			onIntent("r", "A", "refund", -100, day(2, 10))},
			map[string]string{"td-A": byIntent, "t-c": byIntent,
				"t-r": "unmatched/exceeds_tender/unmatched_provider_transaction -100"}},
		"authorised only": {[]Record{tender("A", 1, 0, 0)}, map[string]string{"td-A": "unmatched/nothing_captured"}},
		"captured behind the store's back": {[]Record{tender("A", 1, 0, 0), onIntent("c", "A", "capture", 100, day(1, 10))},
			map[string]string{"td-A": "unmatched/nothing_captured",
				"t-c": "unmatched/exceeds_tender/unmatched_provider_transaction 100"}},
		"another currency": {[]Record{tender("A", 1, 100, 0), usd(onIntent("c", "A", "capture", 100, day(1, 10)))},
			map[string]string{"td-A": "unmatched/capture_not_reported/unmatched_order 100",
				"t-c": "unmatched/currency/unmatched_provider_transaction 100"}},
		"another account": {[]Record{tender("A", 1, 100, 0),
			with(onIntent("c", "A", "capture", 100, day(1, 10)), func(r *Record) { r.AccountID = "psp2" })},
			map[string]string{"td-A": "unmatched/capture_not_reported/unmatched_order 100",
				"t-c": "unmatched/no_candidate/unmatched_provider_transaction 100"}},
		"two tenders on one intent": {[]Record{tender("A", 1, 100, 0), onIntent("c", "A", "capture", 100, day(1, 10)),
			with(tender("B", 1, 100, 0), func(r *Record) { r.Fields["payment_reference"] = "pi-A" })},
			map[string]string{"td-A": "unmatched/ambiguous_payment_intent/unmatched_order 100",
				"td-B": "unmatched/ambiguous_payment_intent/unmatched_order 100",
				"t-c":  "unmatched/ambiguous_payment_intent/unmatched_provider_transaction 100"}},
		"sums beyond int64": {[]Record{tender("A", 1, 100, 0), onIntent("c1", "A", "capture", math.MaxInt64, day(1, 10)),
			onIntent("c2", "A", "capture", math.MaxInt64, day(1, 11))},
			map[string]string{"td-A": "unmatched/captures_differ/unmatched_order 100",
				"t-c1": fmt.Sprintf("unmatched/exceeds_tender/unmatched_provider_transaction %d", int64(math.MaxInt64)),
				"t-c2": fmt.Sprintf("unmatched/exceeds_tender/unmatched_provider_transaction %d", int64(math.MaxInt64))}},
		"an order for nothing": {[]Record{order("Z", 0, day(1, 1))}, map[string]string{"o-Z": "unmatched/nothing_due"}},
	} {
		t.Run(name, func(t *testing.T) { check(t, run(t, Input{Rules: rules(t, starter), Records: c.records}), c.want) })
	}
}

// The scope's own rules guess; a transaction on one of the store's payment intents is never theirs, even
// while the tender is incomplete. Nor does a payout swallow it.
func TestOtherRulesNeverTakeATendersTransactions(t *testing.T) {
	c := with(onIntent("c", "A", "capture", 99, day(1, 10)), func(r *Record) {
		r.Fields["order_reference"], r.Fields["payout_external_id"] = "X", "P"
	})
	res := run(t, Input{Rules: rules(t, starter), Records: []Record{tender("A", 1, 100, 0), order("X", 99, day(1, 9)), c}})
	if got := verdict(t, res, "t-c"); got != "unmatched/tender_incomplete" {
		t.Errorf("a rule took it: %s", got)
	}
	payouts := rules(t, `{"format": 1, "rules": [], "payouts": {"enabled": true, "bank_window_days": 5}}`)
	res = run(t, Input{Rules: payouts, Records: []Record{tender("A", 1, 100, 0), c, payout("P", -99, day(3, 0)), bankLine("b", 99, day(3, 0))}})
	if got := verdict(t, res, "p-P"); got != "matched/payout_settled" {
		t.Errorf("payout: %s", got)
	}
	if got := verdict(t, res, "t-c"); got != "unmatched/tender_incomplete" {
		t.Errorf("the settlement took it: %s", got)
	}
}

// next runs one more import on top of an earlier result.
func next(t *testing.T, prev *Result, rs RuleSet, ds []Directive, records ...Record) *Result {
	t.Helper()
	in := Input{Rules: rs, Records: records, Directives: ds}
	if prev != nil {
		in.Base = prev.OpenItems
	}
	return run(t, in)
}

func TestALaterRevisionIsMatchedAgain(t *testing.T) {
	rs := rules(t, starter)
	paidOut := func(r Record) Record {
		return with(r, func(r *Record) { r.Revision, r.ID, r.Fields["payout_external_id"] = 2, r.ID+"-2", "P" })
	}
	c1 := onIntent("c1", "A", "capture", 60, day(1, 10))
	res := next(t, nil, rs, nil, tender("A", 1, 60, 0), c1)
	check(t, res, map[string]string{"td-A": byIntent, "t-c1": byIntent})
	// Nothing new: nothing is said again.
	res = next(t, res, rs, nil)
	check(t, res, map[string]string{})
	// The provider names the payout later. That is a new revision of the capture, and the match stands.
	res = next(t, res, rs, nil, paidOut(c1))
	check(t, res, map[string]string{"td-A": byIntent, "t-c1-2": byIntent})
	// The second parcel: the order says so first, the provider a run later.
	res = next(t, res, rs, nil, tender("A", 2, 100, 0))
	check(t, res, map[string]string{"td-A": "unmatched/capture_not_reported/unmatched_order 100",
		"t-c1-2": "unmatched/tender_incomplete"})
	res = next(t, res, rs, nil, onIntent("c2", "A", "capture", 40, day(5, 10)))
	check(t, res, map[string]string{"td-A": byIntent, "t-c1-2": byIntent, "t-c2": byIntent})
	// Its payout arrives and is paid: the capture is settled, and stays with its tender.
	res = next(t, res, rs, nil, payout("P", -60, day(6, 0)), bankLine("b", 60, day(6, 0)))
	check(t, res, map[string]string{"p-P": "matched/payout_settled", "b-b": "matched/payout_settled", "t-c1-2": "matched/payout_settled"})
	// A refund, seen at the provider first. Only the refund is news to anyone.
	res = next(t, res, rs, nil, onIntent("r", "A", "refund", -100, day(9, 0)))
	check(t, res, map[string]string{"td-A": byIntent, "t-c1-2": byIntent, "t-c2": byIntent,
		"t-r": "unmatched/exceeds_tender/unmatched_provider_transaction -100"})
	res = next(t, res, rs, nil, tender("A", 3, 100, 100))
	check(t, res, map[string]string{"td-A": byIntent, "t-c1-2": byIntent, "t-c2": byIntent, "t-r": byIntent})
	for _, o := range res.OpenItems {
		if o.State != StateMatched || o.Tender != "td-A" || o.PaidOut != (o.Record.ID == "t-c1-2") {
			t.Errorf("carried forward: %+v", o)
		}
	}
	if len(res.OpenItems) != 4 {
		t.Errorf("%d carried, want 4", len(res.OpenItems))
	}
}

func TestAMatchedTenderIsHeldForALimitedTime(t *testing.T) {
	rs := rules(t, `{"format": 1, "rules": [], "payouts": {"enabled": true, "bank_window_days": 5}, "tenders": {"hold_days": 10}}`)
	c := with(onIntent("c", "A", "capture", 100, day(3, 0)), func(r *Record) { r.Fields["payout_external_id"] = "P" })
	records := []Record{tender("A", 1, 100, 0), c, tender("B", 1, 0, 0)}
	states := func(now time.Time) (out []string) {
		for _, o := range run(t, Input{Rules: rs, AsOf: now, Records: records}).OpenItems {
			out = append(out, o.Record.ID+" "+o.State+" "+o.Tender)
		}
		return out
	}
	if got := states(day(13, 0)); !slices.Equal(got, []string{"td-A matched td-A", "t-c settled td-A"}) {
		t.Errorf("ten days after the capture: %v", got) // B has waited since the 1st
	}
	if got := states(day(13, 1)); !slices.Equal(got, []string{"t-c settled "}) {
		t.Errorf("after that only its payout is waited for: %v", got)
	}
	if got := states(day(11, 0)); len(got) != 3 {
		t.Errorf("a tender nothing was captured on waits as long: %v", got)
	}
}

// A person accepts a difference they saw. When the order changes, that decision says nothing about the new
// amounts, however long it stays on record.
func TestADecisionDoesNotCoverALaterRevision(t *testing.T) {
	rs := rules(t, starter)
	accept := Directive{ID: "d1", Kind: "accept_variance", Subjects: []string{"t-c", "td-A"}, Revisions: map[string]int{"td-A": 1}}
	res := next(t, nil, rs, nil, tender("A", 1, 100, 0), onIntent("c", "A", "capture", 95, day(1, 10)))
	res = next(t, res, rs, []Directive{accept})
	if it := item(t, res, "td-A"); it.Outcome != OutcomeVariance || it.Variance != 5 {
		t.Fatalf("accepted: %+v", it)
	}
	if g := res.Groups[0]; g.Members[0].RecordID != "td-A" || g.Members[0].Role != "left" {
		t.Errorf("the tender leads its group: %+v", g)
	}
	res = next(t, res, rs, []Directive{accept}) // it stands while nothing changes
	check(t, res, map[string]string{})
	extra := onIntent("c2", "A", "capture", 7, day(2, 10))
	res = next(t, res, rs, []Directive{accept}, extra) // and while the order says the same
	if it := item(t, res, "td-A"); it.Variance != 5 || verdict(t, res, "t-c2") != "unmatched/exceeds_tender/unmatched_provider_transaction 7" {
		t.Fatalf("something else on the intent: %+v %s", it, verdict(t, res, "t-c2"))
	}
	for range 3 {
		res = next(t, res, rs, []Directive{accept}, tender("A", 2, 100, 60))
		if got := verdict(t, res, "td-A"); got != "unmatched/captures_differ/unmatched_order 100" {
			t.Fatalf("the decision was applied to another amount: %s", got)
		}
		if !reflect.DeepEqual(res.Unapplied, []Unapplied{{"d1", "subject_revised"}}) {
			t.Fatalf("unapplied: %+v", res.Unapplied)
		}
	}
	// A new decision about the new amounts holds: 40 is left, 95 and 7 were kept.
	again := Directive{ID: "d2", Kind: "accept_variance", Subjects: []string{"td-A", "t-c", "t-c2"}, Revisions: map[string]int{"td-A": 2}}
	res = next(t, res, rs, []Directive{accept, again})
	if it := item(t, res, "td-A"); it.Variance != -62 {
		t.Fatalf("decided again: %+v", it)
	}
	// Revoked: the group is taken apart.
	res = next(t, res, rs, []Directive{accept})
	if got := verdict(t, res, "td-A"); got != "unmatched/captures_differ/unmatched_order 100" {
		t.Fatalf("revoked: %s", got)
	}
}

func TestAPersonCanSeparateATenderFromACapture(t *testing.T) {
	rs := rules(t, starter)
	res := next(t, nil, rs, nil, tender("A", 1, 100, 0), onIntent("c", "A", "capture", 100, day(1, 10)))
	res = next(t, res, rs, []Directive{{ID: "d", Kind: "force_unmatch", Subjects: []string{"td-A", "t-c"}}})
	check(t, res, map[string]string{"td-A": "unmatched/capture_not_reported/unmatched_order 100",
		"t-c": "unmatched/forbidden_by_directive/unmatched_provider_transaction 100"})
	res = run(t, Input{Rules: rs, Records: []Record{order("X", 100, day(1, 1))}, Base: res.OpenItems,
		Directives: []Directive{{ID: "e", Kind: "force_match", Subjects: []string{"td-A", "o-X"},
			Revisions: map[string]int{"td-A": 1}}}})
	if !reflect.DeepEqual(res.Unapplied, []Unapplied{{"e", "tender_needs_transactions"}}) {
		t.Errorf("a tender with an order: %+v", res.Unapplied)
	}
}

// However the same records are split over runs, and in whatever order they come, the end is the same: every
// tender in the group it would be in had all of it arrived at once.
func TestTendersEndTheSameWhateverTheArrival(t *testing.T) {
	rs := storeRules(t, 180)
	findings := func(res *Result) string {
		var out []string
		for _, f := range res.Findings {
			out = append(out, fmt.Sprint(f.RecordID, " ", f.Kind, " ", f.Reason, " ", f.Amount))
		}
		return strings.Join(out, "\n")
	}
	groups := func(items []OpenItem) string {
		type row struct{ ID, State, Tender string }
		var out []row
		for _, o := range items {
			if o.Record.Kind == KindOrderTender || o.Record.Fields["payment_reference"] != "" {
				out = append(out, row{fmt.Sprint(o.Record.ID, " ", o.Record.Revision), o.State, o.Tender})
			}
		}
		b, _ := json.Marshal(out)
		return string(b)
	}
	for seed := range uint64(400) {
		r := rand.New(rand.NewPCG(seed, 11))
		var records []Record
		for o := range 4 {
			id := fmt.Sprint("O", o)
			captured, refunded, rev := int64(0), int64(0), 1
			records = append(records, tender(id, rev, 0, 0))
			for n := range r.IntN(5) {
				rev++
				at, ext := day(2+n, r.IntN(24)), fmt.Sprint(id, "-", n)
				amount := int64(1 + r.IntN(3))
				if captured-refunded >= amount && r.IntN(2) == 0 {
					refunded += amount
					records = append(records, onIntent(ext, id, "refund", -amount, at))
				} else {
					captured += amount
					records = append(records, onIntent(ext, id, "capture", amount, at))
				}
				if r.IntN(6) == 0 { // the provider and the store disagree
					records = records[:len(records)-1]
				}
				records = append(records, tender(id, rev, captured, refunded))
				if r.IntN(5) == 0 {
					last := records[len(records)-2]
					if last.Kind == KindProviderTransaction { // the provider corrects a field
						records = append(records, with(last, func(c *Record) { c.ID, c.Revision = c.ID+"+", c.Revision+1 }))
					}
				}
			}
		}
		// A payout pays some of the captures out.
		var paid int64
		in := map[string]bool{}
		for i, x := range records {
			if x.TxnKind == "capture" && (in[x.ExternalID] || x.Revision == 1 && r.IntN(3) == 0) {
				if records[i] = with(x, func(c *Record) { c.Fields["payout_external_id"] = "P" }); !in[x.ExternalID] {
					in[x.ExternalID], paid = true, paid+x.Amount
				}
			}
		}
		if paid > 0 {
			records = append(records, payout("P", -paid, day(9, 0)), bankLine("b", paid, day(9, 0)))
		}
		once := next(t, nil, rs, nil, records...)
		want, wantFindings := groups(once.OpenItems), findings(once)
		shuffled := slices.Clone(records)
		r.Shuffle(len(shuffled), func(i, j int) { shuffled[i], shuffled[j] = shuffled[j], shuffled[i] })
		// Ingestion never delivers a record's older revision after a newer one.
		seen := map[string]int{}
		shuffled = slices.DeleteFunc(shuffled, func(x Record) bool {
			k := x.naturalKey()
			stale := x.Revision < seen[k]
			seen[k] = max(seen[k], x.Revision)
			return stale
		})
		var res *Result
		for len(shuffled) > 0 {
			n := 1 + r.IntN(min(4, len(shuffled)))
			res = next(t, res, rs, nil, shuffled[:n]...)
			shuffled = shuffled[n:]
		}
		if got := groups(res.OpenItems); got != want {
			t.Fatalf("seed %d:\n got %s\nwant %s", seed, got, want)
		}
		if got := findings(res); got != wantFindings {
			t.Fatalf("seed %d: findings\n got %s\nwant %s", seed, got, wantFindings)
		}
	}
}

func TestTendersComeFromTheOrder(t *testing.T) {
	line := snapshot.Line{AccountID: "store", RecordID: "o1", Revision: 3, TenderIDs: []string{"x1", "x2", "x3"},
		Record: &parse.Record{Kind: parse.KindOrder, ExternalID: "COS-7", Currency: "BDT", Order: &parse.Order{OrderedAt: day(1, 1),
			Amount: 900, Tenders: []parse.Tender{
				{Index: 1, Kind: parse.TenderGiftCard, StoredValueID: "g", Amount: 100, Captured: 100},
				{Index: 2, Kind: parse.TenderProvider, ProviderAccountID: "psp", PaymentIntentID: "PI", Amount: 500, Captured: 300, Refunded: 50},
				{Index: 3, Kind: parse.TenderProvider, ProviderAccountID: "psp2", PaymentIntentID: "PJ", Amount: 300}}}}}
	got := FromSnapshot(line)
	if len(got) != 2 {
		t.Fatalf("%d records, want one per provider tender", len(got))
	}
	want := Record{ID: "x2", Revision: 3, Kind: KindOrderTender, AccountID: "store", ExternalID: "COS-7#2", Currency: "BDT",
		Amount: 250, Captured: 300, Refunded: 50, At: day(1, 1), Fields: map[string]string{"order_reference": "COS-7",
			"payment_reference": "PI", "provider_account_id": "psp"}}
	if !reflect.DeepEqual(got[0], want) {
		t.Errorf("got  %+v\nwant %+v", got[0], want)
	}
	line.Record.Order.Tenders, line.TenderIDs = nil, nil
	if got := FromSnapshot(line); len(got) != 1 || got[0].Kind != KindOrder {
		t.Errorf("an imported order stays one record: %+v", got)
	}
}

func TestTenderSection(t *testing.T) {
	_, canon, _, err := ParseRuleSet([]byte(starter), Ceiling{AbsMinor: 100})
	if err != nil || jsonHas(canon, "tenders") {
		t.Errorf("a definition without the section keeps its hash: %s %v", canon, err)
	}
	for days, ok := range map[int]bool{0: false, 1: true, 730: true, 731: false} {
		_, _, _, err := ParseRuleSet(fmt.Appendf(nil, `{"format": 1, "rules": [], "payouts": {"enabled": false, "bank_window_days": 0},
			"tenders": {"hold_days": %d}}`, days), Ceiling{})
		if (err == nil) != ok || err != nil && !errors.Is(err, ErrInvalidRuleSet) {
			t.Errorf("hold_days %d: %v", days, err)
		}
	}
}

func jsonHas(b []byte, key string) bool {
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	_, ok := m[key]
	return ok
}

func TestFactsLeaveOutTendersNothingWasCapturedOn(t *testing.T) {
	records, _ := factsOf(t, run(t, Input{Rules: rules(t, starter), Records: []Record{tender("A", 1, 0, 0), order("Z", 0, day(1, 1)),
		tender("B", 1, 100, 0)}}))
	if len(records) != 1 || records[0].Kind != KindOrderTender || records[0].Outcome != OutcomeUnmatched {
		t.Errorf("facts: %+v", records)
	}
}

func TestSumsStopAtTheEdgeOfTheRange(t *testing.T) {
	list := []*Record{{Amount: math.MaxInt64}, {Amount: 100}}
	if n, _, ok := addUpTo(list, 100); ok || n != 0 {
		t.Errorf("a sum that overflowed agreed with %d records", n)
	}
	list = []*Record{{Amount: -math.MaxInt64}, {Amount: -100}}
	if n, _, ok := addUpTo(list, -100); ok || n != 0 {
		t.Errorf("a sum that underflowed agreed with %d records", n)
	}
}

// A capture the provider corrects after its payout was paid does not wait for that payout again, unless the
// correction moves it to another one.
func TestACorrectedCaptureKeepsItsPayout(t *testing.T) {
	rs := rules(t, starter)
	inPayout := func(rev int, id string) Record {
		return with(onIntent("c", "A", "capture", 100, day(1, 10)), func(r *Record) {
			r.ID, r.Revision, r.Fields["payout_external_id"] = fmt.Sprint("t-c", rev), rev, id
		})
	}
	paid := next(t, nil, rs, nil, tender("A", 1, 100, 0), inPayout(1, "P"), payout("P", -100, day(3, 0)), bankLine("b", 100, day(3, 0)))
	for id, want := range map[string]string{"P": StateMatched, "Q": StateSettled} {
		res := next(t, paid, rs, nil, inPayout(2, id))
		i := slices.IndexFunc(res.OpenItems, func(o OpenItem) bool { return o.Record.ID == "t-c2" })
		if i < 0 || res.OpenItems[i].State != want {
			t.Errorf("now in payout %s: %+v, want %s", id, res.OpenItems, want)
		}
	}
}

// storeRules is starter for a scope with the store's own orders.
func storeRules(t *testing.T, hold int) RuleSet {
	rs := rules(t, starter)
	rs.Tenders = &TenderRule{HoldDays: hold}
	return rs
}

func TestAnApprovalThatComesLateIsRefused(t *testing.T) {
	for _, kind := range []string{"accept_variance", "force_match"} {
		rs := storeRules(t, 180)
		res := next(t, nil, rs, nil, tender("A", 1, 100, 0), onIntent("c", "A", "capture", 95, day(1, 10)))
		res = next(t, res, rs, nil, tender("A", 2, 195, 0))
		// Approved after the order changed, for what it said before.
		d := Directive{ID: "d", Kind: kind, Subjects: []string{"td-A", "t-c"}, Revisions: map[string]int{"td-A": 1}}
		for reason, revs := range map[string]map[string]int{"subject_revised": d.Revisions, "tender_revision_missing": nil} {
			d.Revisions = revs
			got := next(t, res, rs, []Directive{d})
			if v := verdict(t, got, "td-A"); v != "unmatched/capture_not_reported/unmatched_order 195" {
				t.Errorf("%s: amounts nobody saw were settled: %s", kind, v)
			}
			if !reflect.DeepEqual(got.Unapplied, []Unapplied{{"d", reason}}) {
				t.Errorf("%s: unapplied %+v, want %s", kind, got.Unapplied, reason)
			}
		}
	}
}

func TestAPayoutDoesNotTakeWhatArrivedBeforeItsOrder(t *testing.T) {
	inP := func(r Record) Record {
		return with(r, func(r *Record) { r.Fields["payout_external_id"] = "P" })
	}
	none := rules(t, `{"format": 1, "rules": [], "payouts": {"enabled": true, "bank_window_days": 5}, "tenders": {"hold_days": 180}}`)
	for name, rs := range map[string]RuleSet{"no rules": none, "a rule for captures only": storeRules(t, 180)} {
		res := next(t, nil, rs, nil, inP(onIntent("c", "A", "capture", 100, day(1, 10))), inP(onIntent("r", "A", "refund", -30, day(2, 10))),
			payout("P", -70, day(3, 0)), bankLine("b", 70, day(3, 0)))
		check(t, res, map[string]string{"p-P": "matched/payout_settled", "b-b": "matched/payout_settled",
			"t-c": "unmatched/no_tender/unmatched_provider_transaction 100", "t-r": "unmatched/no_tender/unmatched_provider_transaction -30"})
		res = next(t, res, rs, nil, tender("A", 2, 100, 30))
		check(t, res, map[string]string{"td-A": byIntent, "t-c": byIntent, "t-r": byIntent})
		if len(res.Findings) != 0 {
			t.Errorf("%s: %+v", name, res.Findings)
		}
	}
	// A scope without store orders keeps absorbing them.
	plain := rules(t, `{"format": 1, "rules": [], "payouts": {"enabled": true, "bank_window_days": 5}}`)
	res := next(t, nil, plain, nil, inP(onIntent("c", "A", "capture", 70, day(1, 10))), payout("P", -70, day(3, 0)), bankLine("b", 70, day(3, 0)))
	if got := verdict(t, res, "t-c"); got != "matched/payout_settled" {
		t.Errorf("without store orders: %s", got)
	}
}

// A capture nobody can explain stays a finding after its tender has left, whoever comes for it.
func TestAnUnexplainedCaptureOutlivesItsTender(t *testing.T) {
	c2 := with(onIntent("c2", "A", "capture", 100, day(2, 10)), func(r *Record) {
		r.Fields["order_reference"], r.Fields["payout_external_id"] = "X", "P"
	})
	exclude := []Directive{{ID: "x", Kind: "exclude_record", Subjects: []string{"td-A"}}}
	for name, c := range map[string]struct {
		hold     int
		captured int64
		ds       []Directive
	}{"held for long enough": {2, 100, nil}, "excluded": {180, 100, exclude}, "never captured": {2, 0, nil}} {
		for _, rs := range []RuleSet{storeRules(t, c.hold), rules(t, starter)} {
			if rs.Tenders == nil && c.hold == 2 {
				continue // the default is longer
			}
			records := []Record{tender("A", 1, c.captured, 0), c2}
			if c.captured > 0 && c.ds == nil {
				records = append(records, onIntent("c1", "A", "capture", 100, day(1, 10)))
			}
			res := next(t, nil, rs, c.ds, records...)
			res = next(t, res, rs, c.ds)
			if slices.ContainsFunc(res.OpenItems, func(o OpenItem) bool { return o.Record.ID == "td-A" }) {
				t.Fatalf("%s: the tender is still there", name)
			}
			res = next(t, res, rs, c.ds, payout("P", -100, day(3, 0)), bankLine("b", 100, day(3, 0)), order("X", 100, day(2, 9)))
			if got := verdict(t, res, "t-c2"); got != "unmatched/no_tender/unmatched_provider_transaction 100" {
				t.Errorf("%s: %s", name, got)
			}
		}
	}
}

func TestAnUnchangedGroupIsNotMatchedAgain(t *testing.T) {
	rs := storeRules(t, 180)
	res := next(t, nil, rs, nil, tender("A", 1, 100, 0), onIntent("c1", "A", "capture", 100, day(1, 10)), onIntent("c2", "A", "capture", 100, day(1, 11)))
	for range 3 {
		res = next(t, res, rs, nil)
		check(t, res, map[string]string{"t-c2": "unmatched/exceeds_tender/unmatched_provider_transaction 100"})
	}
	// A decision that leaves out the capture that matched is refused: nobody saw what it would settle.
	about := func(kind string, ids ...string) []Directive {
		return []Directive{{ID: "d", Kind: kind, Subjects: ids, Revisions: map[string]int{"td-A": 1}}}
	}
	extra := "unmatched/exceeds_tender/unmatched_provider_transaction 100"
	for _, ds := range [][]Directive{about("accept_variance", "t-c2", "td-A"), about("force_match", "td-A", "t-c2")} {
		for range 3 {
			res = next(t, res, rs, ds)
			check(t, res, map[string]string{"t-c2": extra})
			if !reflect.DeepEqual(res.Unapplied, []Unapplied{{"d", "transactions_missing"}}) {
				t.Fatalf("unapplied %+v", res.Unapplied)
			}
		}
		// The same when something else reopens the group.
		again := next(t, res, rs, ds, onIntent("r", "A", "refund", -1, day(3, 1)))
		if got := verdict(t, again, "t-c1"); got != byIntent || again.Unapplied[0].Reason != "transactions_missing" {
			t.Fatalf("the capture that matched was pushed out: %s %+v", got, again.Unapplied)
		}
	}
	// One that names them all is applied, once.
	all := about("accept_variance", "td-A", "t-c1", "t-c2")
	res = next(t, res, rs, all)
	if it := item(t, res, "td-A"); it.Outcome != OutcomeVariance || it.Variance != -100 {
		t.Fatalf("accepted: %+v", it)
	}
	res = next(t, res, rs, all)
	check(t, res, map[string]string{})
	if len(res.Unapplied) != 0 {
		t.Errorf("a decision in force is reported: %+v", res.Unapplied)
	}
}

// A decision that cannot be applied leaves a matched group alone, run after run.
func TestARefusedDecisionDoesNotReopen(t *testing.T) {
	rs := storeRules(t, 180)
	first := next(t, nil, rs, nil, tender("A", 1, 100, 0), onIntent("c", "A", "capture", 100, day(1, 10)), order("X", 5, day(1, 1)),
		tender("B", 2, 50, 0), with(onIntent("usd", "Z", "capture", 5, day(1, 1)), func(r *Record) { r.Currency = "USD" }))
	revs := map[string]int{"td-A": 1, "td-B": 1}
	for reason, ds := range map[string][]Directive{
		"with an order":          {{ID: "d", Kind: "force_match", Subjects: []string{"td-A", "t-c", "o-X"}, Revisions: revs}},
		"in another currency":    {{ID: "d", Kind: "force_match", Subjects: []string{"td-A", "t-c", "t-usd"}, Revisions: revs}},
		"with a revised tender":  {{ID: "d", Kind: "force_match", Subjects: []string{"td-A", "t-c", "td-B"}, Revisions: revs}},
		"of an excluded capture": {{ID: "d", Kind: "force_match", Subjects: []string{"td-A", "t-c"}, Revisions: revs}, {ID: "e", Kind: "exclude_record", Subjects: []string{"t-c"}}},
	} {
		res := first
		for range 3 {
			res = next(t, res, rs, ds)
			if slices.ContainsFunc(res.Items, func(i Item) bool { return i.RecordID == "td-A" }) {
				t.Errorf("%s: matched again", reason)
			}
		}
	}
	// Set apart and matched again by a person: the first stands until it is revoked, and it settles down.
	ds := []Directive{{ID: "a", Kind: "force_unmatch", Subjects: []string{"td-A", "t-c"}},
		{ID: "b", Kind: "force_match", Subjects: []string{"td-A", "t-c"}, Revisions: revs}}
	res := next(t, first, rs, ds)
	for range 2 {
		if got := verdict(t, res, "t-c"); got != "unmatched/forbidden_by_directive/unmatched_provider_transaction 100" {
			t.Errorf("set apart: %s", got)
		}
		res = next(t, res, rs, ds)
	}
}

func TestASecondTenderOnAMatchedIntentIsAmbiguous(t *testing.T) {
	rs := storeRules(t, 180)
	res := next(t, nil, rs, nil, tender("A", 1, 100, 0), onIntent("c", "A", "capture", 100, day(1, 10)))
	res = next(t, res, rs, nil, with(tender("B", 1, 100, 0), func(r *Record) { r.Fields["payment_reference"] = "pi-A" }))
	check(t, res, map[string]string{"td-A": "unmatched/ambiguous_payment_intent/unmatched_order 100",
		"td-B": "unmatched/ambiguous_payment_intent/unmatched_order 100",
		"t-c":  "unmatched/ambiguous_payment_intent/unmatched_provider_transaction 100"})
}

func TestTwoTransactionsOfOneTenderCannotBeSeparated(t *testing.T) {
	rs := storeRules(t, 180)
	ds := []Directive{{ID: "d", Kind: "force_unmatch", Subjects: []string{"t-c", "t-r"}}}
	res := next(t, nil, rs, nil, tender("A", 1, 100, 30), onIntent("c", "A", "capture", 100, day(1, 10)), onIntent("r", "A", "refund", -30, day(1, 11)))
	for range 2 {
		res = next(t, res, rs, ds)
		check(t, res, map[string]string{})
		if !reflect.DeepEqual(res.Unapplied, []Unapplied{{"d", "same_payment_intent"}}) {
			t.Errorf("unapplied: %+v", res.Unapplied)
		}
	}
}

// The finding on a tender names what it was compared with, so that a person can decide about both.
func TestAFindingNamesWhatItWasComparedWith(t *testing.T) {
	related := func(res *Result, id string) (out []string) {
		for _, f := range res.Findings {
			if f.RecordID == id {
				for _, r := range f.Related {
					out = append(out, fmt.Sprint(r.RecordID, " ", r.Revision))
				}
			}
		}
		return out
	}
	rs := storeRules(t, 180)
	res := next(t, nil, rs, nil, tender("A", 3, 100, 0), onIntent("c2", "A", "capture", 40, day(1, 11)), onIntent("c1", "A", "capture", 59, day(1, 10)))
	if got := related(res, "td-A"); !slices.Equal(got, []string{"t-c1 1", "t-c2 1"}) {
		t.Errorf("tender: %v", got)
	}
	res = next(t, res, rs, nil, onIntent("c3", "A", "capture", 1, day(1, 12)), onIntent("c4", "A", "capture", 5, day(1, 13)))
	for range 2 { // matched in this run, held in the next
		if got := related(res, "t-c4"); !slices.Contains(got, "td-A 3") || !slices.Contains(got, "t-c1 1") || len(got) != 4 {
			t.Errorf("extra capture: %v", got)
		}
		res = next(t, res, rs, nil)
	}
	// Two extras name each other, in the run they arrive in and in the next.
	res = next(t, nil, rs, nil, tender("C", 1, 100, 0), onIntent("k1", "C", "capture", 100, day(1, 1)))
	res = next(t, res, rs, nil, onIntent("k2", "C", "capture", 2, day(1, 2)), onIntent("k3", "C", "capture", 3, day(1, 3)))
	for range 2 {
		got := related(res, "t-k2")
		if slices.Sort(got); !slices.Equal(got, []string{"t-k1 1", "t-k3 1", "td-C 1"}) {
			t.Errorf("extra captures: %v", got)
		}
		res = next(t, res, rs, nil)
	}
	many := []Record{tender("B", 1, 1000, 0)}
	for i := range 60 {
		many = append(many, onIntent(fmt.Sprintf("m%02d", i), "B", "capture", 1, day(1, 10)))
	}
	if got := related(next(t, nil, rs, nil, many...), "td-B"); len(got) != 49 {
		t.Errorf("%d related, a directive takes 50 records", len(got))
	}
}
