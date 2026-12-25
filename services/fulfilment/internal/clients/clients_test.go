package clients

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func answering(t *testing.T, status int, contentType, body string) HTTP {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", contentType)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	return HTTP{Service: "inventory", URL: srv.URL, Timeout: 2 * time.Second,
		Client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

// Only the neighbour's own definite no may stop a handover; everything else leaves it open.
func TestOnlyADefiniteNoIsARefusal(t *testing.T) {
	const problem = "application/problem+json"
	for name, c := range map[string]struct {
		status     int
		typ, body  string
		ok, refuse bool
	}{
		"done":                     {200, "application/json", `{"id":"r1"}`, true, false},
		"refused":                  {409, problem, `{"code":"exceeds_reserved"}`, false, true},
		"not found":                {404, problem, `{"code":"not_found"}`, false, true},
		"a proxy's 404":            {404, "text/html", `<h1>404</h1>`, false, false},
		"a problem without a code": {409, problem, `{}`, false, false},
		"a strange code":           {409, problem, `{"code":"Test Person, 12 Example Road"}`, false, false},
		"our token is wrong":       {401, problem, `{"code":"unauthenticated"}`, false, false},
		"not our route":            {403, problem, `{"code":"forbidden"}`, false, false},
		"slow down":                {429, problem, `{"code":"busy"}`, false, false},
		"broken":                   {503, problem, `{"code":"busy"}`, false, false},
		"a redirect":               {307, "text/plain", ``, false, false},
		"unreadable":               {200, "application/json", `<html>`, false, false},
		"about something else":     {200, "application/json", `{"id":"r2"}`, false, false},
	} {
		i := &Inventory{answering(t, c.status, c.typ, c.body)}
		err := i.Ship(context.Background(), Call{}, "r1", "o1", "ref", nil)
		var no *Refused
		if (err == nil) != c.ok || errors.As(err, &no) != c.refuse {
			t.Errorf("%s: %v", name, err)
		}
	}
	gone := &Inventory{HTTP{Service: "inventory", URL: "http://127.0.0.1:1", Timeout: time.Second, Client: http.DefaultClient}}
	var no *Refused
	if err := gone.Ship(context.Background(), Call{}, "r1", "o1", "ref", nil); err == nil || errors.As(err, &no) {
		t.Errorf("no answer: %v", err)
	}
}

func TestContact(t *testing.T) {
	read := func(status int, body string) (Contact, error) {
		o := &Orders{answering(t, status, "application/json", body)}
		return o.Contact(context.Background(), Call{}, "o1")
	}
	c, err := read(200, `{"erased":false,"contact":{"email":"a@example.test","name":"Test Person","address":{"line1":"1 Example Road","city":"Dhaka","postal_code":"1207","country":"BD"}}}`)
	if err != nil || !c.HasAddress || c.Address.Name != "Test Person" || c.Address.Line1 != "1 Example Road" {
		t.Errorf("got %+v %v", c, err)
	}
	if c, err := read(200, `{"erased":false,"contact":{"email":"a@example.test","name":"Test Person"}}`); err != nil || c.HasAddress || c.Erased {
		t.Errorf("no address: %+v %v", c, err)
	}
	if c, err := read(200, `{"erased":true}`); err != nil || !c.Erased {
		t.Errorf("erased: %+v %v", c, err)
	}
	for _, body := range []string{`{}`, `{"erased":false}`, `{"erased":"Test Person"}`} { // never read as "no address"
		if _, err := read(200, body); err == nil {
			t.Errorf("%s was accepted", body)
		} else if strings.Contains(err.Error(), "Test Person") {
			t.Errorf("the error quotes the contact: %v", err)
		}
	}
}

// Only inventory's word about this location and this merchant lets a shopper collect there.
func TestOffersPickup(t *testing.T) {
	const good = `{"id":"l1","merchant_id":"m1","pickup_enabled":true,"status":"active"}`
	for name, c := range map[string]struct {
		status           int
		body             string
		offers, ok, said bool
	}{
		"offers pickup":    {200, good, true, true, false},
		"does not":         {200, strings.Replace(good, "true", "false", 1), false, true, false},
		"closed":           {200, strings.Replace(good, `"active"`, `"inactive"`, 1), false, true, false},
		"another location": {200, strings.Replace(good, "l1", "l2", 1), false, false, false},
		"another merchant": {200, strings.Replace(good, "m1", "m2", 1), false, false, false},
		"does not say":     {200, strings.Replace(good, `"pickup_enabled":true,`, "", 1), false, false, false},
		"unknown":          {404, `{"code":"not_found"}`, false, false, true},
	} {
		typ := "application/json"
		if c.status != 200 {
			typ = "application/problem+json"
		}
		i := &Inventory{answering(t, c.status, typ, c.body)}
		offers, err := i.OffersPickup(context.Background(), Call{MerchantID: "m1"}, "l1")
		var no *Refused
		if offers != c.offers || (err == nil) != c.ok || errors.As(err, &no) != c.said {
			t.Errorf("%s: %v %v", name, offers, err)
		}
	}
}
