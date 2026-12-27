# checkout

Carts and the checkout saga (S4). Checkout turns a cart into an order by orchestrating four other
services:
- **pricing:** a binding quote, then holds on promotions and gift-card amounts
- **inventory:** a stock reservation
- **payments:** an intent for what the gift cards do not cover
- **orders:** PlaceOrder

The orchestrator owns the outcome: every step is logged before its call, every reservation is undone if
the checkout does not reach an order, and nothing is undone after it does.

Spec: Part 05 §5.14.5 (CK-1..3, INV-CK-1..3), WF-14 (checkout), §8.24.6 (schema `db/checkout/`, cart
store), events `contracts/proto/commerceos/checkout/v1/events.proto`.

## How it fits together

```
storefront ──/v1/storefront──► carts (Redis; memory in dev)
                               checkouts: start ─► pay ─► payment-return ─► (completed)
                                          │        │            │
                     pricing.quote ◄──────┘        │            └── payments.get (PAY-1)
             inventory.reserve ◄─────── reserve_stock
                pricing.reserve ◄─────── reserve_promotions (codes + gift cards, one call)
               payments.create ◄─────── create_payment_intent (provider amount > 0)
                  orders.place ◄─────── place_order  ── the pivot ──► confirm_stock, redeem_promotions
payments ──/internal/v1──────► payment-changed (a nudge: checkout retrieves), order (GetOrderByCheckout)
sweeper (worker) ────────────► expiry, late payments, interrupted pivots and compensations, post-pivot retries
outbox ──► checkout.v1: started, step_completed, completed, abandoned, failed, expired
```

- **Steps and outcomes** (`src/saga/saga.ts`). Every call has one of three outcomes (`src/clients/http.ts`):
  - **ok:** a 2xx whose body matches the schema.
  - **refused:** a definite 4xx.
  - **unknown:** anything else, including a 2xx body that does not parse.

  An unknown outcome is never read as either of the others. An unknown reservation is undone like a
  success. An unknown PlaceOrder is retried with the same key. After six attempts, checkout asks orders
  first (GetOrderByCheckout) before trying again: if the order exists, the checkout completes; if orders
  definitely has none, the checkout compensates. A refusal that follows an unknown attempt (say, "key in
  flight") does not prove the first attempt did not land, so the step stays unknown and is undone.
  Two cases are not counted as attempts: a call the breaker stopped before it was sent, and a
  dependency refusing checkout's own credentials. The second is logged for an operator and answers
  503, never failing the shopper's checkout. Step keys are derived (`checkout:<id>:<step>`, CHECKed
  by the schema), so the callee's idempotency makes every retry harmless. A breaker per dependency stops
  calls to a service that keeps failing, then lets one trial call through.
- **Payments** (PAY-1). The browser's return and payments' nudge only make checkout *retrieve* the
  intent; nothing in either request is trusted. The pivot needs `authorised` or `captured` for exactly
  the provider amount (INV-CK-2, also a database CHECK); any other amount compensates.
  - A decline keeps the holds, so the shopper retries on the same intent until the checkout expires.
  - When gift cards cover the whole total, no intent is created.
- **The pivot** (CK-3). PlaceOrder's success, the checkout's completion and the post-pivot steps are
  written in one transaction. After that, confirm-stock and redeem are retried forward by the sweeper
  with backoff. They are never compensated, and after ten attempts each failure is logged for an operator.
- **Compensation.** Steps are undone in reverse: cancel the intent, release the holds, release the
  stock. Each undo is marked before its call.
  - If a reserve's reply was lost, checkout looks the reservation up by owner. If an intent create's
    reply was lost, checkout replays the create with its key to learn the intent.
  - An undo with an unknown outcome stops the run: the checkout stays `compensating` and the sweeper
    finishes it.
  - The database refuses to end a checkout while anything is held (INV-CK-3).
- **One driver per checkout.** A request or the sweeper claims a lease on the checkout row, and every
  write renews it (fencing). A driver that lost its lease stops at its next write. A crashed driver's
  checkout is picked up by the sweeper once the lease lapses. A second request meanwhile gets
  `503 checkout_busy` and can retry. The sweeper's lists rotate by last touch, so checkouts stuck on a
  dead dependency do not starve the rest. A compensation interrupted by an unknown undo is resumed on
  the next pass, not at expiry.
