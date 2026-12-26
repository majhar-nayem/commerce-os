# inventory

Stock per variant and location, the movement ledger, and reservations: checkout holds stock while a
customer pays, the order confirms the hold, fulfilment ships it, and a cancellation or an expired hold
gives it back. The database decides no-oversell; this service is the API and the events around it.

Spec: Part 05 §5.14.4 (INV-STK-1..4, STK-1, STK-2), WF-30 (stock management), the checkout and order
workflows (reserve → confirm → ship, S5 cancellation), schema `db/inventory/` (Part 08 §8.24.5).

## How it fits together

```
console API ──▶ one tx: movement row (trigger applies it under the item's row lock) → outbox
checkout    ──▶ POST /internal/v1/reservations      inventory_reserve: all lines or none (CO001 → 409 out_of_stock)
checkout    ──▶ …/{id}/confirm   (at the payment pivot)   inventory_confirm
fulfilment  ──▶ …/{id}/ship      (per shipment ref)       inventory_ship
orders      ──▶ …/{id}/cancel    (S5, nothing shipped)    inventory_cancel
sweeper     ──▶ held reservations past expires_at → inventory_release 'expired'
relay       ──▶ Kafka inventory.stock.v1, keyed by merchant
catalog.products.v1 ──▶ replica of products and variants (group inventory.catalog-replica)
```

## What it guarantees

| Rule | How |
|---|---|
| No oversell (INV-STK-1, STK-1) | The CHECK `reserved ≤ on_hand + backorder_limit` on the stock item is the only place it is decided. A reservation, a shipment, an adjustment and a transfer all go through one movement trigger, so every path hits the same constraint. A shortage reserves nothing and answers `409 out_of_stock` with the short variants. |
| The ledger is the truth (INV-STK-2) | The app role cannot write quantities or reservation movements; the trigger derives the deltas. Every integration test ends by checking Σ movement deltas = cached quantities for every item it touched. |
| One reservation per owner (INV-STK-3) | `checkout:<id>` or `order:<id>`, unique forever. The same owner and lines replay the first answer; other lines are `409 owner_reused`; an owner whose hold ended is `409 reservation_ended`, so a new attempt needs a new owner id. |
| Releases return exactly what was held (INV-STK-4) | Release, expiry and cancel run the database functions, which return the recorded line quantities, once. A confirmed hold is never released or expired; a cancellation needs the order it was confirmed for and nothing shipped (INV-O-4). |
| Shipments and returns apply once | Per shipment reference and stock item: the same reference and quantity replay, another quantity is `409 shipment_reused`; shipments of one reservation queue on a lock, so two racing calls cannot both pass that check. Shipping more than is reserved is `409 exceeds_reserved`. A return restock, from the console or from orders, needs a reference and counts once per reference (`409 reference_reused` for another quantity). |
| Settings changes do not fight stock | `PATCH` checks `settings_version`, which only settings changes move; `version` moves with every quantity change. A busy SKU's settings can still be changed, and the CHECK constraints judge the result against the quantities at that moment. |
| Stock stays inside its merchant | Triggers refuse a stock item at another merchant's location and a reservation line on another merchant's stock; a location's merchant and code never change. Stock items are created only for variants the catalog replica knows, active, of the same merchant. |
| Events are never lost | Every change writes its events in the same transaction (outbox). `StockLow` fires when an item first falls to or below its threshold; `StockAvailabilityChanged` when it crosses zero, for the search indexer. |
| Every write is on record (WF-15) | Each write of the console API leaves one audit entry in its own transaction: `location.created`, `.updated`, `stock_item.created`, `.updated`, `.received`, `.adjusted`, `.restocked`, `.transferred` (one entry, on the item the units left). An entry holds ids, quantities, statuses and settings with their old values, never what somebody typed: a movement's reason and reference stay in the ledger, under the movement id the entry names. A refused or repeated request leaves none, nor does an edit that changes no field. Reservations, shipments and returns that other services ask for, and holds that expire, leave none: the movement ledger has them, with their actor. |
| The storefront learns no quantities | Availability answers `in_stock` and the pickup stores only, for one merchant's shop (another merchant's variants in the tenant are not in stock there; a suspended merchant's shop is `404`); an unpublished product or an archived variant is not in stock. Pickup counts real stock, never the backorder allowance. |
| Tenant isolation | Tenant work runs as `app_rw` under forced RLS. Only the sweeper's lookup of due holds is cross-tenant, as `svc_maintenance` with four granted columns (no owner, no lines). Console callers with no role on a merchant get `404`; readers without `inventory_manager` or `admin` get `403` on changes; a suspended merchant's stock is frozen. |

## API

Console: gateway-asserted identity (`X-Gateway-Token`, `X-Tenant-Id`, `X-Principal-Type`,
`X-Principal-Id`). Internal: `Authorization: Bearer <service token>`, `X-Tenant-Id`, and
`X-Caller-Service`, checked against each route's allow-list. Errors are RFC 9457.

