# catalog

Products, variants, options, media and the category tree, with publishing, scheduling and archiving,
and the storefront's product pages and search. The catalog is the source of truth for what a product
*is*; prices and stock belong to pricing and inventory, and search is a projection rebuilt from events.

Spec: Part 05 §5.14.2 (INV-CAT-1..4, CAT-1), WF-28 (manage products → index), WF-21 (storefront search
and product page), schema `db/catalog/`, search index `db/nosql/opensearch/`.

## How it fits together

```
admin API ──▶ one tx: change + version+1 + whole-product snapshot → outbox (catalog.products.v1)
schedule  ──▶ due products published in their tenant's tx (or back to draft if not sellable)
relay     ──▶ Kafka, keyed by merchant (per-merchant order)
pricing.v1, inventory.stock.v1 ──▶ indexer: replica of prices and stock ─┐
price windows that open or close (clock) ───────────────────────────────┤ product recomputed
indexer   ──▶ OpenSearch update through the stored script product_apply (per-source version guard)
storefront search ──▶ tenant's filtered, routed alias (published + merchant filters)
storefront product page ──▶ PostgreSQL (works when search is down)
```

One binary, two deployments: `CATALOG_MODE=api` (HTTP, schedule, outbox relay) and
`CATALOG_MODE=indexer` (Kafka consumer group `catalog.indexer` on `catalog.products.v1`, `pricing.v1` and
`inventory.stock.v1`, and the clock of price windows). `all` runs both, for local use.

## What it guarantees

| Rule | How |
|---|---|
| A SKU is unique per merchant, ignoring case (INV-CAT-1) | Unique key on `citext`; the API answers `409 sku_taken`. |
| One variant per option combination (INV-CAT-2) | Generated `option_key`, unique per product; a variant has exactly one value per option (trigger), and options are fixed once variants exist. |
| A published product is sellable (INV-CAT-3) | Deferred constraint trigger, checked at commit, so archiving the last active variant of a published product is refused (`409 no_active_variant`) and leaves nothing behind. The schedule returns such a product to draft and says so in an event. |
| Variants are never deleted (INV-CAT-4) | Only archived and reactivated; order lines keep their variant ids forever. Archived variants and their media are hidden from the storefront and from search. |
| Search is a projection (CAT-1) | Every event carries the whole product. The indexer applies an event only if its version is newer than the catalog version already in the document, so redelivered or late events never undo newer data, and pricing/inventory updates (versioned separately) never block it. Search fails visibly (`503` with `Retry-After`), never with a silently empty page. |
| Search shows the price a quote would | The indexer chooses the list as pricing does: in force now, for everybody, highest priority, one for the whole shop, in the merchant's reporting currency. A variant is in stock when any of its stock items has something available. It recomputes a product from its replica under a version taken with a lock, so a late write never undoes a newer one, and commits offsets only once the index has it. Search is a display: checkout asks pricing and inventory. |
| A price window needs no event | Every `CATALOG_SCHEDULE_INTERVAL` the indexer looks for windows that opened or closed; one is marked done only after its products are in the index, so a crash repeats it. |
| No lost or reordered updates | Every change names the version it was based on (`409 version_conflict` with `current_version` otherwise) and writes its events in the same transaction (outbox). A category move or delete locks and re-announces every product filed under it (capped at 1,000, `409 too_many_products`). |
| Retries are safe | `Idempotency-Key` (required on creates) replays the first successful answer for 24 h; the same key with another body is `422 idempotency_key_reused`. Concurrent retries queue on an advisory lock instead of racing. |
| Category changes never miss a product | Category creates, moves and deletes, and every write that files a product into categories, take one per-merchant lock before any product row, so a move cannot skip a product filed meanwhile and the parent/child checks have no write skew. A change that changes nothing touches no product. |
| Every write is on record (WF-15) | Each write of the admin API leaves one audit entry in its own transaction: `product.created`, `.updated`, `.categories_replaced`, `.media_replaced`, `.published`, `.scheduled`, `.unpublished`, `.archived`, `variant.created`, `.updated`, `.archived`, `.activated`, `category.created`, `.updated`, `.deleted`. An entry holds ids, statuses, times, counts and the names of the changed fields, never what somebody typed (a title, a handle, a SKU, a category path, a media key): the log cannot be erased. A refused or repeated request leaves none, nor does an edit that changes no field. What the schedule does at the set time is an event, not an entry: the person's `product.scheduled` is on record. |
| Tenant isolation | Tenant work runs as `app_rw` under forced RLS; only the schedule's lookup of due products (five granted columns, active merchants only, so a suspended merchant's products wait instead of starving other tenants) and the indexer's lookup of due price windows (no prices, no merchant) are cross-tenant. Media object keys must lie under `<tenant>/<merchant>/`. The storefront page is an allow-list view (no barcode, tax class, version or merchant). A stored idempotent answer is replayed only to a caller who still holds a role. Search goes only through the tenant's filtered alias. Callers with no role on a merchant get `404`; readers without the merchandiser or admin role get `403` on changes; a suspended merchant's catalog is frozen and its storefront closed. |

