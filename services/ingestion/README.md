# ingestion

The first CommerceOS service. It turns a merchant's exports (orders, PSP transactions, payouts,
bank statements) into canonical, append-only records with stable identities, and announces each
committed import so reconciliation can run on a reproducible input set.

Spec: Part 05 §5.5 (import lifecycle), WF-06..08 (workflows), money rules M1–M9
(`docs/spec/money-and-rounding.md`), schema `db/ingestion/`.

## What it guarantees

| Invariant | How |
|---|---|
| Every row is accounted for (INV-I-3) | `rows_total = created + unchanged + revised + errors`, checked by the database on commit. |
| A re-import is a no-op (INV-I-2) | Records go through the natural-key registry `record_keys`: same content hash → `unchanged`; a new hash → revision n+1. Earlier revisions are never changed. |
| The same file commits once | A unique index on committed `(account, source kind, sha256)`; a re-upload answers `rejected_duplicate` with the original import id. Concurrent uploads of one file commit exactly once (integration test). |
| Inputs are reproducible (INV-I-5) | Raw files and import snapshots are content-addressed; a snapshot carries every row's stored record id, revision and canonical record (format: `libs/go/records/snapshot`), so reconciliation reads its inputs without touching this database; the commit takes a global `commit_seq`, the watermark a reconciliation run pins. The tail of every commit runs under one lock, so sequence numbers become visible in order: a reader that sees `n` has seen everything below `n`. |
| Nothing is half-written | Records, key moves, row errors, the status change and the events commit in one transaction; a crash leaves the import `received`, and `POST /retry` reprocesses it. |
| Every write is on record (WF-15) | Each write leaves one audit entry in its own transaction: `import.uploaded` (with the file's hash, not its name), `.confirmed`, `.retried`, `.rejected`, `csv_profile.created`, `.version_added`. How an upload ended is on the import. Dry runs and the `commerceos` connector leave none. |
| Events are never lost | Transactional outbox, written in commit order, relayed to Redpanda at least once and in order per merchant (16 shards, one owner per shard via advisory locks). Consumers de-duplicate on the envelope id. |
| Concurrent imports cannot deadlock | Commits on one account are serialised by an account lock; transient lock failures retry the whole transaction. |
| Money is exact | Integer minor units through `libs/go/money` (shared golden vectors with TS and Python); no floats anywhere. |
| No raw PII or card data | Customer references and raw-row hashes are HMAC-SHA256 under a per-tenant key (HKDF from the master key), so hashes cannot be matched across tenants. A row whose text or reference fields carry a card number (13–19 digits, plain or grouped, with a card brand's prefix and length, passing Luhn) is refused (`possible_card_number`) and never echoed; the schema conformance check forbids card-data columns. |
| One file cannot exhaust the service | Records over 1 MiB (quoted newlines included), more than 5 M rows or decimals over 64 characters are refused; echoed bad values are clipped; uploads have a size cap, an idle timeout and a rate floor (32 KiB/s after the first minute); at most `INGESTION_MAX_CONCURRENT_IMPORTS` imports are processed at once (503 beyond), and a slot is taken only once the file is fully received. |
| Tenant isolation | Every query runs as `app_rw` under forced RLS with `app.tenant_id` set per transaction; an unset tenant sees nothing. Callers also need a role on the account's merchant; a caller with no role there gets 404, so other merchants' accounts do not reveal that they exist. |

## The store's own orders

The built-in `commerceos` connector makes the store one more source for reconciliation (Part 05
§5.14.12, WF-40). It reads three topics and has no credentials, no profile and no row in `connectors`:

| Topic | What it takes |
|---|---|
| `orders.v1` | every version of every order: total, status, and what was captured and refunded per tender |
| `payments.v1` | which provider account a payment intent belongs to |
| `pricing.v1` | whether a stored-value account is a gift card or store credit |

An order event names neither of the last two, and the topics have no order between them, so a version
waits in `commerceos_order_versions` until everything its tenders name is known; one that waits
longer than ten minutes is logged. Every `INGESTION_STORE_INTERVAL` the ready versions of a
merchant become one import (source `event_stream`, at most 500 versions) on the merchant's active
account with provider `commerceos` and kind `order_source`. A merchant without one has its orders
kept until it is created. The first order recorded fixes the account: an order's identity includes it, so if it is
disabled, orders wait for it even when the merchant has another. Both cases are logged every hour.
Nothing else can be imported into that account.

- **The revision is the order's own version**, so gaps are normal. A version that changes nothing
  reconciliation sees (a shipment) is `unchanged`. One that arrives after a later one is refused
  (`revision_goes_back`) and the later one stands.
- **A bad order is an import error, not a failed import**: `tenders_do_not_sum`,
  `tender_amounts_invalid`, `tender_of_another_merchant`, `date_out_of_range`, and
  `conflicts_with_another_revision` when the database refuses a tender that went back, changed what it
  refers to or disappeared. Each order is written in its own savepoint.
- **The snapshot line** carries the tenders and `tender_ids`, the identity each tender keeps in every
  revision of its order.
- **No `RecordRevised`** is published: an order that moved on is not a provider's correction (WF-19).

## API

Gateway-asserted identity: `X-Tenant-Id`, `X-Principal-Type` (`user` | `api_key`), `X-Principal-Id`,
optional `X-Correlation-Id`. Errors are RFC 9457 `application/problem+json`.

| Method | Path | |
|---|---|---|
| `POST` | `/v1/imports` | multipart: `account_id`, `profile_id`, optional `profile_version`, `dry_run`, then `file` (streamed; must be the last part) |
| `GET` | `/v1/imports/{id}` | |
| `GET` | `/v1/imports/{id}/errors?after_row=&limit=` | row errors in row order, keyset paged |
| `POST` | `/v1/imports/{id}/confirm` | commit an import waiting because its error rate exceeded the profile's threshold |
| `POST` | `/v1/imports/{id}/reject` | fail a waiting import |
| `POST` | `/v1/imports/{id}/retry` | reprocess an import left `received` |
| `GET` | `/v1/records/{id}?revision=` | one canonical record, with the IDs of its newest 50 revisions |
| `GET` | `/v1/csv-profiles` | built-in and tenant profiles |
| `POST` | `/v1/csv-profiles` | `{name, provider, definition}` |
| `POST` | `/v1/csv-profiles/{id}/versions` | `{definition}`; imports keep the version they were parsed with |

Import statuses: `received → committed | awaiting_confirmation | failed | rejected_duplicate`, and
`awaiting_confirmation → committed | failed`.

A record ID names one revision, also one that was replaced since, because that is what an earlier reconciliation
run decided on. A tender keeps its ID through its order's revisions: it answers with the newest order that has it, and
`tender_id`. `revision` picks another revision of the same record. Amounts are strings of minor units. Anyone with a
read role on the merchant may read it, bank descriptions and counterparty names included; the customer reference hash
and a payout's destination account are left out. Without a role the answer is `404`, as for no record.

## CSV profiles

A profile is declarative and versioned: it maps a provider's columns onto canonical fields and
states everything that must never be guessed — delimiter, decimal mark, date order, timezone,
excess-precision policy, kind and status vocabularies, sign conventions.

```json
{
  "format": 1, "source_kind": "bank_statement",
  "delimiter": ";", "decimal_mark": ",", "excess_precision": "reject",
  "timezone": "Asia/Dhaka", "datetime_format": "rfc3339", "date_format": "dmy_slash",
  "currency": {"fixed": "BDT"},
  "columns": {"booked_date": "Date", "description": "Narrative"},
  "debit_credit": {"debit": "Debit", "credit": "Credit"},
  "max_error_rate_bps": 0
}
```

Four generic built-in profiles ship with the schema (`db/ingestion/0002_builtin_profiles.sql`).
Unknown fields, an unknown transaction kind or payout status, a sign that contradicts the kind
(M1.5), `net ≠ gross + fee` (M1.6), a currency other than the account's, and sub-minor precision
are row errors with a reason code — never silently coerced. A bank line without a stable reference
gets a synthetic identity: a hash of its content and its occurrence index (M8.3).

## Run

```bash
# unit tests (Go runs in the pinned image; nothing to install)
docker run --rm -v "$PWD":/src -w /src golang:1.27-alpine go test ./libs/go/money/... ./services/ingestion/...
# integration tests: PostgreSQL 18 + real migrations + forced RLS, in throwaway containers
services/ingestion/scripts/integration.sh
# image
docker build -f services/ingestion/Dockerfile -t commerceos/ingestion .
```

| Variable | |
|---|---|
| `INGESTION_DATABASE_URL` | login role in `app_rw` (required) |
| `INGESTION_OBJECT_DIR` | object store root (required) |
| `INGESTION_HASH_KEY` | ≥ 32 bytes, hex; master key of the per-tenant hashing keys (required) |
| `INGESTION_RELAY_DATABASE_URL` | login role in `svc_maintenance`; enables the outbox relay and the `commerceos` connector |
| `INGESTION_KAFKA_BROKERS` | comma-separated; required with them |
| `INGESTION_STORE_INTERVAL` | how often waiting store orders are imported, default `30s` |
| `INGESTION_GATEWAY_TOKEN` | shared secret the gateway sends in `X-Gateway-Token` (required; `INGESTION_INSECURE_NO_GATEWAY_TOKEN=true` waives it for local development only) |
| `INGESTION_MAX_CONCURRENT_IMPORTS` | default 4 |
| `INGESTION_MAX_UPLOAD_BYTES` | default 256 MiB |
| `INGESTION_HTTP_ADDR` | default `:8080` |

## Open

- **[OPEN] Identity.** Gateway headers plus a shared token; a signed gateway assertion or mTLS
  replaces this when the gateway exists.
- **[OPEN] Object storage.** Filesystem adapter only; the S3-compatible adapter with server-side
  encryption for raw files is next. Snapshots are NDJSON (Parquet later).
- **[OPEN] Quotas, retention and dead letters.** Per-tenant upload quotas and rate limits belong at
  the gateway; raw files and snapshots are kept with no retention job yet. An event the broker keeps refusing blocks its shard and is logged as an error from the
  fifth attempt; parking it in a dead-letter state with an alert is next.
- **[OPEN] Old revisions by ID.** Nothing records which month a replaced revision is in, so reading one, or listing a
  record's revisions, probes an index in every monthly partition. Not measured with years of partitions.
- **[OPEN] Synthetic bank identities** distinguish lines that are identical in every field only by
  their order in the file; a bank export that reorders such lines swaps their identities (the
  content is identical, so nothing reconciles differently).
- **[OPEN] Card-number detection is a guard, not a guarantee.** A number glued to other digits in
  the same group (`99994111 1111 1111 1111`) is not found, and only the first and last 64 digits
  of a longer run are examined. The schema never has a card column either way.
- **[OPEN] Async processing.** Imports process within the request; very large files want a
  resumable upload and a worker.
- **[OPEN] Connectors.** API sync with providers.
- **[OPEN] Store orders.** The connector starts at the beginning of what the topics still hold; there is
  no backfill for orders older than their retention. Settled rows of `commerceos_order_versions` have no
  retention job yet: they are what makes a redelivered event a no-op. Redemptions
  (`StoredValueRedeemed`) are not records yet, so a gift-card tender is not checked against pricing's
  ledger. A record does not say which order of the store it is: only its number, not the `orders` ID.
- **[TARGET] Throughput.** The design target is 100k rows/s per worker for parsing; it has not
  been measured. The commit currently writes one record per round trip.
