# pricing

Price lists, tax rules, shipping rates, promotions and codes, gift cards and store credit, and the
deterministic quote engine that turns a cart into numbers checkout can charge and orders can cite.
Every quote records the rule versions it used, explains each step, and carries a hash that
re-pricing its stored inputs must reproduce: a total is never something the service merely asserts.

Spec: Part 05 §5.14.3 (INV-P-1..7), Part 09 M9.1–M9.10 (pricing maths), WF-14 (checkout holds),
WF-23 (shipping options), WF-29 (manage rules), schema `db/pricing/`.

## How it fits together

```
console ──/v1──────────────► rules: price lists, tax, shipping, promotions ─┐
                                                                           │ versions in force at as_of
storefront ──/v1/storefront─► display quote (not stored) ◄─────────────────┤
checkout ──/internal/v1─────► binding quote (stored + hash) ◄──────────────┘
          └─ reserve ─► redeem (order placed) | release (checkout ended)
                         promotion_redemptions, stored_value_entries
catalog.products.v1 ──► catalog replica (variants on sale, tax class, weight)
outbox ──► pricing.v1: version activations (catalog's search index shows them), code redemptions,
           stored-value movements; platform.audit.v1: what staff changed
```

- **Engine** (`src/engine`): a pure function of its inputs. Prices are exact integers of minor units
  (bigint), rates and percentages exact decimals; rounding happens once per step, with the mode the
  tax region names (half-up or half-even, `@commerceos/money`). Selection walks promotions by priority:
  `exclusive` applies alone, `stackable` adds, `best_of` keeps the member that leaves the lowest total.
  Benefits apply by scope, line → order (allocated by largest remainder) → shipping, then tax, at line or
  order level, inclusive or exclusive. The hash covers the inputs, the lines and the explanation, over a
  canonical JSON (sorted keys, no floats).
- **Quotes**: the service resolves the cart against the rules in force *now*: the highest-priority price
  list for the currency, automatic promotions, the entered codes (with the reason each one did not
  apply), the destination's tax rules (subdivision, else country) and the chosen shipping rate. A
  variant must be on sale in the catalog replica; its tax class and weight come from there, never from
  the caller. A region with no rules in force is a 422, not zero tax.
- **Holds**: reserve re-prices the stored quote and checks its hash and total, then takes the promotions
  it applied and the gift-card amounts, all or nothing. A newer quote of the same checkout replaces what
  an older one held: a promotion the cart stopped earning is released and, earned again, reserved
  again; gift-card holds belong to the quote that made them, so changing the cards or amounts means a
  new quote. Redeem and release settle them. Each step is idempotent and serialised per checkout, and
  locks go checkout → promotions by id → accounts by id, so checkouts sharing them queue, not deadlock.
- **Stored value**: a liability ledger. Balances move only by entries, under the account's row lock, and
  every entry is idempotent by its source, and store credit for an order or a refund is issued once per
  source in the whole tenant. A refund credit goes back onto a gift
  card the order redeemed, at most what it took from that card (one refund may span several cards).
  Gift-card codes are shown once and stored only as an HMAC under a key outside the database, named by
  `code_key_ref` so keys rotate.

## What it guarantees

| | where |
|---|---|
| A stored quote never changes; re-pricing its inputs reproduces its hash (INV-P-1, INV-P-2) | app_rw may only insert quotes; `GET …/verify` |
| No line and no total goes negative; the header equals its lines (INV-P-3) | 0001 checks + deferred trigger |
| A single-use code is held once (INV-P-4); usage never exceeds a limit (INV-P-5) | partial unique index; trigger under the promotion's row lock |
| What a quote cites never changes (INV-P-6) | frozen versions (0001) and frozen parents (0002) |
| Stored value never overdraws, entries are idempotent by source (INV-P-7) | account CHECKs; 0002's trigger refuses a duplicate before it moves anything |
| One published version of a rule in force at a time | exclusion constraints; publish answers 409 naming the clash |
| Every write is on record (WF-15) | Each write of the console leaves one audit entry in its own transaction: `price_list.created`, `.prices_changed` (with old and new prices), `price_list_version.created`, `.prices_set`, `.published`, `tax_region.created`, `.rounding_changed`, `tax_rule_version.created`, `.published`, `shipping_zone.created`, `shipping_rate.created`, `.retired`, `promotion.created`, `promotion_version.created`, `.published`, `.retired`, `promotion_code.created`, `.disabled`, `gift_card.issued`. An entry names at most 100 variants and gives the full count. It never holds a name, a tax source note, a promotion code or any part of a gift card's code: the log cannot be erased, and a code is worth money. Refused and repeated requests, and writes that change nothing, leave none. Nor do the internal routes: they act for a shopper's checkout or an order, and what a person decided there is on record in the service that asked. |

A replay can never count twice. 0001's triggers apply their effect BEFORE INSERT, which runs before the
unique check, so an `INSERT … ON CONFLICT DO NOTHING` that met an existing row used to skip the row but
keep the effect. 0002 makes both triggers lock and refuse the duplicate first. The integration suite
found this, and `db/tests/pricing_test.sql` now pins it.

## API

Console (`/v1`, through the edge: gateway token + identity headers; merchandisers and admins write, any
role reads, no role → 404). Creates and publishes accept `Idempotency-Key`; issuing a gift card requires one.

