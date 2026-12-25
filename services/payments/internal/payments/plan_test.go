package payments

import (
	"os"
	"regexp"
	"testing"
	"time"

	"github.com/majhar-nayem/commerce-os/services/payments/internal/provider"
)

// transitions reads the status graph from the migration, so the code and the database share one source.
func transitions(t *testing.T) map[[2]string]bool {
	t.Helper()
	sql, err := os.ReadFile("../../../../db/payments/0001_init.sql")
	if err != nil {
		t.Fatal(err)
	}
	out := map[[2]string]bool{}
	for _, m := range regexp.MustCompile(`(?m)^  \('([a-z_]+)',\s+'([a-z_]+)'\)`).FindAllStringSubmatch(string(sql), -1) {
		out[[2]string{m[1], m[2]}] = true
	}
	if len(out) != 14 {
		t.Fatalf("read %d transitions", len(out))
	}
	return out
}

// Whatever is recorded and whatever the provider reports, a plan only takes allowed steps, never lowers
// an amount, and keeps INV-PAY-1.
func TestPlanIsAlwaysLegal(t *testing.T) {
	allowed := transitions(t)
	const amount = 100
	states := []Intent{
		{Status: created}, {Status: requiresAction}, {Status: authorised, Authorised: 100}, {Status: authorised, Authorised: 60},
		{Status: partiallyCaptured, Authorised: 100, Captured: 40}, {Status: captured, Authorised: 100, Captured: 100},
		{Status: voided, Authorised: 100}, {Status: failed}, {Status: closed, Authorised: 100, Captured: 40},
	}
	statuses := []string{provider.RequiresPaymentMethod, provider.RequiresAction, provider.Processing, provider.Authorised,
		provider.Captured, provider.Canceled}
	for _, i := range states {
		i.Amount = amount
		for _, status := range statuses {
			for _, received := range []int64{0, 30, 40, 70, 100, 130} {
				for _, capturable := range []int64{0, 30, 60, 100} {
					for _, expired := range []bool{false, true} {
						snap := provider.Intent{Status: status, Amount: amount, Received: received, Capturable: capturable, Expired: expired}
						at := i
						for _, st := range plan(i, snap) {
							another := at.Status == partiallyCaptured && st.status == partiallyCaptured && st.captured > at.Captured
							if !another && !allowed[[2]string{at.Status, st.status}] {
								t.Fatalf("%s → %s is not allowed (%+v, %+v)", at.Status, st.status, i, snap)
							}
							if st.captured < at.Captured || st.authorised < at.Authorised || st.authorised > amount || st.captured > st.authorised {
								t.Fatalf("amounts %+v after %+v (%+v)", st, at, snap)
							}
							if st.status == captured && st.captured != amount || st.status == partiallyCaptured && st.captured == 0 {
								t.Fatalf("status and amount disagree: %+v (%+v, %+v)", st, i, snap)
							}
							at.Status, at.Authorised, at.Captured = st.status, st.authorised, st.captured
						}
					}
				}
			}
		}
	}
}

func TestPlan(t *testing.T) {
	cases := []struct {
		name string
		i    Intent
		snap provider.Intent
		want string // the last status, or "" for no step
	}{
		{"paid", Intent{Status: created, Amount: 100}, provider.Intent{Status: provider.Captured, Received: 100}, captured},
		{"seen late: authorised and partly captured", Intent{Status: created, Amount: 100},
			provider.Intent{Status: provider.Authorised, Capturable: 60, Received: 40}, partiallyCaptured},
		{"captured in part, the rest released", Intent{Status: created, Amount: 100}, provider.Intent{Status: provider.Captured, Received: 40}, closed},
		{"an old snapshot changes nothing", Intent{Status: captured, Amount: 100, Authorised: 100, Captured: 100},
			provider.Intent{Status: provider.Authorised, Capturable: 100}, ""},
		{"voided", Intent{Status: authorised, Amount: 100, Authorised: 100}, provider.Intent{Status: provider.Canceled}, voided},
		{"expired", Intent{Status: authorised, Amount: 100, Authorised: 100}, provider.Intent{Status: provider.Canceled, Expired: true}, failed},
		{"nothing authorised is not an authorisation", Intent{Status: created, Amount: 100}, provider.Intent{Status: provider.Authorised}, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := ""
			if steps := plan(c.i, c.snap); len(steps) > 0 {
				got = steps[len(steps)-1].status
			}
			if got != c.want {
				t.Fatalf("got %q, want %q", got, c.want)
			}
		})
	}
}

func TestViewShowsAPartialAuthorisation(t *testing.T) {
	if v := view(Intent{Status: authorised, Amount: 100, Authorised: 60}, false); v.AmountMinor != "60" || v.Status != provider.Authorised {
		t.Fatalf("a partial authorisation passed for the price: %+v", v)
	}
}

func TestBackoff(t *testing.T) {
	for tries, want := range map[int]time.Duration{0: 5 * time.Second, 1: 5 * time.Second, 3: 20 * time.Second, 1 << 40: time.Hour} {
		if got := backoff(tries, 5*time.Second, time.Hour); got != want {
			t.Errorf("backoff(%d) = %s, want %s", tries, got, want)
		}
	}
}
