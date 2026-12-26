// Package messages writes to customers about their orders: templates people edit, one message per event
// and template (INV-N-4), and a worker that reads the recipient at the send and keeps only what proves it.
package messages

import (
	"maps"
	"slices"
)

// Key is a kind of message: when it is sent is fixed here, what it says is up to its template. All of
// them are about an order the customer placed or an account they asked for, so none needs marketing consent.
type Key struct {
	Key       string            `json:"key"`
	When      string            `json:"when"`
	Category  string            `json:"category"`
	Variables []string          `json:"variables"`
	Sample    map[string]string `json:"sample"` // synthetic, for previews
	subject   string
	body      string
	must      string // a variable the body cannot do without
}

// Variables every message about an order has. They come from the order at the send, not from the event.
var common = map[string]string{
	"customer_name": "Sample Customer",
	"order_number":  "SAMPLE-1001",
	"order_total":   "120.00 USD",
}

var parcel = map[string]string{"carrier": "sandbox", "tracking_number": "SAMPLE-TRACK-1", "item_count": "2"}

// Catalogue lists the kinds of message, with the text install-defaults starts from.
var Catalogue = []Key{
	key("order.confirmation", "an order is placed", nil,
		"Order {{ order_number }} received",
		"Thank you for your order {{ order_number }}. The total is {{ order_total }}. We will write again when it is on its way."),
	key("order.cancelled", "an order is cancelled", nil,
		"Order {{ order_number }} cancelled",
		"Your order {{ order_number }} has been cancelled."),
	key("return.approved", "a return is approved", nil,
		"Return for order {{ order_number }} approved",
		"Your return for order {{ order_number }} has been approved. You can now give the items back."),
	key("return.rejected", "a return is rejected", nil,
		"Return for order {{ order_number }} not accepted",
		"We could not accept your return for order {{ order_number }}. Please contact us if you have a question."),
	key("return.received", "returned goods arrive", nil,
		"Your return for order {{ order_number }} arrived",
		"We have received your return for order {{ order_number }} and will check it now."),
	key("refund.issued", "a refund has gone back to how the order was paid", map[string]string{"refund_amount": "35.00 USD"},
		"Refund for order {{ order_number }}",
		"We have refunded {{ refund_amount }} for order {{ order_number }}. It can take a few days to show on your account."),
	key("store_credit.issued", "returned goods became store credit", map[string]string{"credit_amount": "35.00 USD"},
		"Store credit for order {{ order_number }}",
		"We have added {{ credit_amount }} of store credit for order {{ order_number }}."),
	key("shipment.dispatched", "a parcel leaves", parcel,
		"Order {{ order_number }} is on its way",
		"A parcel with {{ item_count }} item(s) of your order {{ order_number }} is on its way with {{ carrier }}. Tracking number: {{ tracking_number }}."),
	key("shipment.delivered", "a parcel is delivered", parcel,
		"Order {{ order_number }} delivered",
		"A parcel of your order {{ order_number }} has been delivered."),
	key("pickup.ready", "an order can be collected", map[string]string{"collect_by": "1 February 2027"},
		"Order {{ order_number }} is ready to collect",
		"Your order {{ order_number }} is ready. Please collect it by {{ collect_by }}."),
	key("pickup.expired", "nobody collected an order in time", nil,
		"Order {{ order_number }} was not collected",
		"Your order {{ order_number }} was not collected in time. Please contact us if you still want it."),
	account("account.registration", "somebody wants to open an account",
		"Open your account at {{ shop_name }}",
		"Somebody gave this address to open an account at {{ shop_name }}. If that was you, choose a password here:"),
	account("account.password_reset", "somebody with an account asks for a link",
		"Your account at {{ shop_name }}",
		"Somebody asked to sign in to your account at {{ shop_name }} with a new password. If that was you, choose one here:"),
}

// account is a message to an address that may have no account yet, so it greets nobody by name.
func account(name, when, subject, text string) Key {
	k := Key{Key: name, When: when, Category: "transactional", subject: subject, must: "link",
		body: "<p>Hello,</p>\n<p>" + text + "</p>\n<p><a href=\"{{ link }}\">{{ link }}</a></p>\n" +
			"<p>The link works once, until {{ valid_until }}. If it was not you, do nothing: nobody can use it without this message.</p>\n",
		Sample: map[string]string{"shop_name": "Sample Shop", "link": "https://shop.example.com/account/link?t=SAMPLE", "valid_until": "14:30 UTC on 1 February 2027"}}
	k.Variables = slices.Sorted(maps.Keys(k.Sample))
	return k
}

func key(name, when string, own map[string]string, subject, text string) Key {
	k := Key{Key: name, When: when, Category: "transactional", Sample: map[string]string{}, subject: subject,
		body: "<p>Hello {{ customer_name }},</p>\n<p>" + text + "</p>\n"}
	for _, vars := range []map[string]string{common, own} {
		for v, sample := range vars {
			k.Variables = append(k.Variables, v)
			k.Sample[v] = sample
		}
	}
	slices.Sort(k.Variables)
	return k
}

// Find returns the kind of message with that key.
func Find(name string) (Key, bool) {
	i := slices.IndexFunc(Catalogue, func(k Key) bool { return k.Key == name })
	if i < 0 {
		return Key{}, false
	}
	return Catalogue[i], true
}
