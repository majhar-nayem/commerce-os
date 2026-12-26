# payments

Moves money: payment intents, captures, voids and refunds at the payment provider. It is the only service
that holds write-scoped provider keys (ADR-003), and it never sees a card number: shoppers type their card
into the provider's own hosted fields.

Spec: Part 05 §5.14.6 (PAY-1..4, INV-PAY-1..4), sagas S3 (unknown outcomes), S7 (capture per parcel) and
S9 (orphaned payments), WF-32, ADR-003, schema `db/payments/` (Part 08 §8.24.1).

## How it fits together

```
checkout ──▶ POST /internal/v1/payment-intents          one intent per Idempotency-Key ──▶ Stripe
checkout ──▶ GET  …/{id}                                 asks Stripe, then answers (PAY-1)
checkout ──▶ POST …/{id}/cancel                          cancel, void or refund, whichever it takes (S9)
orders, exceptions ──▶ payments.commands.v1 (or HTTP) ─▶ captures / refunds row ──▶ worker ──▶ Stripe
Stripe   ──▶ POST /webhooks/{account}                    verified, stored, "look now": never believed
worker   ──▶ due intents, captures, refunds              ask Stripe, finish what is open
         ──▶ checkout GET …/checkouts/{id}/order         does an order stand on this money? (S9)
relay    ──▶ Kafka payments.v1, keyed by payment intent
```

A request is written down before the provider is called. If the process dies at any point, a worker picks
the row up and finishes it.

## What it guarantees

