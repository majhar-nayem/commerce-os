# storefront

The reference shop: browse, search, fill a bag, check out as a guest and pay. A server-rendered
Next.js app that owns nothing and keeps nothing: it is a client of the shop API that the
[edge](../../services/edge/README.md) opens at `/api/v1/storefront`, and any other client can do the same.

Spec: WF-20 (guests), WF-21 (browsing and search), WF-22 (cart), WF-23 (checkout and payment). Next.js 16, React 19; no component library, no client state library.

## What is in it

| Page | For |
|---|---|
| `/` | everything in the shop, searched, filtered and sorted by its address, so a view can be shared |
| `/products/:handle` | one product; `?v=<sku>` is the variant on show |
| `/bag` | quantities, what sold out, what went off sale |
| `/checkout` | address, delivery, code, and what it all comes to |
| `/checkout/pay`, `/checkout/return` | the provider's own form, and waiting for what it says |
| `/order` | the last order of this browser |

## Decisions

| Rule | How |
|---|---|
| Money is never added up here | Every price, sum and total is part of a quote of the pricing service. Amounts stay strings or `bigint` in minor units until they are text. |
| Nobody pays an amount they did not see | Checkout accepts the shop's quote for the shopper only when it equals the total that was on the page. Otherwise the next page shows the new total and asks. |
| Card data never comes here | The payment form is the provider's, in its own frame, and the content security policy lets scripts in from nowhere else. A secret provider key in the settings stops the app from starting. |
| What the provider's page says is not proof | Back from the payment, the shop asks the checkout service, which asks the provider. Only its answer makes an order; "not known yet" is shown as that. |
| Twice is once | The checkout's idempotency key is made of what is asked, so a double click or a retry after a lost answer finds the same checkout. An earlier checkout lets go of its goods first. |
| Whoever paid hears of it | A shopper who closed the page after paying is taken from their bag or checkout to the order, and cannot pay for it again. A checkout is forgotten only once the shop says it let go. |
| The browser holds keys, not data | Bag, checkout and last order are ids with their tokens in HttpOnly cookies (`__Host-` on https). No name or address is in them. Pages reach the API through this server only. |
| A page survives what it can do without | Pictures, stock and category names may be missing from a page. Prices may not: then it says that the shop is not answering. |
| No photographs needed | A product whose attributes name a cloth is drawn as SVG in its colours. One with photographs shows those. |
| Usable by everybody | Plain links and forms, visible focus, 320 px, light and dark. The browser tests scan every page but the provider's form with axe for WCAG 2.2 AA; that finds many faults, not all. |

## Settings

| | |
|---|---|
| `STOREFRONT_EDGE_URL`, `STOREFRONT_SHOP` | the edge, and the merchant's shop handle |
| `STOREFRONT_EDGE_TOKEN`, `STOREFRONT_TRUSTED_PROXIES` | let the edge limit each shopper: the token of its `EDGE_STOREFRONT_TOKEN`, and how many proxies in front name the shopper's address. With the token and no proxy, nobody is limited. **Without the token all shoppers are one to the edge and share one shopper's limits**: set it anywhere but on your own machine. |
| `STOREFRONT_PUBLIC_URL` | where shoppers reach it; https makes cookies secure |
| `STOREFRONT_STRIPE_PUBLISHABLE_KEY`, `STOREFRONT_STRIPE_JS_URL` | the provider's `pk_` key; the script is Stripe's unless a sandbox is named |
| `STOREFRONT_MEDIA_URL` | where product photographs are served from |
| `STOREFRONT_COUNTRIES`, `STOREFRONT_LOCALE`, `STOREFRONT_TAGLINE` | `BD`, `en-BD`, none |

## Running and testing

```
deploy/compose/up.sh                  # everything, with a demo shop, at http://localhost:3001
pnpm --filter @commerceos/storefront test
apps/storefront/scripts/e2e.sh        # browser tests; they buy the last of some things: fresh stack only
```

The browser tests buy, get declined, get asked by the bank, change their mind and race for the last
two of something; the last one follows an order through the provider's report and the bank statement
until reconciliation finds nothing left over.

## Open

- Customer accounts: sign-in, order history, saved addresses, merging bags (WF-20 A1, WF-22). An
  order can be looked at from the browser that placed it, for a week.
- Returns, the help centre and reviews; more than one language; structured data and a sitemap.
- Search results carry no picture, so each product is fetched for its own and kept for 30 seconds.
- Gift cards and store credit: the API takes them, no page does.
- Checked against the payment sandbox of this repository only, not against Stripe.