- **Failing closed.** If an order cannot be built at the pivot (contact details that will not open,
  say, because a sealing key was dropped), checkout does not hold the payment while it waits. It
  compensates, or first asks orders if a PlaceOrder was already sent. A downstream code can never read
  as `abandoned` or `expired`: those reasons are checkout's own.
- **Personal data.**
  - The contact details and gift-card codes are sealed (AES-256-GCM, keys outside the database, AAD
    bound to tenant, checkout and purpose).
  - The gift-card codes are cleared as soon as pricing holds them. Everything is cleared when the
    checkout ends.
  - Events carry no personal data.
  - The payment client secret is returned to the shopper and is neither stored nor logged.
  - No card data ever reaches checkout: the provider's hosted fields take it.
- **Guests.** A guest's cart opens with the token returned when it was created (stored as a SHA-256).
  A guest's checkout opens with an access token: HMAC-SHA256 of the tenant and checkout, returned by
  StartCheckout, stored nowhere. A customer's cart and checkout are the customer's alone. Anything else
  is a 404. A StartCheckout replay re-checks the cart, so a key and a body are not enough to obtain a
  guest's access token. The stored request hash is an HMAC, so it cannot be used to confirm a guessed
  email or gift-card code. Every gift-card refusal reaches the shopper as `gift_card_unavailable`.

## What it guarantees

| | where |
|---|---|
| At most one order per checkout (INV-CK-1) | PlaceOrder key `checkout:<id>:place_order`; the checkout's order never changes (0001) |
| An order only against a confirmed payment of exactly the provider amount, and an unexpired quote (INV-CK-2) | the saga, and 0001's CHECK and transition trigger (`clock_timestamp()`) |
| A checkout that ends without an order holds nothing (INV-CK-3) | the compensation, and 0001's deferred `checkout_end_released` |
| No compensation while PlaceOrder is ambiguous, none after it succeeded (CK-3) | GetOrderByCheckout before compensating; 0001's step guard |
| StartCheckout is idempotent per key, and a key reused for another request is refused | request hash (0002) |
| The quote and its gift cards are frozen once payment starts | 0001 |

## API

Storefront (`/v1/storefront`, through the edge: gateway token, `X-Tenant-Id`, and `X-Customer-Id` when
the edge signed the shopper in; a guest sends `X-Cart-Token` / `X-Checkout-Token`):

| | |
|---|---|
| `POST carts`, `GET carts/{id}`, `GET carts/current` | carts; an anonymous cart's token is shown once. One that was bought is nobody's current cart |
| `POST carts/{id}/lines` `{variant_id, delta, expected_version?}` | add or remove (optimistic with `expected_version`) |
| `POST carts/{id}/merge` | at sign-in: the anonymous cart joins the customer's |
| `POST checkouts` (`Idempotency-Key` required) `{cart_id, cart_version, contact, ship_to?, shipping_rate_id?, fulfilment_method?, codes?, gift_cards?}` | StartCheckout: copy the cart, price a binding quote |
| `GET checkouts/{id}` | the checkout; `order_id` and `order_number` once it has an order |
| `POST checkouts/{id}/pay` `{quote_id}` | accept that quote: reserve, hold, create the intent; returns `client_secret_ref` |
| `POST checkouts/{id}/payment-return` | back from 3-D Secure or a redirect |
| `POST checkouts/{id}/abandon` | before the pivot only (`409 too_late` after) |

Internal (`/internal/v1`, `Authorization: Bearer <service token>`, `X-Tenant-Id`, `X-Caller-Service: payments`):
- `GET checkouts/{id}/order`: GetOrderByCheckout for S9. `final` is true only once no order can appear any more.
- `POST checkouts/{id}/payment-changed`: a nudge; checkout retrieves the intent itself.

Errors are RFC 9457 problems.

## Configuration

