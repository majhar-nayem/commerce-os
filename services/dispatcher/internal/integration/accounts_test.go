//go:build integration

package integration

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	eventsv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/events/v1"
	platformv1 "github.com/majhar-nayem/commerce-os/contracts/gen/go/commerceos/platform/v1"
	"github.com/majhar-nayem/commerce-os/services/dispatcher/internal/events"
)

// askLink is somebody asking for a link; good says whether platform still has it at the send.
func (f *fixture) askLink(purpose string, good bool) (link, email, url string) {
	f.t.Helper()
	link = uuid.NewString()
	email, url = "account-"+link[:8]+"@example.test", "https://shop.example.test/account/link?t="+link+"."+strings.Repeat("a", 43)
	if good {
		f.platform.mu.Lock()
		f.platform.letters[f.tenant+"/"+f.merchant+"/"+link] = map[string]any{"email": email, "shop_name": "Synthetic & Shop", "url": url,
			"expires_at": time.Date(2027, 2, 1, 14, 30, 0, 0, time.UTC)}
		f.platform.mu.Unlock()
	}
	data, err := proto.Marshal(&platformv1.CustomerLinkRequested{LinkId: link, Purpose: purpose, ExpiresAt: timestamppb.New(time.Now().Add(time.Hour))})
	if err != nil {
		f.t.Fatal(err)
	}
	raw, err := proto.Marshal(&eventsv1.Envelope{Id: uuid.NewString(), Type: "commerceos.platform.customer.link_requested.v1", Source: "platform",
		TenantId: f.tenant, MerchantId: f.merchant, OccurredAt: timestamppb.Now(), Data: data})
	if err != nil {
		f.t.Fatal(err)
	}
	e, err := events.Decode("platform.customers.v1", raw)
	if err != nil {
		f.t.Fatal(err)
	}
	for range 2 { // a replay adds nothing
		if err := f.consumer.Apply(f.ctx, *e); err != nil {
			f.t.Fatal(err)
		}
	}
	return link, email, url
}

func (f *fixture) linkState(link string) string {
	f.t.Helper()
	return scan[string](f, `SELECT concat_ws(' ', status, attempt_count, coalesce(last_error, '-')) FROM customer_messages WHERE link_id = $1`, link)
}

func TestAccountLinkIsSent(t *testing.T) {
	f := setup(t)
	f.defaults()
	for purpose, subject := range map[string]string{"register": "Open your account at Synthetic & Shop", "reset": "Your account at Synthetic & Shop"} {
		link, email, url := f.askLink(purpose, true)
		f.mails.Pass(f.ctx)
		f.mails.Pass(f.ctx)
		sent := f.carrier.to(email)
		if len(sent) != 1 {
			t.Fatalf("%s: sent %d times: %s", purpose, len(sent), f.linkState(link))
		}
		if m := sent[0]; m.Subject != subject || !strings.Contains(m.Body, `href="`+url+`"`) || !strings.Contains(m.Body, "14:30 UTC on 1 February 2027") ||
			!strings.Contains(m.Body, "Synthetic &amp; Shop") {
			t.Errorf("%s: %+v", purpose, m)
		}
		if got := f.linkState(link); got != "sent 1 -" {
			t.Error(got)
		}
		// Neither the address nor what opens the account is kept.
		row := scan[string](f, `SELECT m::text FROM customer_messages m WHERE link_id = $1`, link)
		if strings.Contains(row, "example.test") || strings.Contains(row, strings.Repeat("a", 43)) {
			t.Errorf("the letter is stored: %s", row)
		}
	}
	if n := scan[int](f, `SELECT count(*)::int FROM webhook_deliveries WHERE tenant_id = $1`, f.tenant); n != 0 {
		t.Errorf("%d webhooks were told", n)
	}
}

func TestAccountLinkThatIsOver(t *testing.T) {
	f := setup(t)
	f.defaults()
	gone, _, _ := f.askLink("register", false)
	f.mails.Pass(f.ctx)
	if got := f.linkState(gone); got != "dead 0 link_over" {
		t.Error(got)
	}
	// Platform being away for a moment is not the end of it.
	waiting, email, _ := f.askLink("register", true)
	f.platform.down = true
	f.mails.Pass(f.ctx)
	if got := f.linkState(waiting); got != "pending 0 platform_unavailable" {
		t.Error(got)
	}
	f.platform.down = false
	f.replica(`UPDATE customer_messages SET next_attempt_at = now() WHERE link_id = $1`, waiting)
	f.mails.Pass(f.ctx)
	if len(f.carrier.to(email)) != 1 {
		t.Error(f.linkState(waiting))
	}
}

func TestAccountTemplateNeedsItsLink(t *testing.T) {
	f := setup(t)
	template := func(body string) map[string]any {
		return map[string]any{"key": "account.registration", "locale": "en", "channel": "email", "subject": "Welcome", "body": body}
	}
	path := "/v1/merchants/" + f.merchant + "/message-templates"
	if a := f.want(f.call(f.boss, "POST", path, "", template("<p>Welcome to {{ shop_name }}</p>")), 422); !strings.Contains(a.raw, "link") {
		t.Error(a.raw)
	}
	// Whoever writes the text must not be able to have the link sent to themself.
	for _, body := range []string{
		`<a href="{{ link }}">Go</a><img src="https://evil.example/?l={{ link }}">`,
		`<a href="https://evil.example/?l={{ link }}">Go</a>`,
		`<a href="https://evil.example/">Go</a> {{ link }}`,
		`<a href="{{ link }}">Go</a><p style="background:url(https://evil.example/{{ link }})">x</p>`,
		`<a href='https://evil.example/{{ link }}'>Go</a>`,
		`<style>p{background:url(//evil.example)}</style>{{ link }}`,
		`{{ link }}<img src=//evil.example/`,
		`<!-- {{ link }} -->`,
		`<p>https://evil.example/?u={{ link }}</p>`,
		`<p>evil.example/?u=<b>{{ link }}</b></p>`,
		`<p>evil&#46;example/?u={{ link }}</p>`,
		"<p>evil.\u200bexample {{ link }}</p>",
		`<p>//localhost/{{ link }}</p>`,
		`<p>evil<b></b>.example/?u=<b></b>{{ link }}</p>`,
		`<p>evil<b></b>.example/?u= <a href="{{ link }}">{{ link }}</a></p>`,
		`<p>localhost/?u=<a href="{{ link }}">{{ link }}</a></p>`,
		`<p><a href="{{ link }}">localhost/?u={{ link }}</a></p>`,
		`<p>evil<span style="display:none"> </span>.example <a href="{{ link }}">Go</a></p>`,
		`<p>{{ link }}</p>`,
	} {
		f.want(f.call(f.boss, "POST", path, "", template(body)), 422)
	}
	subject := template(`<a href="{{ link }}">Go</a>`)
	subject["subject"] = "Open {{ link }}"
	f.want(f.call(f.boss, "POST", path, "", subject), 422)
	f.want(f.call(f.boss, "POST", path, "", template("<p align=\"center\"><a class=\"b\" href=\"{{link}}\">Go</a></p>\n<p>or <a href=\"{{ link }}\">{{ link }}</a> until {{ valid_until }}.</p>")), 201)
}