## API

Gateway-asserted identity (`X-Gateway-Token`, `X-Tenant-Id`, `X-Principal-Type`, `X-Principal-Id`);
RFC 9457 errors. Changes take `version` in the body.

| Endpoint | |
|---|---|
| `POST /v1/merchants/{m}/products` | Create a draft with options (≤ 3), variants (≤ 100), categories and media (Idempotency-Key required) |
| `GET /v1/merchants/{m}/products?status&q&order=newest&after&limit` | Page through a merchant's products, or those whose title, handle or a SKU contains `q` (any case; it looks through the merchant's products) |
| `GET /v1/products/{id}` · `PATCH /v1/products/{id}` | Read; change handle, title, description, attributes, SEO |
| `POST /v1/products/{id}/variants` · `PATCH /v1/variants/{id}` | Add or change a variant |
| `POST /v1/variants/{id}/archive` · `/activate` | Archive or bring back a variant |
| `PUT /v1/products/{id}/categories` · `PUT /v1/products/{id}/media` | Replace categories; replace media in order |
| `POST /v1/products/{id}/publish` · `/schedule` · `/unpublish` · `/archive` | Lifecycle (`schedule` takes `publish_at`, within a year) |
| `POST /v1/merchants/{m}/categories` · `GET …/categories` | Create (parent must exist) and list the tree |
| `PATCH /v1/categories/{id}` · `DELETE /v1/categories/{id}` | Rename or move a subtree; delete a leaf |
| `GET /v1/storefront/products/{handle}?merchant_id=` | Published product page, from the database |
| `GET /v1/storefront/variants?merchant_id=&variant_id=` | What a cart shows: 1 to 50 variants by id (`variant_id` repeated); those no longer for sale are missing from the answer |
| `GET /v1/storefront/search?merchant_id&q&category&option&in_stock&price_max_minor&sort&limit&offset` | Search with brand, category and price facets |

Writes need the `merchandiser` or `admin` role for the merchant (or tenant-wide); reads need any role.

## Configuration

| Variable | |
|---|---|
| `CATALOG_MODE` | `all` (default), `api` or `indexer` |
| `CATALOG_HTTP_ADDR` | default `:8080` |
| `CATALOG_DATABASE_URL` | login in `app_rw` |
| `CATALOG_MAINT_DATABASE_URL` | login in `svc_maintenance`: outbox relay, schedule, price windows |
| `CATALOG_KAFKA_BROKERS` | comma-separated; without it events stay in the outbox |
| `CATALOG_OPENSEARCH_URL` | required by the indexer; without it storefront search answers 503 |
| `CATALOG_GATEWAY_TOKEN` | at least 32 characters; `CATALOG_INSECURE_NO_GATEWAY_TOKEN=true` only with `CATALOG_ENV=development` or `test` |
| `CATALOG_SCHEDULE_INTERVAL` | scheduled publishing (api) and price windows (indexer); default `15s`, at least `1s` |

## Tests

```bash
cd services/catalog && go test ./...          # unit tests
services/catalog/scripts/integration.sh        # PostgreSQL 18 + OpenSearch in containers
```

The integration suite drives the HTTP API under forced RLS, the schedule, the category tree, and the
projection end to end: the outbox rows the API wrote are decoded and applied by the indexer, then the
storefront searches through the tenant alias (including redelivery and cross-tenant isolation). Prices and
stock are fed as records in any order: older versions, superseded and scheduled lists, malformed and
foreign events.

## Open

- CSV import jobs (`import_jobs` tables exist), collections, signed media uploads.
- A merchant's changed reporting currency reaches search with the product's next event, not at once.
- A price-list activation rewrites every priced product of the shop (8 at a time), and stock events one product each. They share one loop with the catalog's own events, so a large shop's activation delays everybody's index; bulk updates and a consumer of its own come when shops grow.
- Closing a location sends no stock event, so search goes on showing what is only there as in stock. The product page and checkout ask inventory, which knows.
- Prices published before pricing said a list's priority count as priority 0 and for everybody, and facts older than the topics' retention never arrive: publish the lists again and move the stock once when upgrading an installation with data.
- Deployment requirement: only the outbox relay's principal may produce to `catalog.products.v1`, and pricing's and inventory's to theirs (Kafka ACL); the indexer trusts the envelope's `source`.
- OpenSearch credentials/TLS options and refusing plaintext connections outside development; per-merchant rate limits on category changes (today the gateway's job).
- Re-announcing a category change loads each product separately (up to 1,000 in one transaction); batch the snapshot loads.
- A stored idempotent answer is replayed to any caller who still holds a role in the tenant, not re-checked per merchant (the body is what that caller already received).
- A dead-letter topic for events the index refuses; asynchronous re-announcement for category changes over 1,000 products.
