# 08 — Database Design

> Status: **Draft v0.2** (batch B; commerce databases added in B2, corrected in B3) · Depends on: [05 — Domain model](05-domain-model.md), [Money rules](money-and-rounding.md)
> **Normative DDL lives in [`db/`](../../db)**, not in this document. This document explains the design; the SQL is the source of truth and is validated by `db/validate.sh` (§8.21).
>
> **Batch B2 complete; corrected in B3:** commerce service databases were added in §8.24 one service per commit, and the workflow reviews of B3 corrected them (the corrections are noted where they apply). Done: `payments` (with refunds moved out of `ingestion`, [ADR-003](../adr/003-payments-owns-money-movement.md)), platform customers, catalog, pricing, inventory, checkout, orders, fulfilment, support, dispatcher customer messages. NoSQL designs for DynamoDB, Redis, OpenSearch and ClickHouse are validated by `db/validate-nosql.sh` (§8.23). Batch B2 is complete.

---

## 8.1 Stores at a glance

| Store | Role | Owner(s) | Why this store |
|---|---|---|---|
| PostgreSQL 18 (one database per service) | System of record for every aggregate | platform, ingestion, recon, exceptions, dispatcher, ai, payments (commerce services in §8.24) | Transactions, constraints, row-level security, partitioning, and mature tooling. Financial invariants are enforced *in the database*, not only in code. |
| S3-compatible object store (MinIO locally) | Immutable, content-addressed Parquet snapshots; run results; findings files; raw uploads | ingestion, recon | Large immutable blobs; cheap; content addressing makes writes idempotent and replay exact. |
| DynamoDB (AWS) / Redis (self-hosted) | Edge idempotency cache and provider-webhook de-duplication at ingress | platform gateway, ingestion | Absorbs retry storms and webhook floods before they reach Postgres; key-only access with TTL. Not authoritative (§8.18). |
| Redis | Rate limiting, live run progress, leader election, short-lived caches | gateway, recon, platform | Sub-millisecond counters, pub/sub, TTL keys. Never a system of record. |
| ClickHouse | Analytics read model (CQRS) | analytics | Columnar aggregation over millions of items without loading the transactional databases. Rebuildable. |
| Redpanda | Event log between services | all (via outbox) | Covered in Parts 05 §5.9 and 10. Retention: 7 days default; replay of projections uses snapshots + events. |

## 8.2 Cross-cutting decisions

| # | Decision | Rationale | Alternative rejected |
|---|---|---|---|
| DB-1 | **Database per service**, one Postgres cluster per environment (separate RDS instances only where load requires) | Enforces bounded-context ownership; no hidden coupling through shared tables | Shared database with schemas per service — cheaper, but invites cross-schema joins that silently couple services |
| DB-2 | **Composite primary keys `(tenant_id, id)`** on every tenant-owned table; foreign keys include `tenant_id` | A foreign key cannot point to another tenant's row — isolation by construction; a tenant's rows are adjacent in every B-tree | Global `id` PK + separate tenant column — permits cross-tenant references if application code errs |
| DB-3 | **UUIDv7** identifiers (`uuidv7()` native in PostgreSQL 18), prefixed in the public API (`run_…`, `exc_…`) | Time-ordered → right-leaning B-tree inserts (no random page splits as with UUIDv4); globally unique across services; generated in any language | `bigserial` — leaks volume, collides across services; UUIDv4 — index fragmentation |
| DB-4 | **Row-level security, forced**, keyed on `app.tenant_id` set with `SET LOCAL` per transaction; unset context matches nothing | Second, independent isolation layer under the application's own checks; fail-closed | Application filtering only — one missed `WHERE` is a cross-tenant leak |
| DB-5 | **Append-only financial data enforced by privilege and trigger**: the application role has no `UPDATE`/`DELETE` on audit and record tables; `forbid_column_updates` guards decision fields where status must still advance | Immutability does not depend on code review | Convention only |
| DB-6 | **Money = `bigint` minor units + `char(3)` currency**, sign rules as CHECK constraints (M1.5, M1.6, M5.1) | Invariants hold even for writes from a buggy service or a manual fix | `numeric` amounts — slower, and invites fractional minor units |
| DB-7 | **Invariants that span rows use deferred constraint triggers** (payout decomposition sums, last-admin rule) | Checked at commit, so multi-row writes in one transaction are allowed | Application-only checks |
| DB-8 | **Plain SQL migrations** run by `golang-migrate` as a Kubernetes Job per service, identical for all three languages | One migration discipline across TS, Go and Python; no ORM owns the schema | Per-language ORMs (Prisma, GORM, SQLAlchemy) generating schema — three dialects of truth |

## 8.3 Shared infrastructure tables (every service database)

Source: [`db/shared/0000_shared.sql`](../../db/shared/0000_shared.sql), [`db/shared/0001_tenancy_replica.sql`](../../db/shared/0001_tenancy_replica.sql).

| Table | Purpose | Key design points |
|---|---|---|
| `outbox_events` | Transactional outbox | Written in the same transaction as the state change. `shard = hashtext(partition_key) & 15` (generated column). Each relay instance owns shards through `pg_try_advisory_lock` and publishes its shard **in id order**, so per-key ordering survives horizontal scaling of the relay — a plain `FOR UPDATE SKIP LOCKED` relay would reorder events of the same key across instances. Partial index on unpublished rows keeps the hot set tiny. |
| `inbox_messages` | Idempotent consumers | `(consumer, message_id)` PK; inserted **in the same transaction as the consumer's effects**, which is what makes effects exactly-once over an at-least-once log. `message_id` is text because provider webhook IDs are not UUIDs. |
| `idempotency_records` | Authoritative API idempotency | `(tenant_id, scope, key)`; stores request hash (to reject key reuse with a different body), status and the response for replay. Expires after 24 h. |
| `replica_*` | Read-only tenancy projections (merchants, provider accounts, tenant settings, role bindings) | Maintained from `platform.tenancy.v1` by [`tenancy-replica`](../../services/tenancy-replica/README.md), one instance per service database, running as `svc_maintenance`. `source_version` makes out-of-order events harmless: an event applies only if newer. The reading position is stored beside the rows (`replica_positions`), so a restored database reads the revocations it is missing again. Local foreign keys reference replicas, so a connector cannot exist for an account the service has never heard of. |

Helper routines: `app_current_tenant()`, `enable_tenant_rls(regclass)`, `forbid_column_updates(cols…)`, `ensure_monthly_partitions(parent, key_type, from_month, months)`.

## 8.4 `platform` database

Source: [`db/platform/0001_init.sql`](../../db/platform/0001_init.sql).

| Table | Purpose | Notable constraints / invariants | Indexes |
|---|---|---|---|
| `tenants` | Tenant settings (tolerance ceiling, retention, rule-approval policy) | RLS on `id`; ceiling ≥ 0, bps 0–10000 | `slug` unique |
| `merchants` | Merchant config: time zone, reporting currency, approval and variance thresholds | thresholds ≥ 0 | PK |
| `provider_accounts` | Registry of PSP, wallet, bank and order-source accounts | unique `(tenant, provider, external_account_id)` (INV-T-4); money accounts must have `settlement_tz` | by merchant |
| `users` | OIDC-linked users | unique `(tenant, issuer, subject)`; unique lower(email) per tenant | — |
| `roles`, `role_permissions` | Global role catalogue with `rank` (INV-T-6): the reconciliation roles, plus the commerce and support roles of Part 05 §5.4 (migration 0003) | — | — |
| `role_bindings` | Role grants, optionally merchant-scoped | one active binding per principal/role/merchant; **deferred trigger: tenant keeps ≥ 1 active admin** (INV-T-5) | by principal (active only) |
| `api_keys` | Hashed API keys | secret stored as HMAC-SHA256 (32 bytes) with a server-side pepper; prefix unique | prefix |
| `audit_chain_heads` | Per-tenant chain head (`last_seq`, `last_hash`) | single serialisation point per tenant | PK |
| `audit_log` | Append-only, hash-chained audit entries, partitioned monthly | no UPDATE/DELETE privilege (INV-A-1) | by subject, by actor |