| Endpoint | |
|---|---|
| `POST /v1/merchants/{m}/locations` · `GET …` · `PATCH /v1/locations/{id}` | Warehouses and stores (pickup only for stores; Idempotency-Key required on create) |
| `POST /v1/merchants/{m}/stock-items` · `GET …?variant_id&product_id&location_id&sku&level=low\|out&after` | Stock item per variant and location, each with its SKU and product from the catalog replica. `low` is at or under its own threshold, `out` is nothing left to sell; `sku` is a part of one, any case. Both look through the merchant's items |
| `GET /v1/stock-items/{id}` · `PATCH /v1/stock-items/{id}` | Read; change backorder limit and low-stock threshold (`settings_version` in the body) |
| `POST /v1/stock-items/{id}/movements` · `GET …` | Receive, adjust (signed, with a reason) or restock a return (with its reference); the ledger page, `?order=newest` for the last first |
| `POST /v1/merchants/{m}/transfers` | Move units between two locations of one variant |
| `GET /v1/reservations/{id}` | A reservation, for the console |
| `GET /v1/storefront/availability?merchant_id=…&variant_id=…` | In stock and pickup stores for up to 50 of the shop's variants |
| `POST /internal/v1/reservations` | Reserve (checkout, orders) |
| `GET /internal/v1/locations/{id}` | A location, and whether it offers pickup (fulfilment) |
| `GET /internal/v1/reservations?owner=` · `GET …/{id}` | Look up (checkout, orders, fulfilment, support) |
| `POST …/{id}/confirm` · `…/release` | Confirm for an order; release a held reservation (checkout, orders) |
| `POST …/{id}/cancel` | Give back a confirmed reservation of a cancelled order (orders) |
| `POST …/{id}/ship` | Consume confirmed stock per shipment reference (fulfilment) |
| `POST /internal/v1/stock-items/{id}/restock` | Restock a return, once per reference (orders) |

A line names a stock item, a variant and location, or a variant alone. A variant alone is held at one
location: the active one with the most available. Two lines that land on one stock item are refused. A
checkout hold past its expiry is over even before the sweeper releases it: a retry answers
`409 reservation_ended`.

Every database connection runs with `statement_timeout = 15s` and `lock_timeout = 5s`; a request that hits
either answers `503 busy` and is safe to retry.

## Configuration

| Variable | |
|---|---|
| `INVENTORY_HTTP_ADDR` | default `:8080` |
| `INVENTORY_DATABASE_URL` | login in `app_rw` |
| `INVENTORY_MAINT_DATABASE_URL` | login in `svc_maintenance`: outbox relay, sweeper |
| `INVENTORY_KAFKA_BROKERS` | comma-separated; without it events stay in the outbox and the replica is not fed |
| `INVENTORY_GATEWAY_TOKEN` · `INVENTORY_SERVICE_TOKEN` | at least 32 bytes each, and different; `INVENTORY_INSECURE_NO_TOKENS=true` only with `INVENTORY_ENV=development` or `test` (then it listens on `127.0.0.1` by default) |
| `INVENTORY_CHECKOUT_HOLD` | default `15m` **[TARGET]**, `1m` to `1h`; a request may ask for 60–3600 s |
| `INVENTORY_SWEEP_INTERVAL` | default `5s`, at least `1s` |

## Tests

```bash
cd services/inventory && go test ./...          # unit tests
services/inventory/scripts/integration.sh        # PostgreSQL 18 in a container
```

The integration suite runs the real migrations and drives the HTTP API under forced RLS: stock items
and movements, the whole reservation lifecycle with replays, expiry by the sweeper, cancellation,
transfers, return restocks, merchant isolation inside a tenant, storefront availability, the access
checks and the catalog replica. Each test ends by checking the ledger against the cached quantities.

## Open

- **[OPEN]** A variant-only line is held at one location; splitting one line across locations is not built.
- **[OPEN]** Internal calls are JSON over HTTP with one shared service token and a caller header; the spec
  names gRPC with per-service credentials (mTLS or signed tokens). Until then the header is asserted by the
  caller: the per-route allow-list stops mistakes, not a compromised service, and the ledger's `actor`
  records what the caller claimed.
- **[OPEN]** The console and the storefront both trust the gateway token; the gateway is the only holder.
  Separate tokens, or identity signed by the gateway, would limit what a leaked token can do.
- **[OPEN]** The catalog replica trusts what arrives on `catalog.products.v1` (the envelope's source is a
  field, not a signature): only catalog may produce to it (topic ACLs, deployment). A product held for
  another merchant is left alone and logged.
- **[OPEN]** The movement trigger (0001) catches the CHECK violation in a sub-block, one subtransaction
  per movement; a reservation of many lines adds up. Not measured.
- **[OPEN]** Hot SKUs (STK-2): one row per item caps throughput for a single SKU; the alternatives in Part 10
  are not built and nothing here was benchmarked.