| | |
|---|---|
| `POST/GET /v1/merchants/{m}/price-lists`, `GET /v1/price-lists/{id}` | price lists; one shows its latest 100 versions |
| `POST /v1/price-lists/{id}/versions`, `GET/PUT …/price-list-versions/{id}[/prices]`, `POST …/publish` | versions, draft prices, publish `{supersedes_version_id?}` |
| `GET /v1/price-lists/{id}/prices?product_id&sku&unpriced&after&limit` | what each variant costs now, or that it has no price; by SKU, with the version in force and the `upcoming` one |
| `POST /v1/price-lists/{id}/changes` | change some prices at once: `{base_version_id, changes: [{variant_id, amount_minor \| null, compare_at_minor?}]}` makes a new version with the rest as they were, in force until the old one would have ended. `409 version_conflict` with `current_version_id` when another version took over since. A version that was scheduled before still begins as it was written |
| `POST/GET /v1/merchants/{m}/tax-regions`, `GET/PATCH /v1/tax-regions/{id}`, `POST …/versions`, `POST /v1/tax-rule-versions/{id}/publish` | tax |
| `POST/GET /v1/merchants/{m}/shipping-zones`, `POST /v1/shipping-zones/{id}/rates`, `POST /v1/shipping-rates/{id}/retire` | shipping |
| `POST/GET /v1/merchants/{m}/promotions` (each with what it gives now, `in_force`, and whether it needs no code, `automatic`), `POST /v1/promotions/{id}/versions\|codes`, `POST /v1/promotion-versions/{id}/publish\|retire`, `POST /v1/promotion-codes/{id}/disable` | promotions |
| `GET /v1/promotions/{id}/codes?after=` | a promotion's codes, 200 a page (merchandisers) |
| `POST /v1/merchants/{m}/gift-cards`, `GET /v1/stored-value/{id}` | gift cards (admins) |

Storefront (`/v1/storefront`, gateway token + `X-Tenant-Id`, and `X-Customer-Id` when the edge has
signed the shopper in; the edge sets or strips that header, never passing a client's): `POST quotes`
(display quote, without a hash; the body's `customer_id` is ignored, and any code that did not apply is
only `code_invalid`, so codes cannot be enumerated),
`GET merchants/{m}/shipping-options?country=&currency=&weight_grams=`.

Internal (`/internal/v1`, `Authorization: Bearer <service token>`, `X-Tenant-Id`, `X-Caller-Service`):
`POST quotes` (binding, with `checkout_id`), `GET quotes/{id}[/verify]`,
`POST checkouts/{id}/reserve|redeem|release`, `POST merchants/{m}/store-credit`,
`POST stored-value/{id}/refund-credit`, `GET merchants/{m}/shipping-options`.

Errors are RFC 9457 problems (`https://commerceos.dev/problems/<code>`).

## Configuration

| Variable | |
|---|---|
| `PRICING_MODE` | `all` (default), `api` or `replica` |
| `PRICING_HTTP_HOST` / `PRICING_HTTP_PORT` | default `0.0.0.0:8080` |
| `PRICING_DATABASE_URL` | login in `app_rw` |
| `PRICING_MAINT_DATABASE_URL` | login in `svc_maintenance`: outbox relay |
| `PRICING_KAFKA_BROKERS` | comma-separated; without it events stay in the outbox and no replica runs |
| `PRICING_GATEWAY_TOKEN`, `PRICING_SERVICE_TOKEN` | at least 32 characters each, different; `PRICING_INSECURE_NO_GATEWAY_TOKEN=true` only with `NODE_ENV=development` or `test` |
| `PRICING_GIFT_CARD_KEYS` | `ref=key,…`, current first, each key ≥ 32 random bytes (hex or base64) |
| `PRICING_QUOTE_TTL` | binding quote lifetime, default `15m` (1m–24h) |

## Tests

```bash
cd services/pricing && pnpm test               # engine unit tests: worked examples, stacking, tax, determinism, invariants
services/pricing/scripts/integration.sh         # PostgreSQL 18 in containers
```

The integration suite drives the API under forced RLS: access by role, version publishing with overlap
and supersede, display and binding quotes, hash verification and tampering, a single-use code raced by
two checkouts, gift-card issue with idempotent replay, reserve/redeem/release, store credit and refunds,
the catalog replica's version ordering and poison handling, and tenant isolation.

## Open

- Currency conversion (M9.10) and customer-group price lists (`customer_group_id` exists, quotes use the
  everyone list); promotion preview (P-2); bulk code generation.
- Gift-card keys from the KMS instead of the environment; freeze, adjust and expiry endpoints for stored value.
- gRPC for the internal API (HTTP today); Go and Python twins of the new tax rounding modes in `money`.
- Expiring abandoned holds: checkout owns a checkout's lifetime and calls release; a sweeper is not built.
- One gateway token covers storefront and console, and the service token every tenant, with identity and
  tenant headers asserted by their holders: per-edge and per-service credentials (or signed identity) are
  the platform's to provide.
- Per-customer promotion limits do not apply to guests (no customer id); issuance caps and approval for
  large gift cards; a boot check that every `code_key_ref` in use is still configured (a dropped key
  makes its cards unknown); rate limits on storefront quotes are the edge's.