**Runtime additions** ([`0004_runtime.sql`](../../db/platform/0004_runtime.sql), with the service): `user_invitations` (one-time token stored as SHA-256, 72 h, at most one open per user; an invited user has no OIDC identity until it accepts, `user_identity_bound`), `platform_bootstrap` (the installation's bootstrap token is spent once), the sign-in lookups `auth_lookup_tenant` / `auth_lookup_user` / `auth_lookup_invitation` (each one row by one exact key, the `auth_lookup_api_key` pattern below), and `ensure_audit_partitions()` so the audit writer, which runs as `app_rw`, gets this month's and the next two months' `audit_log` partitions without DDL rights. Two triggers make the chain's shape a database rule: an entry must be the head's next one (`seq = last_seq + 1`, `prev_hash = last_hash`), and the head moves one appended entry at a time (it cannot skip, rewind or point at a hash that was not appended); hashes are still computed and checked in the service (Q7). An active user needs an identity; an invited user who is disabled never had one.

**Why API keys use HMAC, not Argon2:** API keys are 32+ random bytes, so brute force is infeasible and a slow hash only adds latency to every request. Passwords would need Argon2id, but CommerceOS never stores passwords (OIDC).

**Authentication before tenant context:** `auth_lookup_api_key(prefix)` is the only cross-tenant read: it returns one key's hash by prefix, nothing else. It runs as `svc_owner`, which is itself subject to the forced tenant policy, so a second, narrow policy (`api_keys_auth_lookup`, `FOR SELECT TO svc_owner`) lets the owner read keys; no login role is `svc_owner`, so only this function uses it. Everything after authentication runs under RLS. (Other `SECURITY DEFINER` functions in commerce services exist to keep the app role away from ledger columns; they stay under RLS, see §8.24.5.)

## 8.5 `ingestion` database

Source: [`db/ingestion/0001_init.sql`](../../db/ingestion/0001_init.sql).

| Table | Purpose | Notable constraints / invariants | Partitioning / indexes |
|---|---|---|---|
| `csv_profiles`, `csv_profile_versions` | Built-in (`tenant_id IS NULL`) and tenant profiles; immutable versions with definition hash | RLS: read own + built-in, write own | — |
| `connectors` | API or file connectors per account | API mode requires `credentials_ref` (a secret-manager path; secrets never enter the DB); file mode requires a profile | due-for-sync partial index |
| `imports` | One ingestion unit | INV-I-3 rows accounted; committed ⇒ snapshot hash, URI, `commit_seq`; same file committed once per account and source kind (partial unique) | in-flight partial index |
| `import_errors` | Every rejected row | stores a **hash** of the raw row; the raw row lives only in the encrypted raw upload | PK |
| `record_keys` | **Natural-key registry**: identity, current revision, current record ID and partition key | PK = natural key; unique current record | — |
| `provider_transactions` | Canonical balance-affecting events; `payment_reference` holds `cos_payment_intent_id` for first-party captures and refunds (§5.14.12) | M1.5 sign-by-kind; M1.6 `net = gross + fee`; M5.1 FX all-or-nothing; append-only trigger | **monthly by `occurred_at`**; by payout, by order reference, by account+time |
| `orders` | Merchant orders: imported, or first-party from the `commerceos` connector (with `order_tenders`) | `amount ≥ 0`; customer reference stored only as a keyed hash | monthly by `ordered_at` |
| `payouts` | Provider payouts | `amount ≤ 0` (M1.4); append-only trigger | unpartitioned (low volume) |
| `bank_statement_lines` | Bank credits and debits | `amount ≠ 0`; `identity ∈ {provider, synthetic}` (M8.3) | monthly by `booked_date` |
| `order_tenders` | How a first-party order was paid (from the `commerceos` connector, Part 05 §5.14.12) | provider tender ⇒ account + payment-intent reference; other tenders ⇒ stored-value reference; an `id` derived from the order's natural key and tender index, the same in every revision (record kind `order_tender`); 0 ≤ refunded ≤ captured ≤ amount per tender, carried by each order revision so later captures (S7) and refunds reach reconciliation, never lower than an earlier revision nor higher than a later one (revisions of one order are serialised), and no revision drops a tender (a revision written with no tenders at all is not checked: the connector always writes them, §5.14.12); stored-value tenders captured in full at placement; **tenders sum to the order amount** (deferred trigger) | by payment-intent reference (the exact-match key, claim D6) |
| `commerceos_order_versions` | Every version of a store order, once, waiting until its tenders are known and then settled by one import (`0004`) | a redelivered event changes nothing; pending ⇒ content, settled ⇒ import and no content | partial index on what is pending, by merchant |
| `commerceos_sources` | The account a merchant's own orders are recorded on, fixed by the first one recorded | one per merchant, since an order's identity includes its account | PK |
| `commerceos_payment_intents`, `commerceos_stored_values` | Which provider account an intent belongs to; whether an account is a gift card or store credit | the first event that says it is enough: neither ever changes | PK |

*Refunds (`provider_actions`) moved to `payments` (§8.24.1, ADR-003); ingestion is read-only towards providers.*

**Why the registry exists.** Postgres requires unique indexes on a partitioned table to include the partition key. A provider correction can change `occurred_at`, moving the revision to a different partition, so a unique constraint on the record table alone cannot guarantee "one current revision per natural key". `record_keys` is small, unpartitioned, and the row the ingest transaction locks (`INSERT … ON CONFLICT … DO UPDATE`) to decide *unchanged / new / revised*. It also routes point lookups (`current_partition_key`) so a lookup by ID prunes to one partition.

## 8.6 `recon` database

Source: [`db/recon/0001_init.sql`](../../db/recon/0001_init.sql).

| Table | Purpose | Notable constraints / invariants | Partitioning / indexes |
|---|---|---|---|
| `scopes`, `scope_versions` | Unit of consistency; `head_run_id` is the CAS target (INV-R-8); `rerun_requested_at` coalesces triggers | member accounts non-empty | — |
| `rule_sets`, `rule_set_versions` | Versioned rule definitions | one active version per rule set; **definition and hash immutable** (trigger, INV-R-10) | partial unique on active |
| `matching_rules` | Queryable projection of a version's rules | unique priority per version; tolerance bounds | — |
| `manual_directives` | Human decisions as engine inputs (D4) | append-only; one directive per resolution (idempotency); a directive revoked at most once | by scope |
| `reconciliation_runs` | Runs **and** the run work queue | completed ⇒ result/open-items/findings hashes; running ⇒ lease + fencing token; ≤ 3 supersessions; **one active live run per scope** (partial unique) | claimable, expired-lease, by fingerprint |
| `run_partitions` | Parallel work units of a large run | done ⇒ result URI + hash; leases with fencing | claimable, expired |
| `open_items_snapshots` | Content-addressed carried-forward state (D2) | PK on hash | — |
| `run_diffs` | What-if diff summaries | — | — |
| `reconciliation_items` | One verdict per record per live run | group presence by outcome; matched ⇒ variance 0 (INV-R-4); trace required unless excluded (INV-R-3) | **monthly by `run_created_at`** |
| `match_groups`, `match_group_members` | Groups and members | group originates from a rule **xor** a directive; **record in ≤ 1 confirmed group per run** (partial unique, INV-R-1) | monthly |
| `decision_traces` | Explanations (JSONB, **LZ4-compressed**) | reason code required | monthly |
| `payout_decompositions`, `payout_components` | Waterfalls | `components + residual = −payout` (CHECK); **Σ components = declared sum** (deferred trigger) — together INV-R-2 | monthly |

**What-if results are not stored here.** They are written to the object store with a 90-day lifecycle; only the run row and `run_diffs` remain. This keeps the transactional database proportional to *live* work.

**Live results are derivable.** Because runs are deterministic (INV-R-7), result partitions older than the online window (default 13 months) may be dropped: the run row keeps its fingerprint and result hash, and replay regenerates identical results on demand. This requires keeping engine container images for every released `engine_version` (Part 14) — a deliberate trade of storage cost for compute on rare historical lookups.

## 8.7 `exceptions` database

Source: [`db/exceptions/0001_init.sql`](../../db/exceptions/0001_init.sql).

| Table | Purpose | Notable constraints / invariants | Indexes |
|---|---|---|---|
| `exceptions` | Exception aggregate root | **one non-terminal exception per fingerprint** (partial unique, INV-E-1; the upsert target for finding sync); closed ⇔ `closed_at` + `closed_reason`; snoozed ⇔ `snoozed_until`; optimistic `version` | work queue `(tenant, merchant, status, severity_rank DESC, opened_at, id)`; GIN on `subject_refs` |
| `exception_occurrences` | One row per run in which the exception was observed | PK `(exception, run)` makes sync idempotent | PK |
| `exception_comments` | Discussion | length bounds | — |
| `exception_resolutions` | Resolution decisions + saga status | **four eyes** (INV-E-3); approval required ⇒ approver before applying; notes for risky kinds (INV-E-4); refunds always need approval; **decision fields immutable** (trigger) | saga-deadline partial, pending-approval partial |
| `resolution_transitions` | Append-only saga history | `(resolution, seq)` | PK |
| `fingerprint_suppressions` | Expiring suppressions from false-positive dismissals | — | PK |

`severity_rank` is a stored generated column so the work queue can be served by one index scan in severity order (§8.13, Q2).

## 8.8 `dispatcher` database

Source: [`db/dispatcher/0001_init.sql`](../../db/dispatcher/0001_init.sql).

| Table | Purpose | Notable constraints | Partitioning / indexes |
|---|---|---|---|
| `webhook_endpoints` | Merchant endpoints | `https://` only; signing secret envelope-encrypted with a KMS key reference; disabled ⇒ reason | active partial |
| `webhook_deliveries` | One delivery per (endpoint, event) | unique `(tenant, endpoint, event, event_occurred_at)` (INV-N-1); attempts ≤ 20 | **monthly by `event_occurred_at`** (deterministic from the event, so the uniqueness key includes the partition key without ambiguity); due partial |
| `webhook_attempts` | Attempt log with truncated response | snippet ≤ 1 KiB | monthly by `started_at` |

Customer message templates and messages (migration 0002) and the runtime additions of both halves (migration 0003) are described with the commerce services in §8.24.10.

## 8.9 `ai` database

Source: [`db/ai/0001_init.sql`](../../db/ai/0001_init.sql), [`db/ai/0002_runtime.sql`](../../db/ai/0002_runtime.sql).

| Table | Purpose | Notable constraints |
|---|---|---|
| `tenant_ai_settings` | Whether AI is on, and the daily cost limit | no row, or a new one, means off |
| `investigations` | One AI investigation, or one piece of help with a support ticket, with model, prompt version, tokens, cost (micro-USD integer), latency | completed ⇒ all citations verified or no claims (INV-AI-1); a withheld answer and support text are never stored; a finished row never changes; one under way per exception; running ⇒ lease |
| `investigation_tool_calls` | Every tool call with its authorisation decision and the SHA-256 of its result | references evidence; does not copy records; no hash ⇔ an error code; an unauthorised call has no result |
| `investigation_citations` | Claim → tool call → evidence field → cited value → verified flag | composite PK prevents duplicate citations; a verified one rests on a call that returned something |
| `suggested_actions` | Inert proposals | accepted ⇔ human `accepted_by` and a real `resolution_id` (INV-AI-3); starts inert; `refund_customer` is not a possible kind |

Work is queued in `investigations` itself. A worker lists due rows across tenants as `svc_maintenance` and claims one as `app_rw`. A row whose lease ran out becomes `failed` (`interrupted`) and counts at its cost limit, since what it spent is unknown. The day's spending is the cost of the day's finished rows plus the cost limits of those under way, read while the tenant's settings row is locked.

## 8.10 Entity-relationship diagrams (key relationships)

```mermaid
erDiagram
  tenants ||--o{ merchants : has
  merchants ||--o{ provider_accounts : owns
  tenants ||--o{ users : has
  users ||--o{ role_bindings : granted
  tenants ||--|| audit_chain_heads : chains
  tenants ||--o{ audit_log : records
```

```mermaid
erDiagram
  replica_provider_accounts ||--o{ connectors : "configured for"
  connectors ||--o{ imports : produces
  imports ||--o{ import_errors : rejects
  imports ||--o{ provider_transactions : creates
  imports ||--o{ orders : creates
  imports ||--o{ payouts : creates
  imports ||--o{ bank_statement_lines : creates
  record_keys ||--|| provider_transactions : "current revision"
  payouts ||--o{ provider_transactions : "contains (payout_external_id)"
```

```mermaid
erDiagram
  scopes ||--o{ scope_versions : versions
  scopes ||--o{ rule_sets : has
  rule_sets ||--o{ rule_set_versions : versions
  rule_set_versions ||--o{ matching_rules : contains
  scopes ||--o{ manual_directives : receives
  scopes ||--o{ reconciliation_runs : "runs (head = latest live)"
  reconciliation_runs ||--o{ run_partitions : "split into"
  reconciliation_runs ||--o{ reconciliation_items : verdicts
  reconciliation_runs ||--o{ match_groups : forms
  match_groups ||--o{ match_group_members : contains
  reconciliation_runs ||--o{ decision_traces : explains
  reconciliation_runs ||--o{ payout_decompositions : decomposes
  payout_decompositions ||--o{ payout_components : "broken into"
```

```mermaid
erDiagram
  exceptions ||--o{ exception_occurrences : "seen in runs"
  exceptions ||--o{ exception_comments : discussed
  exceptions ||--o{ exception_resolutions : "resolved by"
  exception_resolutions ||--o{ resolution_transitions : history
```

## 8.11 Normalisation and denormalisation

The transactional schemas are in 3NF except for these deliberate, documented denormalisations:

| Denormalisation | Where | Why | How consistency is kept |
|---|---|---|---|
| `matching_rules` duplicates `rule_set_versions.definition` | recon | List and validate rules with SQL; analytics | Written in the same transaction; the version is immutable, so it can never drift |
| `group_status` on `match_group_members` | recon | Needed for the partial unique index enforcing INV-R-1 | Rows are immutable after the run completes; written together with the group |
| `run_created_at` on every result row | recon | Partition key for results (pruning and drop-by-month) | Copied from the run at write time; runs are immutable |
| `merchant_id` on canonical records | ingestion | Every query filters by merchant; avoids a join to accounts | Account → merchant is immutable (INV-T-3) |
| `severity_rank`, `occurrence_count`, `last_seen_at` on `exceptions` | exceptions | One-index work queue; list views without aggregating occurrences | Generated column / updated in the same transaction as the occurrence insert |
| `replica_*` tables | all services | Authorisation and validation without synchronous calls | Versioned projection; eventual consistency bounded by event lag (SLO in Part 04) |
| Analytics in ClickHouse | analytics | OLAP workload | Rebuildable projection (§8.20) |

## 8.12 Index design principles

1. **Tenant first.** Every index on a tenant table starts with `tenant_id` (it is also the RLS predicate), so tenant data is contiguous and the planner can use the index for the RLS filter.
2. **Partial indexes for queues and hot sets**: unpublished outbox rows, claimable runs, expired leases, due deliveries, open exceptions. These stay small regardless of table size.
3. **Keyset-friendly composite order**: the index column order matches the API's sort order (e.g. exception queue), so pagination is an index range scan, never `OFFSET`.
4. **No index without a query.** Each index above names the access pattern it serves; an index without one is removed in review. (Write amplification on append-heavy record tables is the main cost.)
5. **GIN only where containment queries exist** (`exceptions.subject_refs` for "exceptions involving this record").
6. **Partition-local indexes** are created on the parent and inherited, so new monthly partitions get them automatically.

## 8.13 Example queries and their performance

Placeholders `$n` are bind parameters; all run inside a transaction that has executed `SET LOCAL app.tenant_id = …`.

**Q1 — Claim the next run (recon worker).**
```sql
WITH next AS (
  SELECT tenant_id, id FROM reconciliation_runs
  WHERE status = 'requested' AND not_before <= now()
  ORDER BY not_before, requested_at
  LIMIT 1
  FOR UPDATE SKIP LOCKED)
UPDATE reconciliation_runs r
SET status = 'running', lease_owner = $1, lease_expires_at = now() + interval '60 seconds',
    fencing_token = nextval('fencing_token_seq'), attempt = r.attempt + 1, started_at = coalesce(r.started_at, now())
FROM next WHERE r.tenant_id = next.tenant_id AND r.id = next.id
RETURNING r.*;
```
*Performance:* served by the partial index `runs_claimable`; `SKIP LOCKED` lets N workers claim concurrently without blocking each other. The worker role runs with `svc_maintenance` for claiming (cross-tenant), then switches to tenant context for the run's own reads and writes. The fencing token is checked on every subsequent write (`… WHERE fencing_token = $token`), so a worker that lost its lease cannot write.

**Q2 — Exception work queue, keyset pagination.**
```sql
SELECT id, type, severity, amount_minor, currency, opened_at, status
FROM exceptions
WHERE tenant_id = $1 AND merchant_id = $2 AND status = ANY($3)
  AND (severity_rank, opened_at, id) < ($4, $5, $6)    -- cursor from the previous page (DESC on rank)
ORDER BY severity_rank DESC, opened_at, id
LIMIT 50;
```
*Performance:* note the mixed sort direction; the row-comparison cursor is valid only when all keys sort in the same direction. The implementation therefore encodes the cursor as `(−severity_rank, opened_at, id)` and the index on `(tenant_id, merchant_id, status, severity_rank DESC, opened_at, id)` supports the equivalent predicate `severity_rank < $4 OR (severity_rank = $4 AND (opened_at, id) > ($5, $6))`. Cost is O(page size) regardless of page depth; `OFFSET` would be O(offset).

**Q3 — Payout waterfall for the UI (latest completed live run).**
```sql
SELECT c.component, c.amount_minor, c.record_count, d.residual_minor, d.status
FROM scopes s
JOIN reconciliation_runs r ON r.tenant_id = s.tenant_id AND r.id = s.head_run_id
JOIN payout_decompositions d ON d.tenant_id = r.tenant_id AND d.run_id = r.id AND d.run_created_at = r.requested_at
JOIN payout_components c ON c.tenant_id = d.tenant_id AND c.run_id = d.run_id
                        AND c.payout_id = d.payout_id AND c.run_created_at = d.run_created_at
WHERE s.tenant_id = $1 AND s.id = $2 AND d.payout_id = $3
ORDER BY c.amount_minor DESC;
```
*Performance:* the equality on `run_created_at` lets the planner prune to one monthly partition per result table; all joins are PK lookups. (`run_created_at` is set from the run's `requested_at`.)

**Q4 — Manual-match candidate search (console, for an unmatched capture).**
```sql
SELECT o.id, o.external_id, o.amount_minor, o.ordered_at,
       abs(o.amount_minor - $3) AS amount_diff,
       row_number() OVER (ORDER BY abs(o.amount_minor - $3), abs(extract(epoch FROM o.ordered_at - $4)), o.id) AS rank
FROM orders o
JOIN record_keys k ON k.tenant_id = o.tenant_id AND k.current_record_id = o.id
WHERE o.tenant_id = $1 AND o.merchant_id = $2 AND o.currency = $5
  AND o.ordered_at BETWEEN $4 - interval '7 days' AND $4 + interval '1 day'
  AND o.amount_minor BETWEEN $3 - $6 AND $3 + $6
ORDER BY rank
LIMIT 10;
```
*Performance:* the time bounds prune to one or two monthly partitions; the join to `record_keys` restricts to current revisions. This is an **interactive helper** for humans — bulk matching never runs in SQL; the Go engine matches over Parquet snapshots.

**Q5 — Commit a live run (one transaction).**
```sql
UPDATE scopes SET head_run_id = $run, head_open_items_hash = $oi, updated_at = now()
WHERE tenant_id = $t AND id = $scope AND head_run_id IS NOT DISTINCT FROM $base;      -- CAS (INV-R-8)
-- if 0 rows: mark run superseded and stop; otherwise:
UPDATE reconciliation_runs SET status = 'completed', result_hash = $rh, … , completed_at = now()
WHERE tenant_id = $t AND id = $run AND fencing_token = $token;                          -- fencing
INSERT INTO outbox_events (tenant_id, topic, partition_key, event_type, payload) VALUES (…'recon.runs.v1', $scope, …);
```
*Performance and correctness:* the conditional UPDATE is an atomic compare-and-set under READ COMMITTED (the row lock serialises competing commits; the loser re-evaluates its predicate and updates zero rows). No SERIALIZABLE retry loop is needed.

**Q6 — Outbox relay for one shard.**
```sql
SELECT pg_try_advisory_lock(hashtext('outbox'), $shard);       -- once, on acquiring the shard
SELECT id, topic, partition_key, event_type, payload, headers
FROM outbox_events WHERE shard = $shard AND published_at IS NULL
ORDER BY id LIMIT 500;
-- publish to Redpanda (idempotent producer), then:
UPDATE outbox_events SET published_at = now() WHERE id = ANY($published_ids);
```
*Performance:* the partial index `(shard, id) WHERE published_at IS NULL` holds only the backlog. A crash between publish and update re-publishes the batch: acceptable, because every consumer is idempotent on event `id`.

**Q7 — Verify the audit hash chain for a tenant.**
```sql
SELECT seq FROM (
  SELECT seq, prev_hash, lag(hash) OVER (ORDER BY seq) AS expected_prev, seq - lag(seq) OVER (ORDER BY seq) AS step
  FROM audit_log WHERE tenant_id = $1 AND recorded_at >= $2) t
WHERE (expected_prev IS NOT NULL AND prev_hash <> expected_prev) OR step <> 1;
```
*Performance:* a sequential scan of the tenant's audit partitions in `seq` order; run by the nightly verifier and on demand by auditors. Recomputing each `hash` (SHA-256 over the canonical entry) happens in the verifier process, not SQL. Any returned row is a tamper or gap alarm.

## 8.14 Partitioning

| Table(s) | Key | Granularity | Why this key |
|---|---|---|---|
| `provider_transactions` | `occurred_at` | monthly | Queries are time-bounded (windows, ageing); old months become cold and can move to cheaper storage |
| `orders` | `ordered_at` | monthly | Same |
| `bank_statement_lines` | `booked_date` | monthly | Same |
| recon result tables | `run_created_at` | monthly | Retention by dropping whole partitions (results are derivable) |
| `audit_log` | `recorded_at` | monthly | Retention and verification by period |
| `webhook_deliveries`, `webhook_attempts` | event time / attempt time | monthly | Retention (deliveries 90 days) |

**Why not partition by tenant?** Tenant sizes are extremely skewed: hash partitioning by tenant gives no pruning for time-window queries, which dominate, and list partitioning per tenant does not scale to many tenants. Tenant locality is already achieved by `tenant_id`-leading indexes. If one tenant becomes large enough to need isolation, the answer is a dedicated database for that tenant (cell architecture, Part 06), not partitioning.

**Partition management:** `ensure_monthly_partitions` is run by a maintenance CronJob to keep three months ahead (pg_partman is an acceptable replacement where available). There is **no default partition**: a row outside existing partitions fails loudly rather than landing in a catch-all partition that later blocks partition creation. Ingestion validates `occurred_at` against a sanity window before insert so a malformed date fails the row, not the transaction.

## 8.15 Transactions, isolation, locking and concurrency

**Isolation level:** READ COMMITTED everywhere. Invariants are enforced by constraints, unique indexes, conditional updates and row locks — mechanisms that are correct under READ COMMITTED — rather than by SERIALIZABLE, which would add retry loops to every write path in three languages for no invariant that needs it. If a future invariant needs predicate locking, that transaction alone runs SERIALIZABLE with a bounded retry.

**The critical transactions:**

| Transaction | Locks taken | Why it is safe |
|---|---|---|
| Import commit (ingestion) | `record_keys` rows via upsert, in **ascending natural-key order** | Sorted order prevents deadlocks between concurrent imports touching overlapping keys |
| Run claim (recon) | One run row, `SKIP LOCKED` | No waiting between workers |
| Run commit (recon) | Scope row (CAS), run row (fencing) — always scope then run | Fixed order; CAS makes concurrent commits serialise and the loser supersede |
| Finding sync (exceptions) | Exception rows via `INSERT … ON CONFLICT (tenant_id, scope_id, fingerprint) WHERE status NOT IN (…) DO UPDATE`, in **ascending fingerprint order**, batches of 500 | Sorted batches prevent deadlocks; each batch is idempotent through `exception_occurrences` PK |
| Resolution approval (exceptions) | Resolution row `FOR UPDATE` + optimistic `version` | Approver-≠-proposer and status checks hold at the moment of change |
| Audit append (platform) | `audit_chain_heads` row `FOR UPDATE` | Single writer per tenant chain; the topic is partitioned by tenant so one consumer owns a tenant at a time — the lock is a safety net, not a contention point |

**Cross-row checks and write skew.** A deferred trigger that checks a *sum or existence across rows* ("refunds ≤ captured", "tenders = order amount", "at least one admin") is not safe under READ COMMITTED on its own: two transactions can each see only committed rows plus their own, both pass, and together break the rule. Every such check therefore first takes a lock on the *parent* that serialises writers, then runs its query; under READ COMMITTED that query takes a new snapshot after the lock is granted and sees every row committed before it.

| Check | Serialising lock | Why this lock |
|---|---|---|
| Refunds ≤ captured (payments) | intent row `FOR NO KEY UPDATE` | the app role may update intents; `FOR SHARE` would not block other refunders |
| Tenders = order amount (ingestion) | `pg_advisory_xact_lock(hash(tenant, order))` | the app role has no `UPDATE` on imported orders, which `SELECT … FOR UPDATE` requires |
| Last admin (platform, INV-T-5) | tenant row `FOR NO KEY UPDATE` | revocations of one tenant are rare; serialising them is free |
| Promotion limits, stored value, stock (pricing, inventory) | the counter row itself, via the `UPDATE` in the trigger | the counter's CHECK is the rule, so the row lock is already the serialisation point |

The first three were found by review and confirmed with the race harness (§8.23); in a negative control without the locks, 40 concurrent sessions left a tenant with **zero** admins and booked **350,000** of tenders on a 10,000 order. Single-writer aggregates (a recon run's payout decomposition, written by the run that owns the scope) do not need the extra lock.

**Timeouts:** `lock_timeout = 5s`, `statement_timeout = 30s` for API transactions; batch jobs set their own explicit limits. `idle_in_transaction_session_timeout = 60s` protects against leaked transactions holding locks.

**Deadlock prevention rules:** (1) lock in a documented global order (scope → run → partition; exception rows by fingerprint; record keys by natural key); (2) keep transactions short and never call the network inside one; (3) batch writes in sorted order. Deadlocks that still occur are retried once and counted in a metric that alerts on increase.

## 8.16 Data retention and lifecycle

| Data | Online retention | After | Rationale |
|---|---|---|---|
| Canonical records, imports, payouts | Tenant `financial_retention_years` (default 7) | Partition detached and archived to object storage (Parquet), then dropped | Financial record-keeping; never hard-deleted by application code |
| Raw uploads (object store) | 90 days default (tenant-configurable) | Object lifecycle expiry | Contains raw data incl. possible PII; snapshots retain the normalised content |
| Live run results | 13 months | Partition drop; regenerable by replay | Derivable data (determinism) |
| What-if results | 90 days (object lifecycle) | Expire | Exploratory |
| Run rows, directives, rule versions | Same as financial records | — | Needed for replay and audit |
| Exceptions, resolutions, transitions | Same as financial records | — | Audit evidence |
| Audit log | Tenant retention, minimum 7 years | Archive then drop | Compliance |
| Outbox (published) | 7 days | Delete (maintenance) | Events are in Redpanda; outbox is a transport |
| Inbox | 30 days (≥ longest event retention + replay window) | Delete | De-duplication window |
| Idempotency records | 24 h | Delete | API contract |
| Webhook deliveries / attempts | 90 days | Partition drop | Operational |
| AI investigations | 1 year | Delete (citations keep evidence refs only) | Cost and privacy |

**Tenant offboarding:** export → 30-day grace → per-table deletion job by `tenant_id` (the one sanctioned delete path, run as `svc_maintenance`, audited) → object-store prefix deletion → crypto-shredding of tenant data keys. Partitioned tables make this a set of index-driven deletes rather than full scans.

## 8.17 Migration strategy

- **Tool:** `golang-migrate` with plain SQL, one migrations directory per service (`db/<service>`), executed as a pre-deploy Kubernetes Job (Part 14). Shared files are applied first.
- **Expand / contract only.** Every change is backward-compatible with the previous application version for at least one release:
  1. *Expand:* add nullable column / new table / new index `CONCURRENTLY` (in a non-transactional migration).
  2. *Deploy* code that writes both old and new shapes, reads old.
  3. *Backfill* in batches (by partition, by primary-key range) with throttling.
  4. *Deploy* code that reads new.
  5. *Contract:* add `NOT NULL` via a `NOT VALID` CHECK then `VALIDATE CONSTRAINT`; drop old columns a release later.
- **Never edit an applied migration.** CI checks that migration files on `main` are append-only.
- **Constraint additions on large tables** use `NOT VALID` + `VALIDATE` to avoid long exclusive locks; index builds always `CONCURRENTLY`.
- **CI gate:** `db/validate.sh` runs on every PR touching `db/`, plus a migration-compatibility test that runs the previous release's test suite against the new schema.

## 8.18 DynamoDB design (AWS deployments) — edge idempotency and webhook de-duplication

**Role and its limit.** Effects are made idempotent **in Postgres** (inbox and `idempotency_records` in the same transaction as the effect); that is the only place exactly-once *effects* can be guaranteed, because a DynamoDB write and a Postgres transaction cannot commit atomically. DynamoDB is the **edge layer**: it answers duplicates and concurrent retries in single-digit milliseconds at the gateway and at the provider-webhook receiver, so retry storms and webhook floods do not consume Postgres connections. If DynamoDB is unavailable, requests fall through to Postgres (slower, still correct).

**Table `commerceos-edge` (single-table design, on-demand capacity, TTL on `expires_at`).**

| Access pattern | PK | SK | Attributes | Operation |
|---|---|---|---|---|
| Reserve an API idempotency key | `T#<tenant>#IDEM#<scope>#<key>` | `IDEM` | `request_hash`, `status` (`IN_PROGRESS`/`COMPLETED`), `lock_expires_at`, `response_ref`, `expires_at` | `PutItem` with `attribute_not_exists(PK) OR (status = IN_PROGRESS AND lock_expires_at < :now)` |
| Replay a completed response | same | same | `response_status`, `response_body` (≤ 350 KB, else `response_ref`) | `GetItem` (consistent read) |
| De-duplicate a provider webhook at ingress | `T#<tenant>#WH#<provider>#<event_id>` | `WH` | `received_at`, `expires_at` (+30 days) | `PutItem` with `attribute_not_exists(PK)`; on conflict return 200 immediately |

Rules the adapters follow (tested, §8.23): a takeover requires the lock to have **expired**, not merely the item to be in progress; `complete` is conditional on the owner's token, so a caller whose lock was taken over gets `LockLost` and stores nothing; and an item past `expires_at` counts as absent even before DynamoDB's TTL sweep deletes it, because that sweep can lag by hours or days.

No GSIs: every access is by full key. Hot-partition risk is negligible because keys are high-cardinality by construction. **Self-hosted deployments** use the Redis adapter of the same port (`SET key value NX PX ttl` + a Lua script for the conditional takeover), selected by configuration.

## 8.19 Redis key design

Redis Cluster; keys use hash tags `{tenant}` where multi-key atomicity per tenant is needed.

| Purpose | Key | Type / TTL | Notes |
|---|---|---|---|
| Rate limiting (gateway, via Envoy global rate-limit service) | `rl:{<tenant>}:<api_key>` | hash (`tokens`, `at`), TTL = time to refill | Token bucket per tenant and key, refilled and taken in one Lua script, so concurrent requests cannot both spend the last token; limits in Part 09 |
| Live run progress | `run:{<tenant>}:<run_id>:progress` | hash (`partitions_done`, `items`, `phase`), TTL 24 h | Workers update; platform streams to the console via SSE from pub/sub channel `run-progress:{<tenant>}` |
| Scheduler leader election | `leader:recon-scheduler` + `fence:recon-scheduler` | `SET NX PX 15000` and `INCR` in one script; renew and release compare the owner | Only optimises duplicate scheduling; correctness relies on the Postgres unique index and CAS |
| Permission cache | `authz:{<tenant>}:<principal>` | string (serialised grants), TTL 60 s | Invalidated by tenancy events; a miss falls back to the local replica tables |
| Edge idempotency (self-hosted adapter) | `idem:{<tenant>}:<scope>:<key>`, `wh:{<tenant>}:<provider>:<event>` | hash / string, TTL 24 h / 30 d | Same port and contract tests as §8.18; reserve and complete are Lua scripts |
| Carts (self-hosted adapter) | `cart:{<tenant>}:<cart_id>`, `custcarts:{<tenant>}:<customer>` | hash (`_v`, `_n`, `_c`, `_m`, `l:<variant>`) / sorted set by update time, TTL 30 or 90 d | Same port and contract tests as §8.24.6; add and merge are Lua scripts; the `{tenant}` tag keeps both carts of a merge in one slot |

Redis holds no data whose loss affects correctness; a flush degrades latency and rate limiting only. Memory policy: `volatile-lru`. Every key has a TTL (tested by scanning a tenant's keys after every operation), **except the fencing counters**. *Correction:* the first version said every key has a TTL, but a fencing counter that expired would restart at 1 and hand a new leader tokens an old one already used. Without a TTL, `volatile-lru` never evicts it; a `FLUSHALL` still resets it, which is why the PostgreSQL unique index and CAS, not the token, are the last line.

## 8.20 ClickHouse analytics model

Fed by the `analytics` projector from events plus the facts files of reconciliation runs (claim check). **Every table is rebuildable**: drop, then replay from Redpanda retention plus object-store facts files.

| Table | Engine | ORDER BY / PARTITION BY | Purpose |
|---|---|---|---|
| `reconciliation_records` | `ReplacingMergeTree(run_seq)` | `(tenant_id, merchant_id, scope_id, record_key)` | Latest verdict per scope and record (a later live run replaces an earlier one, ordered by `as_of`) — match rates and variances |
| `payout_state` | `ReplacingMergeTree(run_seq)` | `(tenant_id, merchant_id, scope_id, account_id, payout_id)` | Latest breakdown per scope and payout, all components in one row: waterfall and fee analytics by provider. CHECK: components + residual = payout |
| `provider_accounts` | `ReplacingMergeTree(version)` | `(tenant_id, account_id)` | The provider of each account, from `platform.tenancy.v1` |
| `exceptions_state` | `ReplacingMergeTree(version)` | `(tenant_id, merchant_id, exception_id)` / `toYYYYMM(opened_at)` | Exception volume, ageing, time-to-resolve |
| `run_stats` | `ReplacingMergeTree` | `(tenant_id, scope_id, completed_at, run_id)` | Throughput and duration trends (also ops dashboards) |
| `orders_state` | `ReplacingMergeTree(version)` | `(tenant_id, merchant_id, order_id)` / `toYYYYMM(placed_at)` | Latest state per order: sales, refunds, cohorts; carries the merchant's time zone and the order's business date in it (`placed_date`, M7.2) |
| `sales_daily` | `MergeTree`, filled by refreshable view `sales_daily_refresh` over `orders_state FINAL` | `(tenant_id, merchant_id, day, currency)` | Daily orders, gross, discount, refunded, net — per merchant business day (M7.3) and currency, cancelled orders excluded |
| `funnel_events` | `ReplacingMergeTree` | `(tenant_id, merchant_id, session_id, occurred_at, event_id)` | Checkout funnel (`windowFunnel`) |
| `support_ticket_state` | `ReplacingMergeTree(version)` | `(tenant_id, merchant_id, ticket_id)` / `toYYYYMM(created_at)` | First response, resolution, SLA breaches, CSAT (times and scores only, no content) |
| `stock_movement_fact` | `ReplacingMergeTree` | `(tenant_id, merchant_id, variant_id, occurred_at, movement_id)` | Stock movements and stock-outs (turnover needs on-hand snapshots, [OPEN] in WF-41) |

DDL: [`db/nosql/clickhouse`](../../db/nosql/clickhouse). *Correction:* the first version made the payout components (and `run_stats`) plain `MergeTree` tables with an insert-time `AggregatingMergeTree` view. Events are delivered at least once, so a redelivered component would have been counted again in the monthly totals, and an insert-time view can never take a row back. Every fact table now collapses on its event identity, every state table keeps the highest version, and every roll-up is a refreshable view recomputed from `FINAL`. A permanent negative-control test builds the naive insert-time roll-up and shows it reporting 5 orders and 42,000 gross for 2 orders and 15,000. *Second correction ([`0005_recon_facts.sql`](../../db/nosql/clickhouse/0005_recon_facts.sql)):* one row per payout component, keyed and partitioned by payout date, was wrong too. Every run explains an open payout again, so a component that a later run no longer has, or a payout whose date the provider moved, would have stayed and been counted. A payout is now one row that the latest run replaces whole (tested). Rows collapse only within one partition, so the partition column is one that never changes between versions (business date, payout date, placed, opened or created time).

Queries over `ReplacingMergeTree` use `FINAL` or `argMax` patterns for exactness; dashboards tolerate projection lag (SLO in Part 04). Tenant isolation in ClickHouse: the query API connects with role `analytics_api` and sets `SQL_tenant_id` on every query; row policies on every table admit only that tenant, and a query without the setting fails rather than answering for all tenants (tested); the role is read-only, and the query API adds its own tenant filter as a second layer. The analytics query API never accepts raw SQL from clients.

- **Runtime additions** ([`0004_analytics_runtime.sql`](../../db/nosql/clickhouse/0004_analytics_runtime.sql), with the service `services/analytics`):
  - `exception_events`, `support_ticket_events`: an exception's events carry no version, and a ticket's breach and score arrive in events of their own, so "the highest version wins" cannot be decided from one event. All events are kept, and the state row is computed from all of them.
  - `merchant_zones`, `role_bindings`: replicas from `platform.tenancy.v1`. Every version of a time zone is kept, so an order gets the zone in force when it was placed, however late either event is.
  - `recon_run_state`: the counts of each completed live run. The records and payouts come from the run's facts file, which `RunCompleted` names by URI and hash. `run_stats` stays empty until the event carries partitions and duration **[OPEN: contract]**.
  - `projector_parked`: records that could not be projected, with their bytes and a reason. `analytics_api` reads where and why, not the bytes.
  - `projector_progress`: how far each partition is, the source of "as of" on every report.
  - Role `analytics_projector`: reads, inserts and truncates the projections, and cannot change the schema.
  - Reports read `orders_state FINAL` directly, so one "as of" holds for the whole answer; `sales_daily` says the same after its refresh (tested) and serves dashboards.

## 8.21 Object-store layout (snapshots and results)

```
s3://<bucket>/tenants/<tenant_id>/
  raw/<file_sha256>                         # original uploads, SSE-KMS, 90-day lifecycle
  snapshots/<hh>/<snapshot_hash>.parquet    # canonical records of one import (hh = first byte, spreads prefixes)
  open-items/<scope_id>/<hash>.parquet      # carried-forward state per live run
  runs/<run_id>/results-<hash>.parquet      # full results (what-if: 90-day lifecycle)
  runs/<run_id>/findings-<hash>.parquet     # claim-check payload for the exceptions service
  runs/<run_id>/partitions/<n>-<hash>.parquet
```

- **Facts for analytics:** as built, a run's verdicts and payout breakdowns are NDJSON at `recon/<tenant_id>/facts/<hash>`, from the root of the store.
- **Content hash ≠ file hash.** `snapshot_hash` is SHA-256 over a **canonical row encoding** (sorted rows, fixed field order, length-prefixed values), not over Parquet bytes, because Parquet output varies with writer library versions and compression settings. Determinism must not depend on a library upgrade.
- Rows are sorted by `(record_kind, account_id, external_id, revision)` — the same order the engine needs, so reading is a merge, not a sort.
- Buckets: versioning on, object lock (governance mode) for `snapshots/` and `open-items/` in production, public access blocked, SSE-KMS with a per-environment key.
- **Orphan handling:** ingestion writes the snapshot *before* committing the import row (an idempotent, content-addressed write). A crash in between leaves an unreferenced object; a weekly sweeper deletes snapshot objects older than 7 days that no committed import references.

## 8.22 Future use cases that could justify other NoSQL stores

| Future need | Candidate | Trigger to adopt |
|---|---|---|
| Multi-region active-active idempotency for a hosted offering | DynamoDB Global Tables | A hosted multi-region service exists and cross-region duplicate requests are observed |
| Very high-volume webhook delivery logs (≫ 100M rows/month) | DynamoDB with TTL, or ScyllaDB | Delivery-log partitions dominate Postgres storage or vacuum cost |
| Per-tenant raw provider event archive with flexible schema | Object store + Iceberg tables (queried with Trino/DuckDB) | Users ask to query raw provider payloads historically |
| Semantic search over exception notes and investigation summaries | pgvector first; dedicated vector store only if pgvector latency targets fail | AI retrieval needs similarity search (Part 12) |
| Time-series operational metrics per tenant | Prometheus (already present) / Mimir | Already covered; no new store |

## 8.23 Validation evidence

`db/validate.sh` starts a throwaway `postgres:18` container, applies `bootstrap.sql`, then creates each service database **owned by `svc_owner` and applies the shared files and the service's migrations as `svc_owner`**, as production does. That matters: if migrations ran as the superuser, every `SECURITY DEFINER` function would bypass RLS in the tests and hide tenant-isolation bugs. It then runs `db/tests/*_test.sql`; fixtures run as the superuser with a tenant context set, and the role checks switch to `app_rw` or a member of it.

**[MEASURED: PostgreSQL 18.7 in Docker (OrbStack) on the author's Mac, 2026-12-20]** — fourteen schemas applied (platform 22, ingestion 18, recon 23, exceptions 13, dispatcher 17, ai 11, payments 12, catalog 17, pricing 23, inventory 12, checkout 12, orders 20, fulfilment 18, support 21 tables including shared and replica tables), **421 invariant checks passed**, each rejected by the intended constraint, trigger, privilege or RLS policy, plus one schema-wide conformance scan. *(Correction: the batch B text said 39 checks; the committed suite had 38.)*

- Tenancy (13): commerce and support roles can be granted, merchant-scoped, and an unknown role cannot; API-key lookup works before any tenant is known, returns only the requested prefix, and does not open `api_keys` to direct cross-tenant reads; settlement time zone required; last admin cannot be revoked (deferred trigger); RLS hides other tenants and blocks cross-tenant inserts; audit log is append-only for the app role.
- Customers (12): email unique per merchant, case-insensitive (INV-CU-1); argon2id password hashes only; an erased customer keeps no personal data (INV-CU-3); the latest consent entry is in effect, and consent history is append-only (INV-CU-2); one open erasure request per customer; erasure completes only with every acknowledgement **and** the data key destroyed; an erased email can register again; the consent view respects RLS; tenant isolation.
- Ingestion (23): sign by kind (M1.5); `net = gross + fee` (M1.6); FX evidence complete (M5.1); records immutable; payout sign (M1.4); every import row accounted (INV-I-3); provider tenders name account and intent; tenders sum to the order amount; a balanced card + gift-card order is accepted; built-in vs tenant CSV profile visibility under RLS; partition helper idempotent; a tender's captured part never exceeds it, nor its refunded part the captured part, and a later order revision carries both (S7) and never lowers them or changes a tender's references, a revision arriving late never exceeds a later one, no revision drops a tender, and a late revision has no tender that a later one dropped; a gift-card tender is settled in full at placement; a tender keeps one identity across the order's revisions.
- Recon (14): rule versions immutable; one active live run per scope; completed runs carry result hashes; head CAS succeeds once and rejects a stale base; INV-R-1; INV-R-4; INV-R-2 both row-level and across rows; directives idempotent per resolution; a tender's captures and refunds form one group, the tender is in no second confirmed group, and a group member is one of the record kinds.
- Exceptions (10): INV-E-1 (and reopening after closure allowed); closure consistency; four eyes; notes required; refunds always approved; decision fields immutable; approval cannot be skipped; `unsettled_refund` is an exception type (raised by a run, e2e).
- Payments (19): idempotency key unique; authorised ≤ amount; captured ≤ authorised for manual capture; full capture for `captured`; illegal transitions rejected (transition table), legal ones bump the version; amounts immutable; provider write calls carry a key; one refund per business decision; refunds in flight ≤ captured, and a failed refund frees its amount; succeeded refund needs the provider ID; unverified webhooks never processed; webhooks recorded once; call log append-only; tenant isolation.
- Catalog (15): a product and its first variant publish in one transaction; a published product keeps an active variant (INV-CAT-3, both directions); SKU unique per merchant, case-insensitive (INV-CAT-1); option combination unique per product (INV-CAT-2); option values cannot forge the key separator; a variant belongs to its product's merchant and cannot move; categories need a parent and subtree queries use `ltree`; imports account for every row; variants are never deleted (INV-CAT-4); tenant isolation.
- Pricing (31): a gift-card code needs the key reference that keyed it; no negative prices; published price-list versions, their prices and windows are frozen, and published versions of one list never overlap (INV-P-6, `EXCLUDE`); retirement allowed; TV-9.2 inclusive quote stored; quote header equals its lines (deferred); total formula; no negative line (TV-9.5, INV-P-3); subtotal = unit × quantity; line and quote agree on tax mode; codes unique per merchant, case-insensitive; a redemption cannot misstate a code's single-use flag; single-use code held once (INV-P-4); per-customer and total usage limits (INV-P-5); a released reservation frees code and count and cannot be revived; stored value cannot over-reserve or be overdrawn by an adjustment, entries are idempotent by source and positive except adjustments, redeem consumes reservation and balance, the cached balance equals the sum of entries (INV-P-7); quotes immutable; balances and usage counters move only through their ledgers; tenant isolation.
- Inventory (41): reservation functions refuse another tenant's ID and cannot release another tenant's reservation; a per-service role that is a member of `app_rw` is guarded like `app_rw`; receiving moves `on_hand` through the ledger; a multi-line reservation reserves every line; re-reserving the same owner is a no-op (INV-STK-3); no oversell, with SQLSTATE `CO001` (INV-STK-1); all-or-nothing across lines, leaving no trace on failure; checkout holds must expire; held stock cannot ship; expiry returns exactly the reserved quantities, once (INV-STK-4); the sweeper cannot release a confirmed reservation; cancelling an order releases its confirmed stock once, only for the order it was confirmed for and only while nothing has shipped (INV-O-4), a held checkout reservation, one that expired before it was ever confirmed, or a fully shipped one cannot be cancelled, and cancelling a multi-line order releases every line; a shipment applies once and cannot exceed the reservation; shipping everything fulfils it; no negative stock; adjustments need a reason; Σ ledger deltas = `on_hand` and `reserved` for every item (INV-STK-2); backorder limits extend what can be reserved and cannot drop below it; the app role cannot set quantities, write reservation movements, edit reservations or delete movements, but can receive and reserve through the ledger and functions; tenant isolation.
- Checkout (38): a new checkout starts open with no quote, no gift-card value and no order, whatever the caller sends; gift-card value declared without gift cards behind it is refused; StartCheckout is idempotent per key; the cart version a checkout priced never changes; status moves only along the transition table; step idempotency keys are derived from checkout and step; stored value ≤ quote total, and stored-value tenders sum to it (deferred); the quote, and the choice of gift cards behind it, are frozen once payment starts; no order placement until the payment is confirmed for exactly the provider amount (INV-CK-2); the pivot step runs only while placing the order and post-pivot steps only after it; only reservation steps are compensable; no compensation while `PlaceOrder` is ambiguous, and none after it succeeded (CK-3); a completed checkout carries its order, which never changes and belongs to one checkout (INV-CK-1); the pivot does not start on an expired quote, by the database's clock when the row changes, even in a transaction that began before the expiry or a statement that waited on a lock past it (INV-CK-2), but a quote that expires while `PlaceOrder` runs does not strand the order (CK-3); the placement time is stamped by the database; a completed checkout runs only post-pivot steps; a checkout cannot end while any reservation, even one with an unknown outcome, is outstanding (INV-CK-3); ended checkouts stay ended and take no new steps; the step log and tenders are never deleted; tenant isolation.
- Orders (69): a support refund above the merchant's threshold, and any refund in a currency other than the threshold's, waits for a second person; payment events carry a positive amount (a void none), so no negative capture or refund rewrites the record; a new order starts placed, pending and unfulfilled whatever the caller sends, and its statuses are derived; header = Σ lines + shipping = Σ tenders (INV-O-1, deferred); PlaceOrder is idempotent per checkout; total formula; totals, lines and refund amounts are frozen (INV-O-2); gift-card tenders are settled at placement; payment events apply once and only through `orders_apply_payment`, even for the app role, and never across tenants (INV-O-6); capture ≤ authorised, and a late, lower authorisation never lowers it; a gift-card tender takes refunds only, recorded through the same function; progress counters never decrease; fulfilled + cancelled ≤ ordered (INV-F-1); an order with anything fulfilled cannot be cancelled, and nothing ships once cancellation has started (INV-O-4); an order is not cancelled while it holds money, including on a gift card, and an order paid by card and gift card cancels once both are returned (S5); returns cannot ask back more than was fulfilled, across returns, and belong to their order (INV-O-3); return transitions, rejection reasons, resolutions before settling; refund allocations sum to the refund and stay within each tender's capture, and line items stay within the refund and within each line's cost (INV-O-3); a return refund waits until the return is inspected (S6); one refund per decision; goodwill and above-threshold refunds need a second person, and the caller cannot pre-approve (INV-O-5); approvals cannot be reassigned; timeline append-only; nothing deleted; tenant isolation.
- Fulfilment (28): a pickup is collected only after inventory has shipped its stock, and that reference never changes; carrier credentials are secret-store references only; OrderPlaced consumed once per order, location and method; parcels cannot hold more of a line than is to be fulfilled, and cancelling cannot drop a line below what is packed (INV-F-1, deferred); a parcel ships only after inventory confirmed the ship movement, with a tracking number (INV-F-2); shipment transitions, so a late tracking event is kept in the history but does not move a delivered parcel back; tracking events and carrier webhooks recorded once, unverified webhooks never processed (INV-F-3); tracking numbers unique per carrier account; fulfilled only when every line shipped, not cancellable once a parcel left; pickups need a hashed code and a deadline, and staff verification to be collected, and move only forward along their transition table; packed lines and tracking history immutable; tenant isolation.
- Support (67): a new ticket starts new and unmerged whatever the caller sends; a requester is a customer or an encrypted email with its lookup hash; merchant never changes; status moves along the transition table, solving stamps the time and reopening clears it; merges stay inside one merchant, never point at a merged ticket, are never undone and never retargeted (INV-SUP-2); every body passed the redactor (SUP-3); a reply or note is sent by the signed-in user as themselves, an AI draft only through a person, and never by a worker key (INV-SUP-3); an edit supersedes the author's own note once, sent replies cannot be edited, messages are never updated or deleted (INV-SUP-1); merged and closed tickets take no messages; link kinds known and an unlink is final; one live SLA clock per ticket and metric, no breach before due, no "met" after due, the due time moves only by pausing (SUP-4); business hours need an IANA zone and stay inside a week, overlapping hours merge; response targets ≤ resolution target; routing positions unique per scope with known condition keys; macros cannot move money (SUP-2) and are unique per scope ignoring case; a published article has an existing version (deferred); CSAT once per ticket, after solving; agents see and write only their merchants' tickets, messages and clocks, read shared configuration but cannot write it, a lead writes it, revoked or non-support roles and missing principals see nothing (INV-SUP-5); tenant isolation.
- Dispatcher (41; 71 with migration 0003, see §8.24.10): templates activate only with an existing version, one per scope, key, locale and channel, never change channel or category, and retired is final; versions are numbered without gaps, emails have subjects and SMS have none, placeholders must be declared, and no variable may name card data or a secret; a message starts pending on its template's active version with the template's channel and category, whatever the caller sends; at most one message per (event, template) (INV-N-4), several templates per event; merchant templates stay with their merchant, draft and retired templates send nothing; marketing without consent and anything to an erased customer is recorded as suppressed at enqueue; a send is claimed once, with the recipient's HMAC, and consent, erasure and the suppression list are checked again at the claim; attempts are counted only by claims; sent ⇒ provider ID and rendered hash, final once sent; a hard bounce suppresses the address; replicas only move forward; versions, suppressions, replicas and messages are protected from the app role as designed; tenant isolation.
- AI (40, measured 2026-12-25): a tool call without a result says why, and an unauthorised one has none (INV-AI-2); a citation rests on a recorded call that returned something; no answer completes with an unverified citation, a withheld answer is not stored, and a refusal says why (INV-AI-1); a suggestion starts inert, cannot be a refund, never joins finished work or support work and does not outlive a withheld answer, never changes, and is accepted only with a person and a resolution, once (INV-AI-3); one investigation under way per exception; keys used once; running work has a lease, never starts again and never costs less than recorded; finished work takes no additions; support text is not stored (S8); AI starts off; tool calls and citations are append-only for the app role; the cross-tenant listing cannot read answers or tool calls, or change anything; tenant isolation.
- Conformance (all databases): no column named like card data (PAN, card number, CVV/CVC, track data, PIN block, expiry) — INV-PAY-3.

**Concurrency** (`db/validate.sh --concurrency`, [`db/concurrency.sh`](../../db/concurrency.sh)). **[MEASURED: same container, 2026-12-20, 40 workers per race]** — each race releases 40 real `psql` sessions at the same instant (an advisory-lock barrier) against one row, and the outcome must match the invariant exactly. All 38 race checks passed:

| Race | Invariant | Result |
|---|---|---|
| 40 shoppers, 10 units, 1 each | INV-STK-1 | exactly 10 reservations; the other 30 got `CO001`; `reserved = on_hand = 10` |
| 40 two-line reservations given in opposite line orders | STK-1 lock order | all 40 succeeded; **0 deadlocks** |
| 20 order cancellations racing 20 single-unit shipments of one confirmed reservation | INV-O-4 | released with nothing shipped, or shipped and still confirmed, never both; `reserved` matches the outcome exactly; 0 deadlocks |
| 40 checkouts, one single-use code | INV-P-4 | exactly 1 holds it |
| 40 checkouts, promotion limited to 5 | INV-P-5 | exactly 5; `used_count = 5` |
| 40 reservations of 1,000 on a 5,000 gift card | INV-P-7 | exactly 5; `reserved = balance = 5,000` |
| 40 refunds of 1,000 on 6,000 captured | INV-PAY-1 | exactly 6; 6,000 in flight |
| 40 sessions each revoke a different admin | INV-T-5 | 39 succeed; 1 admin remains |
| 40 full-amount tenders on an unpaid 10,000 order | INV-O-1 | exactly 1; 10,000 tendered |
| 40 revisions of one first-party order at once, captured amounts out of order | §5.14.12 (S7) | no later revision has less captured than an earlier one; one tender identity; 0 deadlocks. Negative control without the per-order lock: 17 and 189 inversions in two runs |
| 40 orchestrator replicas each record an order for one checkout after an ambiguous `PlaceOrder` | INV-CK-1 | exactly 1; step log and checkout name the same order |
| a pivot whose quote expires while it waits on another session's row lock | INV-CK-2 | refused |
| 40 returns of 1 unit on a line with 5 shipped | INV-O-3 | exactly 5; 5 units asked back |
| 40 refunds of 1,000 on a tender with 6,000 captured | INV-O-3 | exactly 6; 6,000 claimed |
| 20 cancellations racing 20 single-unit shipments of one order | INV-O-4 | never both: either cancelling with nothing shipped, or 20 shipped and not cancelled |
| 40 packers each pack 1 unit of a fulfilment line of 10 | INV-F-1 | exactly 10; 10 packed |
| 40 tickets merged around a ring at the same moment (ticket *i* into *i+1*, the last into the first) | INV-SUP-2 | no merge cycle, and at least one ticket stays live (one run: 23 merged, 17 refused) |
| 40 consumers enqueue the same event for the same template | INV-N-4 | exactly 1 message |
| 40 send workers claim one due message | send claimed once | exactly 1 claim; 1 attempt counted |

Negative control: with the serialising locks of §8.15 removed from a scratch copy, the INV-PAY-1, INV-T-5 and INV-O-1 races failed (35,000 refunded, 0 admins left, 350,000 tendered), so these tests detect the bug class they target. Likewise, with the INV-CK-1 trigger guard removed, all 40 replicas succeeded and the checkout's order was overwritten 39 times (last writer wins). With the three order-row locks of the orders schema removed, one run gave 19 returns against 5 shipped units, 24,000 refunded against 6,000 captured, and an order both cancelling and shipped (`cancellation_pending/1`); the counts vary per run, the failure does not. Without the fulfilment-order lock, 23 units were packed for a line of 10. Without the lock on the merge target, all 40 merges succeeded and the 40 tickets formed one cycle. Without the unique key on (event, template), 40 messages were queued for one event. The claim race found a bug in the first version: the 39 losing workers' `SET status = 'sending'` on a row already sending changed nothing and so succeeded, and each would have sent the email; the attempt count still read 1, so only the claim count showed it. A claim on a message already sending is now refused. The numbers are correctness outcomes, not throughput; no latency or TPS figure is claimed here (Part 17).

**NoSQL** (`db/validate-nosql.sh`, [`db/nosql`](../../db/nosql)). Each store runs alone in a throwaway container; the key-value ports have one contract test suite, run against every adapter, so the DynamoDB and Redis versions cannot drift apart. Races release 40 threads at a barrier.

- **DynamoDB** **[MEASURED: `amazon/dynamodb-local` (image digest printed by the script), 2026-12-20]** — 22 contract tests and 8 race tests passed. Edge (§8.18): reserve, in-progress, conflict on a different body, replay, takeover only after lock expiry with the old owner refused, completed keys never taken over, expired items treated as absent, per-tenant keys, webhook passed once. Carts (§8.24.6): versions, quantity bounds, the 50-line cap, stale versions refused, current cart by customer, merge (adds, caps at 999, refuses past 50 lines without changing anything, a full 50-line merge fits one transaction). Races: 40 reservations of one key → 1 owner; 40 takeovers of an expired lock → 1; 40 deliveries of one webhook → 1 passed; 40 adds of 1 to one line → 40, versions 1–40 each returned once; 40 new lines on a cart with 45 → exactly 5; a merge racing 39 edits of the anonymous cart → every edit either merged or refused, none lost. Negative controls, run on every pass: without the lock-expiry check, more than one caller owned a key; without the version guard, concurrent adds lost updates. DynamoDB Local runs with `-disableTelemetry` (it is on by default).
- **Redis** **[MEASURED: `redis:8` (8.12.2 at the time of the run), 2026-12-20]** — the same 22 contract tests and 8 race tests as DynamoDB passed against the Lua adapters, plus 6 Redis-only tests: a burst is cut at the bucket size and refills at the set rate, buckets are per API key and never exceed capacity; only the owner renews or releases a lease; an expired lease passes to a new leader with a larger fencing token and the old leader cannot renew; every key has a TTL except fencing counters. Races: 40 requests against a bucket of 10 → exactly 10 allowed; 40 contenders → 1 leader. Negative controls: taking over without the lock-expiry check gave several owners of one key; reading and writing a cart in separate round trips instead of one script lost updates.
- **OpenSearch** **[MEASURED: `opensearchproject/opensearch:3` (3.10.1), single node, security plugin off, 2026-12-20]** — 11 tests and 2 race tests passed (§8.24.11): unknown fields refused at the top level and inside variants (strict mapping); documents without routing refused; a product stays hidden until its catalog event arrives; per-source versions (late and redelivered events are no-ops, sources independent); price range and stock derived per variant, and an option filter matches only in-stock variants; ranking, drafts never shown, price and category filters, brand and price facets; tenant aliases search one tenant, and routing that contradicts an alias is refused; a GET by ID through another tenant's alias returns the document when both tenants share a shard (the documented limit); reindex moves every alias in one call and keeps per-source versions; semantic article search stays inside tenant, embedding model and published status; a vector of the wrong size is refused. Race: 40 catalog events for one product in shuffled order → the document settles on version 40. Negative control: with the version guard off, an older event won.
- **ClickHouse** **[MEASURED: `clickhouse/clickhouse-server:25.8` (25.8.33.6), 2026-12-20]** — 13 tests and 1 race test passed (§8.20): every table and view created; an order settles on its latest version whatever the delivery order; daily sales count each order once, per currency, without cancelled orders; a sales day is the merchant's business day, on both sides of a daylight-saving change, and a business date more than a day from the placing instant is refused; the checkout funnel and stock movements ignore redelivered events; support metrics use each ticket's latest state; payout components roll up once per payout after the whole feed is replayed; a later reconciliation run replaces a record's verdict even when it arrives first; the analytics role reads one tenant, fails without a tenant setting and cannot write; a rebuild of the sales projection from a shuffled replay gives identical answers. Race: 40 connections write 40 versions of one order → one row, version 40. Negative control: the insert-time roll-up double-counted (above).
- The full run (`./db/validate-nosql.sh --concurrency`, all four stores in sequence) passed 93 tests and left no containers behind. *Correction:* `sales_daily` first grouped orders by their UTC date, so a Dhaka order placed at 02:00 local time counted on the previous day, against M7.3; the projector now stamps the business date in the merchant's time zone in force when the order was placed, copied from the order's first version (found by the B3 workflow review).
- **[TO VERIFY on AWS]** DynamoDB Local does not reproduce: TTL deletion (never runs locally; the adapters do not depend on it), throttling and on-demand scaling, transaction conflict rates under real contention, GSI propagation delay (the test polls for up to 3 s), and KMS encryption (dropped from the local table definitions).

Not yet covered (tracked for Part 15): recon races (parallel run claimers, competing CAS commits) and exception-sync races, migration compatibility tests, and query-plan assertions for Q1–Q7 at realistic data volumes.

## 8.24 Commerce service databases

Each commerce service follows §8.2 (DB-1 to DB-8) and the shared tables in §8.3. Sections are added one service at a time during batch B2.

### 8.24.1 `payments` database

Source: [`db/payments/0001_init.sql`](../../db/payments/0001_init.sql), [`db/payments/0002_runtime.sql`](../../db/payments/0002_runtime.sql). Tests: [`db/tests/payments_test.sql`](../../db/tests/payments_test.sql).

| Table | Purpose | Notable constraints / invariants | Indexes |
|---|---|---|---|
| `payment_status_transitions` | The allowed status graph, as data | read by the transition trigger; the docs and the trigger share one source | PK |
| `payment_intents` | One attempt to collect money for a checkout or order | INV-PAY-1 as CHECKs (`authorised ≤ amount`, `captured ≤ authorised` for manual capture, `refunded ≤ captured`); `captured` ⇒ full amount; non-initial states ⇒ provider ID; identity and amount columns immutable; `order_id` set once; every update bumps `version` | unique provider ID per account; by checkout; by order; open intents |
| `payment_attempts` | Log of every provider API call | write calls must carry an idempotency key (INV-PAY-2); **append-only** (app role has no `UPDATE`) | by intent and time |
| `refunds` | Refund requests and outcomes (moved from `ingestion.provider_actions`) | one live refund per *(requester, source)* business decision (0002 adds attempts); idempotency key unique; succeeded ⇒ provider refund ID; **Σ non-failed refunds ≤ captured** (deferred trigger, locks the intent `FOR NO KEY UPDATE`) | due partial index; by intent |
| `provider_webhook_inbox` | Provider webhooks, verified and de-duplicated | PK `(tenant, account, provider event ID)`; `processed` ⇒ signature verified (PAY-1); raw payload kept in the object store, only its SHA-256 here | pending partial index |

Design notes:

- **Why a transition table, not an enum check.** Status values alone cannot stop `captured → authorised`. A trigger checks each change against `payment_status_transitions`, so an illegal transition fails even when written by a buggy worker or a manual fix (DB-5). Automatic capture is modelled as `created`/`requires_action` → `captured` directly, because providers report it that way.
- **Why refunds are checked at commit.** Orders and exceptions can request refunds concurrently against the same intent. The deferred trigger takes a `FOR NO KEY UPDATE` lock on the intent row, then sums every refund that has not definitively failed, so two concurrent requests that together exceed the captured amount cannot both commit. (The first version took `FOR SHARE`, which does not block other sharers; the concurrency harness booked 35,000 of refunds against 6,000 captured before the fix. See §8.15.) A `failed` refund releases its amount; `outcome_unknown` does **not** (the money may have moved, saga S3).
- **Runtime additions** ([`0002_runtime.sql`](../../db/payments/0002_runtime.sql)):
  - `captures`: one row per shipment and attempt, so one capture per parcel is a constraint (S7). At most one capture of an intent is at the provider at a time, so a retrieve can tell whether an unknown one happened. A trigger locks the intent and keeps open captures within the authorisation; `db/concurrency.sh` races 40 captures of 1,000 against 6,000 authorised and accepts exactly 6.
  - `refunds.attempt`: one live refund per business decision. A definite failure allows the next attempt; an unknown outcome does not (S3).
  - A capture or refund that succeeded or failed is finished, and a requested cancellation of an intent cannot be withdrawn (S9).
  - `next_check_at` / `next_attempt_at` schedule the workers, which find due rows across tenants through column grants that exclude amounts.
- **No card data, by construction.** No column can hold PAN or sensitive authentication data, and `validate.sh` scans every database's column names to keep it that way (INV-PAY-3). Card entry happens in the provider's hosted fields.

### 8.24.2 `platform` database — customers (migration 0002)

Source: [`db/platform/0002_customers.sql`](../../db/platform/0002_customers.sql). Tests: the customers block in [`db/tests/platform_test.sql`](../../db/tests/platform_test.sql).

| Table | Purpose | Notable constraints / invariants |
|---|---|---|
| `customer_data_keys` | One data key per customer, stored only wrapped by a KMS key | key present ⇔ not destroyed; destroying it is the crypto-shredding step of erasure |
| `customers` | Shoppers (registered or guest), separate from staff `users` | `citext` email, unique among non-erased customers per merchant (INV-CU-1); name and phone stored as ciphertext; argon2id password hashes only; guests have no password; **erased ⇒ every personal column NULL** (INV-CU-3) |
| `customer_credentials` | WebAuthn passkeys | public keys only; credential ID unique |
| `customer_addresses` | Saved addresses | only `country` in clear (tax and shipping zones need it); the rest is one ciphertext with its key version; one default per customer |
| `customer_groups`, `customer_group_members` | Groups for group prices and promotion eligibility | unique group name per merchant |
| `consent_entries` + view `current_consent` | Marketing consent history and the consent in effect | **append-only** (no `UPDATE` for the app role, INV-CU-2); the view picks the latest entry per channel and is `security_invoker`, so RLS still applies through it |
| `erasure_requests`, `erasure_acks` | Saga S8 state | one open request per customer; **completion is a deferred check**: every required service has acknowledged, the data key is destroyed and the customer row is erased |

**Accounts** ([`0006_accounts.sql`](../../db/platform/0006_accounts.sql)):

| Table | Purpose | Notable constraints / invariants |
|---|---|---|
| `customer_sessions` | Who is signed in on which device | only the token's SHA-256; ended by sign-out, a new password or its time |
| `customer_links` | One-time links that prove an address and give a password | found by ID; a used link is deleted, so it cannot be used twice |
| `customer_attempts` | Recent sign-in attempts and links asked for, per address | addresses only as an HMAC; the limits count these rows, so they hold across instances |

`customers.email_key` is the address in lower case, unique among non-erased customers of a merchant. It replaces the `citext` index, which sign-in could not use: citext's equality is not leakproof, so under forced row-level security PostgreSQL does not look it up in an index.

Design notes:

- **Why the comparison ignores case, and the index is partial.** Shoppers type emails in any case, and an erased customer must free the address for a new sign-up. `UNIQUE (tenant, merchant, email_key) WHERE status <> 'erased'` gives both without application checks.
- **Why encrypt in the application, not with database encryption.** Transparent encryption protects disks, not queries, backups exported by an operator or copies in other services. Field-level encryption under a per-customer key is what makes crypto-shredding possible across services, logs and object storage (CU-1).
- **What erasure cannot remove.** Event payloads and snapshots never contained personal data (CU-1). Records kept by law (invoices in `orders`) are pseudonymised and listed in the acknowledgement's `legal_hold_note`.

### 8.24.3 `catalog` database

Source: [`db/catalog/0001_init.sql`](../../db/catalog/0001_init.sql). Tests: [`db/tests/catalog_test.sql`](../../db/tests/catalog_test.sql).

| Table | Purpose | Notable constraints / invariants | Indexes |
|---|---|---|---|
| `products` | Merchandised item with handle, status and free-form attributes | handle unique per merchant (`citext`); scheduled ⇒ `publish_at`; **published ⇒ at least one active variant** (INV-CAT-3, deferred) | published partial; due-to-publish partial |
| `product_options` | Up to three option names (Colour, Size, …) | position 1–3; name unique per product | PK |
| `variants` | The SKU: what is priced, stocked and ordered | SKU unique per merchant (INV-CAT-1); generated `option_key` unique per product (INV-CAT-2); merchant matches the product's (composite FK); `product_id`, `merchant_id` immutable; **no `DELETE` privilege** (INV-CAT-4) | — |
| `media` | Images and video per product or variant | allowed content types; position unique per product | — |
| `categories`, `product_categories` | Category tree as an `ltree` materialised path | path unique per merchant; ≤ 8 levels; **parent must exist** (deferred, so a subtree can be moved in one transaction) | GiST on `path` |
| `collections`, `collection_products` | Manual or rule-based collections | rule collections carry a rule, manual ones do not | — |
| `import_jobs`, `import_job_errors` | CSV catalogue imports | completed ⇒ every row created, updated, unchanged or failed; errors keep a hash of the raw row | — |

Design notes:

- **What the catalogue does not hold.** No prices and no stock of its own. Pricing and inventory own those (Part 05 §5.14.3–4) and key them by variant ID; the storefront joins them in the read model. The indexer keeps copies to build that read model (last bullet), which the catalogue's API never serves.
- **Why `ltree`, not an adjacency list.** "Everything under Clothing" is the most common category query. `path <@ 'clothing'` is a single GiST index scan, whereas a parent-ID table needs a recursive CTE per request. Moving a subtree is one `UPDATE … SET path = new || subpath(path, nlevel(old))`. The trade-off is that a path label is restricted to `[A-Za-z0-9_-]`, so the display name lives in `name`.
- **Why a generated option key.** A unique constraint cannot index an array's contents directly in a way that matches "same combination". The generated column joins values with U+001F (rejected inside values), so `UNIQUE (product, option_key)` is exact. `array_to_string` is only STABLE in PostgreSQL, so the column uses a small IMMUTABLE wrapper, which is safe for `text[]`.
- **Search is a projection.** OpenSearch documents are built by `catalog-indexer` from `catalog.products.v1` plus prices and stock events, and can be rebuilt from this database (CAT-1); the index mapping is covered with the NoSQL designs.
- **Runtime additions** ([`0002_runtime.sql`](../../db/catalog/0002_runtime.sql), with the service): rules the API would otherwise check only in code: a product's categories belong to its merchant, a media item's variant belongs to its product, a variant has exactly one value per product option and the options are fixed once a variant exists, and a category with children cannot be deleted (checked at commit, like the parent check). The scheduled-publishing worker runs as `svc_maintenance` and may read only `tenant_id`, `id`, `merchant_id`, `status` and `publish_at` across tenants (joined to the tenancy replica, so a suspended merchant's products wait); it publishes each due product inside its tenant as `app_rw`, so INV-CAT-3 is checked again at that moment. A product's and a category's merchant never change. Storefront lookups use `handle_key`, a lower-cased text copy of the handle, because `citext` equality is not leakproof and so cannot be an index condition under forced RLS.
- **Prices and stock for the index** ([`0003_search_facts.sql`](../../db/catalog/0003_search_facts.sql)): the indexer keeps what it needs of `pricing.v1` and `inventory.stock.v1`: `replica_price_list_versions` and `replica_prices` (published versions of the lists that are for everybody; a superseded one keeps its row, so its event delivered again does not revive it, and loses its prices once the index has moved on), `replica_stock_levels` (one row per stock item, highest version wins) and `product_fact_versions`. A product's prices and stock are recomputed as a whole: taking its next fact version locks the row before they are read, so the higher version always carries the newer facts, and the index refuses the lower one. No event says that a price window opened or closed: `svc_maintenance` finds those across tenants by the window columns only, and a version is marked `in_force`, or deleted when it is over, only after its products are in the index. Without foreign keys to `variants`: the topics are independent, and a fact may arrive before the variant. These rows feed search only; quotes and reservations never read them.

### 8.24.4 `pricing` database

Source: [`db/pricing/0001_init.sql`](../../db/pricing/0001_init.sql). Tests: [`db/tests/pricing_test.sql`](../../db/tests/pricing_test.sql). Money rules: [M9](money-and-rounding.md).

| Table | Purpose | Notable constraints / invariants |
|---|---|---|
| `price_lists`, `price_list_versions`, `prices` | Prices per currency (and optionally customer group), in versions with validity windows | non-draft versions and their prices are frozen (INV-P-6, triggers); **published versions of one list never overlap** (`EXCLUDE USING gist … WITH &&`); prices ≥ 0; compare-at above price |
| `tax_regions`, `tax_rule_versions`, `tax_rates` | Tax rounding policy per region (M9.6) and versioned rates per tax class | rates are `numeric(9,6)` in [0, 1) (M9.1); same freezing and no-overlap rules; every version records its source (rates are merchant-supplied **[TO VERIFY]** per jurisdiction) |
| `shipping_zones`, `shipping_rates` | Zones by country (GIN on the country array) and rates | rate rows are never edited, only retired; quotes cite rate IDs |
| `promotions`, `promotion_versions` | Promotion identity, stacking class, limits; versioned rules | value columns match the kind; published versions frozen and non-overlapping; `used_count ≤ total_usage_limit` (INV-P-5) |
| `promotion_codes` | Codes per promotion | unique per merchant, any case (`citext`) |
| `promotion_redemptions` | Reservation → redemption → release per checkout | **single-use code held by at most one live redemption** (partial unique index, INV-P-4); the single-use flag is pinned to the code's by a composite FK; per-customer limit checked under the promotion row lock; released never revives |
| `quotes`, `quote_lines` | The frozen output of the pricing engine (M9.2–M9.4) | inputs, explanation, engine version and `quote_hash` stored; total and line formulas as CHECKs; nothing negative (INV-P-3); **header equals the sum of lines** (deferred); app role has no `UPDATE` (INV-P-1) |
| `stored_value_accounts`, `stored_value_entries` | Gift cards and store credit as a liability ledger (M9.8) | `balance ≥ 0`, `reserved ≤ balance` (INV-P-7); entries idempotent by *(source kind, source ID, kind)*; positive amounts except signed adjustments with a reason; gift card code stored only as HMAC-SHA256 under a KMS-held key (`code_hmac` + `code_key_ref`, so keys can rotate) plus the last four characters; an unkeyed hash of a short code is cheap to brute-force |

Design notes:

- **The database checks the engine, it does not replace it.** Prices, discounts and tax are computed by the pricing engine from the stored inputs (M9.2). The schema makes an inconsistent quote impossible to store (formulas, sums, signs) and makes every input a quote referenced impossible to change afterwards. That is what lets a quote be re-priced later and produce the same hash (claim D7).
- **Why `EXCLUDE` instead of application checks for validity windows.** Two overlapping published versions would make "the price at time *t*" ambiguous and the quote non-deterministic. An exclusion constraint over `tstzrange` makes that state unrepresentable, including under concurrent publishes.
- **How limits hold under concurrency.** A reservation first increments `promotions.used_count` in the same statement's trigger. That takes the promotion's row lock, so concurrent reservations of one promotion queue there: the CHECK on `used_count` enforces the total limit, and the per-customer count runs while holding the lock. The single-use rule needs no lock at all; it is a unique index. Stored value works the same way: each entry updates its account row under the row lock, and the account's CHECKs reject overdrafts. These paths are raced by the `--concurrency` harness (§8.23). Because the triggers run as `svc_owner` under RLS, a missing or wrong tenant context would make the counter `UPDATE` match nothing; the promotion trigger therefore fails when its row is not visible instead of silently skipping the limit (found when the validator switched to the production role model).
- **Ledger, not a balance column alone.** `stored_value_accounts` caches balance and reservations for constant-time reads and for the CHECKs. The entries are the source of truth, and the test suite verifies that the cache equals the sum of entries. The app role cannot write the cached columns; only the entry trigger, running as the owner, can.
- **Runtime additions** ([`0002_runtime.sql`](../../db/pricing/0002_runtime.sql)): a catalog replica (`catalog_products`, `catalog_variants`, fed from `catalog.products.v1`, highest product version wins), so a quote takes each line's tax class and weight from catalog rather than from the caller and refuses archived variants and unpublished products; the facts a quote depends on beyond its versions are immutable too (a price list's currency, tax mode and customer group; a tax region's country and subdivision; a code's text and single-use flag), while names, priorities and a region's rounding stay editable because each quote records the values it used; at most one shipping-taxed rate per tax rule version; one store-credit account per customer and currency, so concurrent credits share a balance; `code_key`, a lower-cased text copy of a code for storefront lookups (`citext` equality is not leakproof, so it cannot use an index under forced RLS); replay-safe usage and balance triggers: 0001's `promotion_usage_track` and `stored_value_apply` act BEFORE INSERT, which precedes the unique check, so an `INSERT … ON CONFLICT DO NOTHING` meeting an existing row would skip the row yet keep the count or balance change, and both now lock the parent row (`FOR NO KEY UPDATE`) and refuse a duplicate before any effect; a checkout holds a promotion at most once *at a time* (a partial unique index over live redemptions replaces 0001's once-ever key, so a promotion the cart earns again can be reserved again); store credit for an order or a refund issued once per source in the whole tenant, not per account; and equality indexes for the per-quote lookups, since the exclusion constraints' GiST indexes cannot serve range predicates under forced RLS (range operators are not leakproof). [`0003_current_prices.sql`](../../db/pricing/0003_current_prices.sql) adds the index that lists a merchant's variants by SKU with what each costs now.

### 8.24.5 `inventory` database

Source: [`db/inventory/0001_init.sql`](../../db/inventory/0001_init.sql), [`0002_runtime.sql`](../../db/inventory/0002_runtime.sql). Tests: [`db/tests/inventory_test.sql`](../../db/tests/inventory_test.sql).

| Table / function | Purpose | Notable constraints / invariants |
|---|---|---|
| `stock_locations` | Warehouses and stores | code unique per merchant |
| `stock_items` | *(variant, location)*: `on_hand`, `reserved`, `backorder_limit` | **`reserved ≤ on_hand + backorder_limit`** and both ≥ 0 (INV-STK-1); the app role cannot write quantities (INV-STK-2) |
| `reservations`, `reservation_lines` | Holds per owner (`checkout:<id>` or `order:<id>`) | one per owner (INV-STK-3); checkout holds expire; confirmed ⇒ order ID; shipped ≤ reserved per line; **read-only for the app role** |
| `stock_movements` | Append-only ledger, monthly partitions | deltas derived from kind and quantity by the trigger, never supplied by the caller; adjustments need a reason; reservation kinds reference their reservation and come only from the functions |
| `inventory_reserve` | Reserve all lines or none | lines merged and applied in ascending `stock_item_id` (lock order, STK-1); idempotent per owner; `CO001` on shortage |
| `inventory_release` | `held → released / expired` | returns exactly the reserved quantities (INV-STK-4); idempotent; leaves confirmed reservations alone |
| `inventory_confirm` | `held → confirmed` at order placement | idempotent for the same order |
| `inventory_cancel` | `confirmed → released` when the order is cancelled (S5) | returns exactly the reserved quantities; only for the order it was confirmed for, and only while nothing has shipped (INV-O-4); idempotent; takes the reservation row lock that `inventory_ship` takes |
| `inventory_ship` | Consume confirmed stock | `on_hand` and `reserved` fall together; idempotent per shipment reference; completes the reservation when every line ships |

Design notes:

- **One mechanism for every quantity change.** Every change to `on_hand` or `reserved` is a movement row. Its BEFORE INSERT trigger derives the deltas, applies them with one `UPDATE` that takes the stock item's row lock, and records the resulting quantities on the movement. The CHECK on `stock_items` is therefore the only place no-oversell is decided, for reservations, shipments and manual adjustments alike, and Σ movement deltas always equals the cached quantities (tested).
- **Conditional update, as a constraint.** STK-1 describes "reserve only if available" as one conditional update. Here the condition is the CHECK constraint, so a shortage fails the statement instead of silently affecting zero rows; the trigger turns it into SQLSTATE `CO001`, which checkout maps to `OUT_OF_STOCK`. A failed multi-line reservation rolls back entirely.
- **Why the reservation functions run as the owner.** If the app role could write a `release` movement or set a reservation's status, a bug could free stock that a live order still holds. The functions are `SECURITY DEFINER` with a pinned `search_path`; RLS is forced on every table and the owner is `svc_owner`, not a superuser, so the caller's tenant context still applies inside them (tested: a call with another tenant's ID fails with an RLS violation, and releasing another tenant's reservation changes nothing). A guard trigger refuses reservation-kind movements written directly by any member of `app_rw` (`pg_has_role(current_user, 'app_rw', 'MEMBER')`, so per-service login roles are covered, also tested); its `WHEN` clause sees the statement's own role, which is how it can tell a direct insert from one made inside a function.
- **Cancelling a confirmed reservation.** *Correction:* the first version had no way back from `confirmed`: `inventory_release` acts on held stock only, so a cancelled order (S5) would have kept its stock reserved for good. `inventory_cancel` releases it, under the same reservation row lock as `inventory_ship`, so a cancellation and a shipment of the same reservation serialise. Negative control: with that lock removed, the race ended with the reservation both released and shipped (two runs out of two). The race gives the item a second, unrelated hold, because otherwise `reserved >= 0` refuses the bad release and hides the missing lock. Found while writing the store-operations workflows (B3).
- **Pickups move stock too.** *Correction:* a pickup could be `collected` without any inventory movement, so collected goods never left `on_hand`, their confirmed hold stayed reserved, and a cancellation could still release it after the handover. A pickup now needs an inventory ship reference to be collected, as a shipment does (tested). Found by the B3 workflow review.
- **Runtime additions (0002, with the service).** `settings_version` on stock items, moved only by settings changes, so an optimistic settings edit does not conflict with every reservation (every movement moves `version`). A replica of catalog products and variants (`catalog_products`, `catalog_variants`), fed from `catalog.products.v1` and versioned per product, so stock items are created only for known active variants and the storefront shows only published products. Triggers keep stock inside its merchant: a stock item cannot sit at another merchant's location, a reservation line cannot hold another merchant's stock (both `foreign_key_violation`), and a location's merchant and code never change. The sweeper, as `svc_maintenance`, may read four columns of `reservations` (tenant, id, status, expiry) across tenants and nothing else. `ensure_stock_movement_partitions()` (owner, advisory lock, three months ahead) lets the app create the ledger's next partitions without owning the table. Indexes back the merchant and location pages, the ledger page by id, and the per-reference shipment and restock replays (tested in `inventory_test.sql`, runtime section).
- **Hot SKUs (STK-2).** A single row caps throughput for one SKU. The allotment-bucket and Redis-gate alternatives are designed and benchmarked in Part 10; neither changes this schema's role as the authority.

### 8.24.6 `checkout` database and the cart store

Source: [`db/checkout/0001_init.sql`](../../db/checkout/0001_init.sql). Tests: [`db/tests/checkout_test.sql`](../../db/tests/checkout_test.sql).

| Table | Purpose | Notable constraints / invariants |
|---|---|---|
| `checkouts` | One checkout session and its saga outcome | inserted as `open` with no order whatever the caller sends; idempotency key unique; status moves only along `checkout_status_transitions`; quote fields all-or-none and **frozen once payment starts**; `provider_amount = quote total − stored value` (generated); placing or completing needs a payment confirmed for exactly that amount (INV-CK-2); completed ⇔ order ID; entering `placing_order` needs an unexpired quote by the database's clock when the row changes (`clock_timestamp()`, INV-CK-2); `placed_at` stamped with the database clock on completion, never by the caller; order ID unique and never changes (INV-CK-1); cart reference and version immutable |
| `checkout_stored_value` | Gift-card and store-credit amounts chosen | sum equals `stored_value_minor` (deferred, checked on the checkout's insert and on every change of either side, checkout row locked first, §8.15); written only while the checkout is `open`, so no card is swapped once payment starts; never deleted |
| `checkout_steps` | Saga S4 step log, written **before** each call (CK-2) | one row per step; idempotency key **derived**: `checkout:<id>:<step>`; state moves along `checkout_step_transitions`, retries count attempts; only reservation steps compensate; no compensation once `place_order` succeeded, and post-pivot steps only after it (CK-3); closed once the checkout ends, and only post-pivot steps once it completes, so nothing is reserved behind INV-CK-3; never deleted |
| `checkout_end_released` (deferred trigger) | INV-CK-3 | a checkout ends `abandoned`, `failed` or `expired` only when every reservation step is `failed` or `compensated`, including steps whose outcome was unknown |

Design notes:

- **The database holds the saga's shape, the orchestrator holds its timing.** Retries, deadlines and backoff live in the orchestrator (Part 10). What must never happen, whichever replica runs the step, is enforced here: placing an order without confirmed payment, compensating after the pivot, compensating while `PlaceOrder` is ambiguous (CK-3: an `unknown` place-order step blocks the move to `compensating` until it is resolved to `failed` by `GetOrderByCheckout`), and ending with stock or money still held.
- **Step keys are derived, not chosen.** Each downstream call (inventory, pricing, payments, orders) is made with the step row's key, so a resumed orchestrator re-sends the same key and the callee's own idempotency (INV-STK-3, INV-PAY-2, INV-CK-1) makes the retry harmless. A CHECK forbids any other key.
- **Unknown outcomes are reservations too.** A `reserve_promotions` call that timed out may have succeeded at the callee. It must be compensated (release by the same key, which is idempotent) before the checkout can end; treating `unknown` as `failed` would leak a held code. The order matters within one transaction too: compensate the steps first, then end the checkout, because an ended checkout's steps are frozen.
- **CHECKs and NULL.** A CHECK rejects only FALSE. The first version of INV-CK-2 accepted a checkout with no payment seen, because `payment_status_seen IN (…)` was NULL; the test caught it and the condition is now wrapped in `coalesce(…, false)`. Every new multi-condition CHECK gets a test with the optional columns NULL.
- **Quote expiry is checked at the pivot.** *Correction:* the first version checked INV-CK-2 at completion (`placed_at ≤ quote_expires_at`). That let a checkout start `PlaceOrder` on an expired quote, and it could strand an order that `orders` had already created when the quote expired mid-call, since after the pivot nothing may be compensated (CK-3). The check now runs when the checkout enters `placing_order`. A quote that expired during payment (a slow 3-D Secure) sends the checkout to compensation: void the authorisation, or refund the payment through S9 if it was already captured, release everything, and the shopper starts a new checkout. The check uses `clock_timestamp()`: `now()` is when the transaction began and `statement_timestamp()` when the statement began, and either may be before the expiry if the statement waited for a row lock (both tested, the lock wait by a two-session race). Found by the B3 workflow review.
- **Sweeper.** `checkouts_to_sweep` (partial on non-final statuses, by `expires_at`) drives the expiry job, which compensates and ends checkouts, so INV-CK-3 is verified for every expired checkout by the same deferred trigger.
- **Runtime additions** ([`0002_runtime.sql`](../../db/checkout/0002_runtime.sql)), with the service (`services/checkout`): `checkout_lines`, the cart's lines as the quote priced them, writable only while the checkout is open and unquoted; `checkout_details`, the request hash for StartCheckout replays, the codes, destination and shipping rate (all immutable), and the contact and gift-card codes sealed with AES-256-GCM under a key outside the database (`key_ref`, AAD = version, tenant, checkout, purpose), which a trigger clears when the checkout ends (the service clears the gift-card codes as soon as pricing holds them); a driver lease on `checkouts` (`lease_owner`, `lease_until`), renewed by every write of the driver, so one orchestrator drives a checkout at a time and a crashed one's work is resumed when the lease lapses; partial indexes for the sweeper's waiting checkouts and unfinished post-pivot steps; and column-level `SELECT` for `svc_maintenance` on exactly the columns that locate work, so the cross-tenant sweeper lists checkouts without reading amounts or personal data and drives each one as `app_rw` under RLS. `fulfilment_method` ([`0003_fulfilment_method.sql`](../../db/checkout/0003_fulfilment_method.sql)) is the shopper's choice, delivery or collection: immutable, consistent with the destination, and NULL when the storefront neither said nor gave a destination (a destination alone means delivery). `order_number` ([`0004_order_number.sql`](../../db/checkout/0004_order_number.sql)) is written with `order_id`, once, for a guest who sees the order through the checkout only. An index of the checkouts that became an order, or are about to, by cart ([`0005_bought_carts.sql`](../../db/checkout/0005_bought_carts.sql)) answers whether a cart was bought: such a cart is nobody's current one.
- **A checkout is born empty.** The first version reset only the status and order on insert, so a checkout could be created with a quote and 3,000 of gift-card value and no gift card behind it: the balance check ran on tender writes and on updates of the declared value, never on the insert, and the provider would have been asked for 3,000 less than the total (found in review, reproduced as the application role). Now the insert clears the quote, the declared value and the payment fields, and the balance check also fires on insert; the quote and the value arrive by update while the checkout is open, where the check sees them.

**Cart store (DynamoDB on AWS, Redis adapter self-hosted).** Carts are high-churn, key-value, and not authoritative for anything financial (prices come from the quote, stock from inventory), so they stay out of Postgres. *[MEASURED against DynamoDB Local, §8.23; behaviour that DynamoDB Local does not reproduce is listed there as TO VERIFY on AWS.]*

Table `commerceos-carts`, on-demand capacity, TTL on `expires_at` (30 days anonymous, 90 days signed-in, refreshed on write):

| Access pattern | Key | Operation |
|---|---|---|
| Read a cart with its lines | PK `T#<tenant>#CART#<cart_id>`; SK `META` and `LINE#<variant_id>` | `Query` on PK, consistent read |
| Add or change a line | the line item plus `META` | consistent read, then `TransactWriteItems`: put, update or delete the line conditional on the quantity read (`qty` 1–999), and `version = read + 1` on `META` conditional on the version read; a cancelled transaction re-reads and decides again. At most 50 lines (`line_count` on `META`) |
| Start checkout from a known version | `META` | consistent read; the checkout stores `cart_ref` + `cart_version`; a later edit raises the version, so a checkout priced on an old cart is detectable |
| Find a shopper's current cart | GSI1 PK `T#<tenant>#CUST#<customer_id>`, SK `CART#<updated_at>` (sparse: only signed-in `META`) | `Query`, newest first, limit 1 |
| Merge an anonymous cart at sign-in | both carts | `TransactWriteItems`: the customer cart's changed lines + both `META` items, each conditional on what was read; the anonymous `META` gets `merged_into` and its lines are left to expire, so a merge writes at most 50 + 2 items. Quantities add, capped at 999; a merge past 50 lines is refused and changes nothing |
| Abandoned-cart reminders | DynamoDB Streams → dispatcher, after consent check | no scans |

*Correction:* the first version capped carts at 100 lines "so a merge fits one transaction", but a merge that deleted the anonymous lines touched up to 100 + 100 + 2 items, over DynamoDB's 100-item limit. Leaving the merged cart's lines to expire and capping carts at 50 lines makes the bound hold (tested with a full 50-line merge).

Lines are separate items, so a cart never approaches the 400 KB item limit, and two devices editing different lines do not overwrite each other. The anonymous token is stored hashed. The Redis adapter keeps the same port: one hash per cart, a `version` field bumped in a Lua script (compare-and-set), and `EXPIRE` for the TTL.

### 8.24.7 `orders` database

Source: [`db/orders/0001_init.sql`](../../db/orders/0001_init.sql). Tests: [`db/tests/orders_test.sql`](../../db/tests/orders_test.sql). (Not to be confused with `ingestion.orders`, the read-only import of orders from external order sources.)

| Table / function | Purpose | Notable constraints / invariants |
|---|---|---|
| `orders` | Order header and its three status dimensions | one per checkout (PlaceOrder idempotency); number unique per merchant; total formula; priced columns frozen (INV-O-2); address encrypted under the customer's key (CU-1); order status along `order_status_transitions`; **payment and fulfilment status derived, never written by the app** (INV-O-6) |
| `order_lines` | Lines frozen from the quote, plus progress counters | formulas as for quote lines; fulfilled + cancelled ≤ ordered (INV-F-1); returned ≤ fulfilled (INV-O-3); counters never decrease; shipping locks the order (INV-O-4) |
| `order_tenders` | How the order was paid (M9.9) | kind ⇒ which reference; authorised ≤ amount, captured ≤ authorised, refunded ≤ captured; stored value settled at placement and afterwards takes refunds only; **insert and read only for the app role** |
| `orders_apply_payment` | The only writer of tender money facts | `SECURITY DEFINER`; payments events for provider tenders, pricing's stored-value refunds for gift-card tenders, de-duplicated per source through `inbox_messages`; amounts positive, a void carries none; authorisation only grows; locks the tender; refuses tenders outside the tenant context |
| `order_events` | Order timeline | append-only |
| `order_adjustments` | Post-placement changes (INV-O-2) | new quote + explicit money difference; four eyes; frozen |
| `return_requests`, `return_lines` | Returns (saga S6) | transitions table; rejection needs a reason, settling a resolution; a return line belongs to its return's order (composite FK); Σ quantity asked back across non-rejected returns ≤ fulfilled (INV-O-3, deferred, order locked) |
| `order_refunds`, `order_refund_allocations`, `order_refund_lines` | What to refund, from which tenders, and for which lines | one per idempotency key; a refund from a reconciliation exception is keyed `exception:<resolution_id>`; each tender's part has its own outcome (`pending → requested → succeeded / failed`, and `failed → requested` on a retry after a definite decline, with a new attempt key, since the same key would replay the decline; an unknown outcome leaves the part `requested` while `payments` retries with the same key, S3), is requested only while its refund is `processing`, and a part that succeeded counts against the tender's capture even when its refund failed elsewhere; a part never moves to another refund; a refund is `failed` only once no part is in flight, and `succeeded` only once every part has; a failed refund whose freed capacity another refund has since taken cannot be retried and stays `failed` as the record of the attempt; a return refund only once its return is `inspected` or `settling` (S6); `requires_approval` set by policy on insert (goodwill, or above the merchant's threshold in its reporting currency (any other currency always needs approval)) and frozen; four eyes; no `processing` before approval (INV-O-5); allocations sum to the refund, and per tender, parts not failed, of refunds not rejected, ≤ captured; optional line items ≤ the refund, and per line, Σ over refunds not rejected or failed ≤ the line's total (INV-O-3, deferred, order locked) |

Design notes:

- **Derived status instead of a stored decision.** Payment and fulfilment status are recomputed by an AFTER trigger on tenders and lines and written by a `SECURITY DEFINER` function. A guard trigger refuses the same columns from any member of `app_rw`, so a consumer bug cannot mark an order paid; the only way to change payment status is to apply a payment event. A new order's status columns are reset on insert, so the caller cannot start an order as `captured` either (tested).
- **The order row is the lock for every cross-row money and quantity rule** (§8.15): totals, return quantities, refund claims and cancellation-versus-shipment all take it first. The negative control above shows what each lock prevents.
- **Policy at insert, not trust in the caller.** `requires_approval`, the initial refund status and the approver are set by trigger; a caller that sends `requires_approval = false, status = 'approved'` on a goodwill refund gets a pending refund (tested).
- **Gift cards on the refund path.** A gift-card tender is settled at placement, but money can still go back to it. The first version let only payments' events reach tenders, so an order paid partly by gift card could never be cancelled (S5 saw the gift card still holding money) and its refunds could not be recorded; a review probe confirmed it. `orders_apply_payment` now accepts a refund for a stored-value tender, from pricing's stored-value ledger, de-duplicated under its own inbox consumer, and refuses every other event kind for it.
- **Per-line refunds are itemised, not counted.** A per-line `refunded_minor` counter had nothing tying it to refunds. Line amounts now live in `order_refund_lines`, checked at commit against the refund and the line's total; the refunded amount of a line is the sum of its items on succeeded refunds.
- **PL/pgSQL parsing trap.** A `CASE … ELSE … END` inside an `IF` condition is read as the `IF`'s own `ELSE` and fails to parse; such expressions are parenthesised.
- **Not partitioned yet.** Lines, tenders, returns and refunds reference orders by `(tenant_id, id)`; time-partitioning orders would put `placed_at` into every key. Archival of closed orders older than the retention window (§8.16) is the planned first step; partitioning is revisited with measured volumes (Part 10).

*Correction:* the first version tracked a refund's outcome only as a whole. A refund split across a card and a gift card that failed on the gift card became `failed` as a whole, so the cap stopped counting the card part that had already gone back to the shopper, and a second decision could refund the card again. Each tender's part now has its own outcome, and a retry re-requests only the parts that failed (tested). Found by the B3 workflow review.
- **Runtime additions** ([`0002_runtime.sql`](../../db/orders/0002_runtime.sql), with the service `services/orders`):
  - `closed_checkouts`: a checkout that asks "is there an order?" and is told no can never place one afterwards. Triggers on both tables take one advisory lock per checkout, so an order and a recorded no exclude each other whichever commits first (raced in `db/concurrency.sh`).
  - `payment_snapshots` and `orders_sync_payment`: payments' events carry running totals that only grow, so orders keeps the highest seen per payment and raises the tender to it. Events may then arrive late, twice, out of order or before the order exists (the tender takes the snapshot over when it is inserted, under the same advisory lock). This is now the only path from payments to a provider tender; `orders_apply_payment` remains for stored value.
  - `order_details`: the reservation, the hash of PlaceOrder for replays, and the contact (email, name, phone, address) sealed with AES-256-GCM under a key outside the database, AAD = version, tenant, order. A trigger lets it be cleared once and never rewritten. `orders.shipping_address_ciphertext` is unused **[OPEN: a key per customer (CU-1) needs platform's customer keys]**.
  - `orders.fulfilment_method` ([`0003_fulfilment_method.sql`](../../db/orders/0003_fulfilment_method.sql)): ship or pickup as the shopper chose, immutable, NULL when checkout did not say. Every order event carries it.
  - `order_cancellations`: S5's log (`requested → refused | settling → done`), written before inventory is called.
  - `order_shipments`, `order_shipment_lines`, `order_captures`: each parcel once, and at most one live capture per parcel (S7).
  - Refund parts get an `id` (what payments and pricing know the part by) and an `attempt` numbered by trigger: a request is a new attempt, and only a definite decline allows another (S3). `order_refunds.destination` says whether the money goes back to the tenders or becomes store credit, which still counts against what was captured.
  - Replaced rules: the approval threshold covers the order's running total of refunds nobody approved, not each refund alone (INV-O-5); staff may end an approved return whose goods never came; a return holds the units asked back until it arrives, then only those that did.
  - `order_tasks`: calls to pricing and inventory, inserted with the decision they carry out and leased by the worker. `svc_maintenance` reads only the columns that locate due tasks and shipped orders.
  - `catalog_variants`: SKU and title per variant from `catalog.products.v1`, highest product version wins.

### 8.24.8 `fulfilment` database

Source: [`db/fulfilment/0001_init.sql`](../../db/fulfilment/0001_init.sql). Tests: [`db/tests/fulfilment_test.sql`](../../db/tests/fulfilment_test.sql).

| Table | Purpose | Notable constraints / invariants |
|---|---|---|
| `carrier_accounts` | A merchant's carrier connection | adapter key; `sandbox` / `live`; credentials and webhook secret are **references** (`vault://`, `kms://`, `sm://`), never values |
| `fulfilment_orders`, `fulfilment_order_lines` | What one location must ship or hand over for an order | one per (order, location, method), so `OrderPlaced` is consumed idempotently; transitions table; fulfilled only when every line shipped; not cancellable once a parcel left; assigned quantities frozen |
| `shipments`, `shipment_lines` | Parcels | transitions table; **shipped ⇒ inventory confirmed the ship movement** (INV-F-2) and a tracking number; tracking number unique per carrier account; Σ packed per line over non-voided parcels ≤ assigned − cancelled (INV-F-1, deferred, fulfilment order locked); packed lines immutable |
| `tracking_events` | Carrier tracking history | one per carrier event ID; append-only; kept even when it does not advance the status |
| `pickups` | Click and collect | moves along `pickup_transitions` (preparing → ready → collected / expired, cancellable until collected; final states stay final); ready ⇒ hashed collection code and a deadline after the ready time; collected ⇒ verified by code or ID check and by a named member of staff, and only after inventory has shipped the stock (an inventory ship reference that then never changes, INV-F-2) |
| `carrier_webhook_inbox` | Carrier webhooks (INV-F-3) | one per carrier event ID; processed ⇒ signature verified; payload in the object store, only its hash here; retention by `svc_maintenance` |

Design notes:

- **Out-of-order tracking is normal.** Carriers redeliver and reorder events. Every event is recorded (de-duplicated by its ID), and the shipment status only moves along `shipment_transitions`; a late `in_transit` after `delivered` is history, not a state change (tested).
- **Two quantity checks, two services.** `fulfilment` stops parcels exceeding what a location was assigned; `orders` stops fulfilled quantities exceeding what was ordered (INV-F-1 on `order_lines`). Each service enforces the rule on the data it owns; neither reads the other's database.
- **No secrets in rows.** A CHECK rejects anything that is not a secret-store URI in the credential columns, so a pasted API key fails at insert (tested), and the collection code is stored hashed.
- **Runtime additions** ([`0002_runtime.sql`](../../db/fulfilment/0002_runtime.sql), with the service `services/fulfilment`):
  - `orders_seen`: each order at the highest version seen, its reservation and lines, and whether it has been planned. A version never goes back and an order is planned once, so replayed, late and reordered events are harmless. `asked_method` is the shopper's choice as the order says it ([`0003_asked_method.sql`](../../db/fulfilment/0003_asked_method.sql)). `method` (ship or pickup) is decided once, before planning, and names the member of staff who decided it, if one did. It holds no personal data.
  - Steps on `shipments` and `pickups` (`label_status`, `void_requested_at`, `handover_requested_at`, `orders_recorded_at`, `next_attempt_at`): which outside call is still owed, so a worker resumes after a crash. A label is `refused` only on a carrier's definite no; an unknown outcome stays `pending`. Error columns take codes only, so a text that quotes an address cannot be stored.
  - `fulfilment_work_allowed`: a new parcel, a new pickup and the start of a handover lock the fulfilment order and need it open and not being stopped, so a cancellation and a handover never both win (raced in `db/concurrency.sh`). `stop_requested_at` holds a cancellation that must wait for inventory's answer to a handover in flight, and is never withdrawn.
  - Once inventory has shipped the units, the handover cannot be withdrawn, the label cannot be voided, and a pickup cannot expire.
  - Replaced rule: `fulfilment_orders_transition` counted parcels only, so a click-and-collect order could never become `fulfilled`; it now needs the collected pickup.
  - `pickups.code_failures`: at most five wrong codes, then only an ID check.
  - The carrier inbox keeps what a verified webhook said (tracking number, status, time, reason code), so one that arrives before its parcel is known can wait. An unverified row can never wait or become verified. No carrier free text is kept.
  - `svc_maintenance` reads only the columns that locate due work, and the tenant of a carrier account.

### 8.24.9 `support` database

Source: [`db/support`](../../db/support). Tests: [`db/tests/support_test.sql`](../../db/tests/support_test.sql).

| Table | Purpose | Notable constraints / invariants |
|---|---|---|
| `tickets` | One conversation (Part 05 §5.14.9) | inserted as `new` and unmerged whatever the caller sends; status along `ticket_status_transitions`; requester = customer ID or encrypted email + HMAC for lookup; subject encrypted under the customer's key (CU-1); merchant and requester immutable; **merge** ⇒ target of the same merchant (composite FK), live (not merged or closed, checked with the target locked), permanent (INV-SUP-2); first response stamped once |
| `ticket_messages` | Inbound, outbound and internal notes | **append-only for the app role** (INV-SUP-1); body encrypted, hashed, and stamped with the redactor version (SUP-3, INV-SUP-4); outbound and notes ⇒ an agent and a human sender, who must be the signed-in user; an AI draft records `drafted_by = ai:<id>` and still needs that sender (INV-SUP-3); an edit is a new note superseding the author's own note, once; merged and closed tickets take none |
| `ticket_links` | References to orders, payment intents, refunds, returns, shipments, exceptions (SUP-1) | IDs only, never copies; kinds fixed; unlink is final |
| `business_hours` | Opening hours | IANA zone (trigger); week as an `int4multirange` of minutes from Monday 00:00, so hours never overlap; holidays as a `datemultirange` |
| `sla_policies`, `sla_targets` | Targets per (priority, channel) | response targets ≤ resolution target |
| `sla_clocks` | Durable SLA timers (SUP-4) | one live clock per (ticket, metric); starts `running`; transitions table; no breach before `due_at`, no `met` after it; `due_at` moves only by a pause, by the pause's length |
| `routing_rules` | Deterministic routing | unique position per (tenant, merchant scope) with `NULLS NOT DISTINCT`; condition keys from a fixed list; target matches strategy |
| `macros` | Reply templates and ticket actions | action types limited to status, priority, tags and assignment, so **no macro can move money** (SUP-2, a `jsonb_path_exists` CHECK); names unique per scope, case-insensitive |
| `articles`, `article_versions` | Help centre | versions immutable; a published article points at an existing version (deferred FK, as both are written together) |
| `csat_responses` | Satisfaction | one per ticket; only once solved; comment encrypted |

Design notes:

- **Merchant scope in the database (INV-SUP-5).** The service sets `app.principal_type` and `app.principal_id` next to `app.tenant_id`. Every support table has, on top of the tenant policy, `RESTRICTIVE` policies that admit a row only when the principal holds a live `support_agent`, `support_lead` or `admin` binding (from `replica_role_bindings`) covering its merchant; a binding with no merchant covers them all. Configuration rows with no merchant are shared: every support principal reads them, only a tenant-wide lead or admin writes them. Child configuration tables follow their parent's policy. No principal, a revoked binding or a non-support role sees nothing (tested), so a bug in the API's authorisation cannot leak another merchant's tickets.
- **Policy cost.** The scope functions sit in scalar subqueries, so the planner evaluates them once per statement (an InitPlan) and the row test is a plain `merchant_id = ANY (array)`. The subquery needs a `::uuid[]` cast: `= ANY ((SELECT …))` on its own parses as the subquery form of `ANY` and compares a `uuid` with a `uuid[]`, which is how the first version failed to migrate.
- **Workers are principals too.** The SLA timer, inbound mail, the storefront and the consumer of `orders.v1` run as the `service` principal, which names the one merchant it works for (`app.service_merchant`) and passes through the same policies. It needs no API key per tenant, and INV-SUP-3 refuses any reply it tries to send.
- **Erasure is key destruction.** Subjects, bodies, requester emails and CSAT comments are ciphertext under the customer's key (CU-1); destroying the key at erasure leaves the ticket's shape (counts, SLA history) for reporting without personal data.
- **What the database cannot see.** INV-SUP-4 (no card-number-shaped string after redaction) cannot be checked on ciphertext; the schema requires the redactor version on every message, and the redactor's own tests and a periodic scan cover the rest.
- **Runtime additions** ([`0002_runtime.sql`](../../db/support/0002_runtime.sql), with the service `services/support`):
  - `tickets` gain `team` (where a routing rule's team lands), `follow_up_of_id` (a reply after the reopen window starts a new ticket that names the old one; it never changes) and `timer_at` (when a pending ticket is solved, or a solved one closed, by itself).
  - `sla_clocks` gain `warn_at`, `warned_at` and `remaining_ms`. A paused clock keeps the business time it had left and resumes with exactly that, so a pause over a weekend is not counted as working time. A clock that ran out is `breached` whatever happens next; it cannot be met, paused or cancelled first.
  - `message_deliveries`: the sending of a reply (SUP-5). Only a message a person wrote can have one. It is leased, asked for again under the message's own ID while the outcome is unknown, and final once `sent`, `simulated`, `failed` or `skipped`.
  - `support_mailboxes`, `inbound_emails`: the address says which merchant an email is for; a keyed hash of its Message-ID makes a repeated delivery harmless.
  - `order_refs`: SUP-1's projection of `orders.v1` for linking and search. Numbers, status and dates, no amount; the highest order version wins.
  - `ticket_actions`: what a person asked `orders` to do and what it answered (SUP-2). It names the command, never an amount. A cancellation that was accepted can still end `refused` (`commerceos.orders.cancellation.refused.v1`).
  - `sla_targets` may be deleted, by whoever may change the policy: saving a policy replaces its targets.
  - Help-centre search builds its `tsvector` in the query. A GIN index would not be used: `@@` is not leakproof, so under RLS it cannot run before the policy **[OPEN: OpenSearch]**.
  - `ticket_events`: the timeline, append-only, identifiers and codes only.
  - `team_members`, `team_turns`, `support_next_in_team`: round robin takes turns under a row lock per team, so tickets that arrive together are still dealt evenly (raced in `db/concurrency.sh`); least loaded counts open tickets.
  - `body_sha256` is the hash of the ciphertext: a hash of the text would let a short message be guessed.
  - `svc_maintenance` reads only the columns that locate a mailbox, a due clock, a due timer or a queued reply.
  - Keys belong to the service, named by `key_ref` **[OPEN: a key per customer (CU-1) needs platform's customer keys]**.

### 8.24.10 `dispatcher` database — customer messages (migration 0002)

Source: [`db/dispatcher/0002_customer_messages.sql`](../../db/dispatcher/0002_customer_messages.sql). Tests: [`db/tests/dispatcher_test.sql`](../../db/tests/dispatcher_test.sql).

| Table | Purpose | Notable constraints / invariants |
|---|---|---|
| `message_templates`, `message_template_versions` | Email, SMS and push templates per (merchant scope, key, locale, channel) | `transactional` or `marketing`, fixed at creation; `draft` → `active` → `retired`; active ⇒ an existing version (deferred FK); versions immutable and numbered without gaps; email ⇔ subject; SMS ≤ 1,600 characters; every `{{ placeholder }}` is a declared variable, and no variable may name card data, passwords, secrets or tokens |
| `customer_messages` | One rendered message per (event, template) | unique `(tenant, event, template, event_occurred_at)` (INV-N-4); version, channel and category copied from the template on insert; status along `message_status_transitions`; claim needs the recipient's HMAC and is exclusive; sent ⇒ provider ID, rendered hash, recipient HMAC, then final; attempts ≤ 10, counted by claims only; **monthly by `event_occurred_at`**, as webhook deliveries |
| `suppressions` | Addresses that hard-bounced or complained | by address HMAC, never the address; added by the message trigger; only `svc_maintenance` removes one |
| `replica_consent`, `replica_erasures` | Current marketing consent and erasures, from `platform.customers.v1` | written by the projector only; updates must be newer |

Design notes:

- **No address, no rendered text.** The recipient is fetched from `platform` at send time under the customer's key (CU-1) and only its HMAC is kept; the message stores a hash of what was rendered, not the text. Erasure leaves nothing here to pseudonymise beyond the customer ID, and a breach of this database leaks no contact details.
- **Suppression is a recorded outcome.** Marketing without consent, or anything for an erased customer, is inserted as `suppressed` with a reason rather than refused, so the decision is auditable and a replayed event finds the row and sends nothing (INV-N-4). Missing consent counts as no consent.
- **Checked twice.** Consent can be withdrawn between enqueue and send, so the claim checks erasure, consent and the suppression list again. `message_block_reason` reads the consent row `FOR SHARE`: the projector's update waits for a claim in flight, and a claim after it sees the new value. It is `SECURITY DEFINER` only because `FOR SHARE` needs more than `SELECT`; `svc_owner` is subject to RLS, so the tenant context still applies.
- **A claim must fail, not do nothing.** An `UPDATE … SET status = 'sending'` on a row already sending changes nothing and succeeds, which is how 40 workers each believed they owned one send (§8.23 race, found by the harness). The transition trigger refuses it, so exactly one worker proceeds.
- **Runtime additions** ([`0003_runtime.sql`](../../db/dispatcher/0003_runtime.sql), with the service `services/dispatcher`):
  - *Webhook deliveries* move along fixed steps: `pending` or `failed` → `delivering` → `succeeded`, `failed` or `dead`; a person may send `succeeded` or `dead` again. A claim is a lease held in `next_attempt_at`. A second claim is refused until it has passed, and only claims count attempts. `attempt_limit` (12 by default) is raised by a manual redelivery and never passes 20. A delivery is for an endpoint of its own merchant; an event without a merchant reaches tenant-wide endpoints only.
  - *Webhook endpoints* keep the older secrets, sealed together, with an end date during a rotation, and `failing_since`, so an endpoint is given up on after days of failures rather than a count alone.
  - *Messages* name the order the recipient is read from, because a guest has no customer ID (`customer_id` may be empty until the send). `facts` holds what the event said and the template may show, never personal data. *Correction:* 0002's key covered one template, so a merchant who replaced a template between an event and its replay would have caused a second email. The key is now also (event, template key, channel) (INV-N-4).
  - *Account letters* ([`0004_account_links.sql`](../../db/dispatcher/0004_account_links.sql)) name the link they carry instead of an order; the address and the link are read from `platform` at the send, and neither is stored.
  - `outcome_unknown` records a send nobody can vouch for. The service never repeats it; a person may.
  - Column grants let the workers find due rows across tenants as `svc_maintenance` without reading payloads, addresses' HMACs or URLs. `ensure_dispatcher_partitions()` keeps last month's to the month after next's partitions.
  - **[MEASURED: PostgreSQL 18.7 in Docker (OrbStack) on the author's Mac, 2026-12-25]** 71 checks passed, and in `db/validate.sh --concurrency` 40 consumers queueing one event for one endpoint left exactly 1 delivery, and 40 workers claiming it made exactly 1 claim with 1 attempt counted (INV-N-1).

### 8.24.11 OpenSearch indexes (catalog-indexer)

Definitions: [`db/nosql/opensearch`](../../db/nosql/opensearch). Helpers and tests: [`search.py`](../../db/nosql/commerceos_nosql/search.py), [`test_opensearch.py`](../../db/nosql/tests/test_opensearch.py).

| Index | Content | Notable design |
|---|---|---|
| `products-vN` (aliases `products`, `products-t-<tenant>`) | One document per product, ID `<tenant>:<product>`, built from catalog, pricing and inventory events (CAT-1) | `dynamic: strict` everywhere, so a stray field (card data included) fails instead of growing the mapping; `_routing` required; variants `nested` so "size M **and** in stock" matches one variant, not two; free-form attributes as `flat_object` (one field, no mapping explosion); price and stock maps stored but not indexed, indexed fields rebuilt from them; 3 shards, routed by tenant |
| `articles-vN` | One document per published article version | `knn_vector` (1,024 dimensions, cosine, HNSW on Lucene, which filters during the search); `embedding_model` stored with every vector and required in every query |

Design notes:

- **Three sources, three versions.** A product document combines catalog, pricing and inventory events, which arrive independently and out of order, so one document version cannot order them. The stored script `product_apply` keeps a version per source and ignores an event at or below it; concurrent updates retry on OpenSearch's sequence numbers (`retry_on_conflict`), so the script always sees the latest document. A pricing or inventory event that arrives first creates a document with no status, which no storefront query matches until the catalog event arrives.
- **Tenant isolation is a search property, not a document property.** Reads go through a filtered, routed alias per tenant; OpenSearch refuses routing that contradicts the alias. But an alias filter does not apply to GET by ID, and tenants on the same shard can reach each other's IDs that way (tested). The storefront API therefore only searches; it never reads by ID.
- **Zero-downtime rebuild.** `reindex_and_swap` builds `products-vN+1` from `products-vN` (routing and per-source versions are copied with the documents) and moves every alias in one `_aliases` call, so readers see the old index or the new one, never a half-built one. A full rebuild from catalog plus the latest price and stock snapshots uses the same swap.
- **Embeddings are tied to their model.** Vectors from different models are not comparable; a filter on `embedding_model` is part of every k-NN query, and a re-embedding is a new index plus a swap, not an in-place update.
- **Not covered here:** relevance tuning, synonyms and language analysers (the `title` analyser is English-only; a Bengali analyser needs the ICU plugin, not in the default image), and security-plugin roles in production (the test container runs without the plugin).