| Rule | How |
|---|---|
| Unknown is not failed (S3, PAY-2) | Every provider failure is one of: declined (it did not happen), not executed (rate limit), credentials refused, not found, or unknown. A timeout, a 5xx, an unreadable reply and anything unclassified are unknown. An unknown refund or capture is looked up first, then sent again only under the same key and only while the provider still remembers it. It blocks a new attempt; after about eight rounds `…outcome_unknown` is published once for a person, and the worker keeps looking. If the provider shows no trace of it a day after the first send, it never happened, and it fails as `never_executed`. |
| One effect per decision (INV-PAY-2) | A refund or capture is named by requester, source and attempt, unique in the database. The same one replays; another attempt is accepted only after a definite failure. |
| Never more than was held (INV-PAY-1) | Database triggers lock the intent and sum what is open: captures stay within the authorisation, refunds within the captured amount, under any concurrency. |
| The provider decides (PAY-1, INV-PAY-4) | Status changes only from a provider reply or retrieve, along the transition table. A snapshot of another amount, currency or payment is refused. An answer that arrives after a newer one can move the payment forward but never back. If Stripe cannot be asked, checkout gets a `503`, not the last known status. |
| Money without an order goes back (S9) | Held money with no order is checked against checkout. Only a clear "no order, and none will come" voids or refunds it; no answer leaves it alone. The refund covers what other refunds do not, and is topped up if one of those fails later; if payments' own refund is declined, `refund.failed` and an error log ask for a person. |
| No card data, no secrets (INV-PAY-3) | The client secret is passed to checkout once per create call and is never stored or logged. Provider calls log codes and request IDs only. Raw webhook bodies go to the object store, not the database, with every `client_secret` removed. |
| Webhooks cannot lie | The signature covers the body and is at most five minutes old; an event is recorded once. All a webhook can cause is a retrieve. Webhooks have their own port, the only one to expose. |
| Real money is a decision | A live key is refused unless `PAYMENTS_ALLOW_LIVE=true`. The provider's URL can be changed only in development and test. |
| Every write is on record (WF-15) | Only services call payments, so its entries name the service that asked, over HTTP or as a command: `refund.requested`, `capture.requested`, `payment_intent.void_requested`, each in the transaction that writes the request down, with amount, source, attempt and order. One entry per request; a repeat or a refusal leaves none. No entry: creating and cancelling a payment (part of a shopper's checkout), the refund of a payment without an order (payments does that by itself), webhooks, and the provider's answers, which are events. |
| Tenant isolation | Tenant work runs as `app_rw` under forced RLS. Only the workers' search for due rows crosses tenants, as `svc_maintenance`, with IDs, status and due time granted and no amounts. |

## API

Internal routes need `Authorization: Bearer <service token>`, `X-Tenant-Id` and `X-Caller-Service`, which is
checked against each route's allow-list. Every caller but checkout also sends `X-Merchant-Id` and reaches only
that merchant's payments. Amounts are minor units as decimal strings. Errors are RFC 9457.

| Endpoint | Callers | |
|---|---|---|
| `POST /internal/v1/payment-intents` | checkout | `Idempotency-Key` required. `422` means there is no payment and will be none; `503` means ask again with the same key |
| `GET …/{id}` | checkout, orders, exceptions, support, ai | Checkout's read asks the provider; the others read what is recorded |
| `POST …/{id}/cancel` | checkout | `canceled` once nothing of the payment stands; `409 order_exists` when an order does |
| `POST …/{id}/captures` | orders | `source_id` (the shipment), `attempt`, `amount_minor`, `currency`, `final` |
| `POST …/{id}/refunds` | orders, exceptions | `source_id`, `attempt`, `amount_minor`, `currency`, `reason_code` |
| `POST …/{id}/void` | orders | Release what is authorised and not captured; answered by `intent.voided` |
| `GET …/{id}/activity` | orders, exceptions, support, ai | Every capture and refund of the payment |
| `POST /webhooks/{account_id}` | Stripe | On the webhook port; signed with the account's webhook secret |

Captures, refunds and voids answer `202`: the result arrives as an event. The same three can be sent as
commands on `payments.commands.v1`. A refused command is answered with `refund.failed` or `capture.failed`.

## Configuration

| Variable | |
|---|---|
| `PAYMENTS_DATABASE_URL`, `PAYMENTS_MAINT_DATABASE_URL` | logins in `app_rw` and `svc_maintenance` |
| `PAYMENTS_ACCOUNTS_FILE` | mounted JSON: `[{"tenant_id","merchant_id","account_id","provider":"stripe","secret_key","webhook_secret","capture_method":"automatic"\|"manual"}]` |
| `PAYMENTS_ALLOW_LIVE` | `true` to accept live keys |
| `PAYMENTS_SERVICE_TOKEN` | for the internal routes |
| `PAYMENTS_CHECKOUT_URL`, `PAYMENTS_CHECKOUT_TOKEN` | checkout's internal API |
| `PAYMENTS_KAFKA_BROKERS` | empty: no relay and no command consumer |
| `PAYMENTS_WEBHOOK_DIR` | raw webhook bodies; mount a volume |
| `PAYMENTS_PROVIDER_TIMEOUT` (`4s`), `PAYMENTS_WORK_INTERVAL` (`2s`) | |
| `PAYMENTS_HTTP_ADDR` (`:8080`), `PAYMENTS_WEBHOOK_ADDR` (`:8081`) | internal routes; webhooks |
| `PAYMENTS_ENV`, `PAYMENTS_INSECURE_NO_TOKENS`, `PAYMENTS_STRIPE_URL` | development and test only |

An account must also exist in the tenancy replica: active, kind `psp`, of the same merchant.

## Tests

```bash
go test ./...                              # classification, signatures, the status plan, config, commands
services/payments/scripts/integration.sh   # real PostgreSQL 18, fake Stripe and checkout, no network
```

The fake Stripe replays the first answer per key, stored server errors included, and can do the work and
then lose the reply. **Nothing here has run against Stripe itself yet**, not even in test mode.

## Open

- **A run against Stripe's test mode**, and the points marked `[TO VERIFY]` in `provider/stripe.go`: the API
  version, currencies with another minor unit, multicapture per account, how long keys are kept.
- **SSLCommerz**, the second adapter behind the same port.
- **Authorisation expiry.** An expired authorisation is noticed on the next look (every 6 hours); nobody is
  warned before it runs out (WF-32).
- **Refunds reversed after they succeeded**, and refunds made in the provider's dashboard, are not picked up
  here. Reconciliation finds both.
- **Disputes** are recorded in the webhook inbox and nothing more (PAY-4).
- **A refused void command** has no event to answer with; it is logged as an error.
- **The capture method** sits in the accounts file until platform has the merchant setting.
- **The internal calls are HTTP**, not gRPC. The service token is shared, so `X-Caller-Service` is a claim
  between trusted services.
- **Webhook bodies** go to a directory and are kept; retention and the S3 adapter are open.
- **Isolation between accounts.** Workers and the command consumer are shared: a slow provider account, or a
  command that cannot be handled because the database is down, delays the others.