| Variable | |
|---|---|
| `CHECKOUT_MODE` | `all` (default), `api` (HTTP + outbox relay) or `worker` (sweeper) |
| `CHECKOUT_HTTP_HOST` / `CHECKOUT_HTTP_PORT` | default `0.0.0.0:8080` |
| `CHECKOUT_DATABASE_URL` / `CHECKOUT_MAINT_DATABASE_URL` | logins in `app_rw` / `svc_maintenance` (relay, sweeper's listing) |
| `CHECKOUT_KAFKA_BROKERS` | comma-separated; without it events wait in the outbox |
| `CHECKOUT_GATEWAY_TOKEN`, `CHECKOUT_SERVICE_TOKEN` | ≥ 32 characters, different; `CHECKOUT_INSECURE_NO_GATEWAY_TOKEN=true` only with `NODE_ENV=development` or `test` |
| `CHECKOUT_CART_STORE`, `CHECKOUT_REDIS_URL` | `redis` (default) or `memory` (development and tests only) |
| `CHECKOUT_{PRICING,INVENTORY,PAYMENTS,ORDERS}_URL` / `_TOKEN` | the dependencies |
| `CHECKOUT_PII_KEYS` | `ref=key,…`, current first, 32 random bytes each (hex or base64) |
| `CHECKOUT_ACCESS_KEY` | 32 random bytes: guest checkout access tokens |
| `CHECKOUT_TTL` | checkout lifetime, default `15m` (5m–60m) |
| `CHECKOUT_CALL_TIMEOUT`, `CHECKOUT_LEASE`, `CHECKOUT_SWEEP_INTERVAL` | `5s`, `30s` (≥ 3 call timeouts), `5s` |

## Tests

```bash
cd services/checkout && pnpm test              # unit: sealing, access tokens, outcomes and breaker, config, bodies, memory carts
services/checkout/scripts/integration.sh        # PostgreSQL 18 + Redis in containers, downstream services faked
```

The integration suite (33 tests) drives saga S4 through the API and the sweeper:
- **happy paths:** card, gift card for the whole total, split tender
- **every compensation:** quote refused, out of stock, gift card refused after stock was reserved,
  decline and retry, abandon, expiry, a quote that expires during payment, a payment of another amount,
  no order after the attempt budget
- **lost replies and timeouts:** on reserve and on PlaceOrder
- **post-pivot recovery**
- **the lease:** a held lease, two concurrent pays
- **access:** guest tokens, customers, tenants
- **carts:** merge, and the Redis store

Pricing, inventory, payments and orders are fakes (`test/integration/fakes.ts`) that keep the
idempotency their real counterparts promise.

Checkout writes nothing to the audit log (WF-15): only shoppers and other services call it, and what a shopper did
is kept with the checkout.

## Open

- **The `payments.v1` consumer.** Today payments nudges checkout over HTTP, and the sweeper polls waiting
  checkouts.
- **The internal calls are HTTP, not gRPC as CK-2 states.** The step logic does not depend on the transport.
- **Shipping options and re-quoting.** A changed price is a new checkout, not a re-quote of this one.
  Store credit as a tender. A customer's saved addresses.
- **Per-dependency credentials and signed identity** are the platform's to provide. Rate limits on
  carts and checkouts are the edge's.
- **Operator tooling:** a list of checkouts stuck in compensation or post-pivot retries. A refused
  post-pivot step is logged as an error at once (a lapsed stock hold would mean an oversold order).
- **Holds after the pivot.** The stock hold lasts until the checkout's expiry plus five minutes and is
  not extended at the pivot. Pricing's hold lifetime must outlast a post-pivot redeem retry. Both need
  confirming against inventory and pricing.
- **Abuse limits are the edge's.** Carts and checkouts are not rate-limited here: stock-hold
  exhaustion, gift-card guessing and cart flooding are throttled at the edge. A cart's merchant is
  checked only at StartCheckout. Idempotency keys are per tenant, not per shopper.
- **Credentials:**
  - The guest access-token key has no key id, so it cannot rotate yet.
  - Dependency URLs may be plain `http` (no TLS check outside development).
  - One breaker per dependency is shared by every tenant.
- **Write cost of the lease:** every lease renewal bumps `version` and `updated_at`, which costs a row
  version and an index entry per drive. The sweeper's rotation relies on the `updated_at` bump.
  Measure before moving the lease to its own table.
- **Retry pacing:**
  - A compensating checkout is retried every idle interval (10 s), without exponential backoff. The
    breaker caps the load.
  - A StartCheckout replay after the cart has expired answers 404, because the cart can no longer be
    checked.
