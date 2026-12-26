# 05 — Domain-Driven Design

> Status: **Draft v0.2** (batch B; commerce contexts added in batch B1, 2026-12-20, corrected in B3) · Depends on: [Glossary](glossary.md), [Money rules](money-and-rounding.md), [00](00-critical-evaluation.md)
> Normative keywords: **MUST**, **MUST NOT**, **SHOULD**. Invariants are numbered `INV-<context>-<n>` and are referenced by tests (Part 15) and schema constraints (Part 08).

---

## 5.1 Subdomains

| Subdomain | Type | Why |
|---|---|---|
| Reconciliation (matching, payout decomposition, replay) | **Core** | The differentiator. Correctness and explainability here are the product. |
| Exception management (lifecycle, resolution, approval) | **Core** | Turns engine output into closed work; where users spend their time. |
| Ingestion and connectors | Supporting | Necessary and hard (messy data), but not differentiating by itself. |
| Reporting and analytics | Supporting | Presents core outputs; built on a read model. |
| AI investigation | Supporting | Accelerates exception work; optional; never authoritative. |
| Identity, tenancy, access | Generic | Standard problem; uses OIDC and conventional RBAC. |
| Audit | Generic | Standard pattern (append-only, hash-chained); critical but not novel. |
| Outbound notifications (webhooks) | Generic | Standard delivery problem. |
| Payments and money movement | **Core** | Every unit of money starts here; idempotency, unknown outcomes and the PCI boundary must be right first time (ADR-003). |
| Pricing, promotions and tax | **Core** (explainability) | Deterministic, explainable quotes are a differentiator (Part 00 §9.3, H2). |
| Orders and returns | Supporting | Essential, but well understood; the money invariants are what need rigour. |
| Inventory | Supporting | The no-oversell invariant is critical; the rest is standard. |
| Cart and checkout | Supporting | Orchestration and resilience rather than novel domain logic. |
| Catalog and search | Supporting | Standard; search uses OpenSearch rather than anything built in-house. |
| Fulfilment | Supporting | Carrier integrations behind a port. |
| Support (help desk) | Supporting | Its value is the link to money evidence (H3), not ticketing itself. |
| Customers | Generic | Standard identity, consent and erasure. |

Investment rule: core subdomains get the most design rigour, property-based tests and review. Generic subdomains use standard solutions (OIDC provider, conventional RBAC) instead of invention.

## 5.2 Bounded contexts and services

Each bounded context is owned by exactly one service. A service owns its database; no service reads another service's database.

Modules are mapped to services by [ADR-002](../adr/002-module-to-service-mapping.md): 15 services and 2 applications.

| Context | Service | Language | Owns (system of record) |
|---|---|---|---|
| Identity & Tenancy, Customers | `platform` | TypeScript | tenants, merchants, users, roles, role bindings, API keys, provider-account registry, audit log; customers, addresses, consent, erasure requests (§5.14.1) |
| Catalog & Search | `catalog` (+ `catalog-indexer`) | Go | products, variants, categories, collections, media, catalog imports; OpenSearch indexes (derived) |
| Pricing, Promotions & Tax | `pricing` | TypeScript | price lists, promotions, discount codes and redemptions, tax rules, shipping rates, stored-value instruments, quotes |
| Inventory | `inventory` | Go | stock locations, stock items, reservations, stock movements |
| Checkout | `checkout` | TypeScript | carts (DynamoDB / Redis), checkouts and their saga state (Postgres) |
| Payments | `payments` | Go | payment intents, refunds, provider webhooks inbox (ADR-003) |
| Orders & Returns | `orders` | TypeScript | orders, order lines, tenders, adjustments, return requests, order refunds, invoices |
| Fulfilment | `fulfilment` | Go | fulfilment orders, shipments, pickups, carrier inbox |
| Support | `support` | TypeScript | tickets, messages, SLA policies, routing rules, macros, help-centre articles, CSAT |
| Ingestion | `ingestion` | Go | connectors (including the built-in `commerceos` connector, §5.14.12), CSV profiles, imports, canonical records (orders, provider transactions, payouts, bank statement lines), Parquet snapshots, provider-webhook inbox. *Provider actions moved to `payments` (ADR-003).* |
| Reconciliation | `recon` (control API + workers) | Go | rule sets and versions, reconciliation scopes, runs, open-items snapshots, match groups, items, decision traces, payout decompositions, manual directives |
| Exceptions | `exceptions` | TypeScript | exceptions, occurrences, assignments, comments, resolutions, approvals, resolution sagas |
| Notifications | `dispatcher` | Go | webhook endpoints, subscriptions, deliveries, attempts; message templates and customer messages (§5.14.10) |
| Investigation & assistance | `ai` | Python | investigations, tool calls, citations, suggested actions, evaluation records; embeddings and support drafts (§5.14.11) |
| Analytics | `analytics` (projector + query API) | Python | ClickHouse read models (derived, rebuildable) |
| Edge | `edge` | TypeScript (Fastify) | nothing durable: browser sessions in Redis; signs people in, asks `platform` who is calling, forwards allowlisted routes, serves the console |
| — | `console` | TypeScript (React) | nothing (pure client): admin, reconciliation and support agent workspace |
| — | `storefront` | TypeScript (Next.js) | nothing (pure client of the public storefront API) |

Audit is a context inside `platform`, run as a separate deployment (`platform-audit-writer`) so that audit ingestion scales and fails independently of the API.

### Context map — whole platform

```mermaid
flowchart LR
  subgraph Apps
    SF[storefront]
    CON[console]
  end
  subgraph Commerce
    CAT[catalog<br/>+ indexer]
    PRI[pricing]
    INV[inventory]
    CHK[checkout]
    PAY[payments]
    ORD[orders]
    FUL[fulfilment]
    SUP[support]
  end
  subgraph Reconciliation core
    ING[ingestion]
    REC[recon]
    EXC[exceptions]
  end
  subgraph Shared
    PLAT[platform<br/>identity, customers, audit]
    DIS[dispatcher]
    AI[ai]
    ANA[analytics]
  end
  PSP[Payment providers]
  CAR[Carriers]

  SF & CON --> PLAT
  CHK -- "gRPC: quote, reserve, place" --> PRI & INV & ORD
  CHK -- "command: authorise" --> PAY
  PAY -- "ACL: provider adapters (write)" --> PSP
  PSP -- "ACL: read-only sync" --> ING
  FUL -- "ACL: carrier adapters" --> CAR
  ORD -- "orders.v1" --> FUL & ING & SUP & DIS
  PAY -- "payments.v1" --> CHK & ORD & ING
  ORD -- "refund command" --> PAY
  EXC -- "refund command" --> PAY
  SUP -- "commands: return, refund" --> ORD
  SUP -. "read-only gRPC: evidence panel" .-> ORD & PAY & FUL & EXC & REC & ING
  CAT -- "catalog.products.v1" --> PRI & INV
  ING -- "ImportCommitted" --> REC
  REC -- "RunCompleted" --> EXC
  Commerce & ING & REC & EXC -- events --> ANA
  AI -. "read-only gRPC" .-> ORD & EXC & SUP & CAT
```

The detailed map of the reconciliation core is below; the commerce contexts are specified in §5.14.

### Context map — reconciliation core

```mermaid
flowchart LR
  subgraph External
    PSP[Payment providers<br/>Stripe, SSLCommerz]
    BANK[Bank exports]
    OMS[Merchant order system]
    IDP[OIDC identity provider]
    SUB[Merchant webhook endpoints]
    LLM[LLM provider]
  end

  PLAT[Identity & Tenancy<br/>platform]
  ING[Ingestion<br/>ingestion]
  REC[Reconciliation<br/>recon]
  EXC[Exceptions<br/>exceptions]
  NOT[Notifications<br/>dispatcher]
  AI[Investigation<br/>ai]
  ANA[Analytics<br/>analytics]
  AUD[Audit<br/>platform-audit-writer]

  PSP -- "ACL: connector" --> ING
  BANK -- "ACL: CSV profile" --> ING
  OMS -- "ACL: CSV profile / API" --> ING
  IDP -- "conformist (OIDC)" --> PLAT

  PLAT -- "published language: tenancy events" --> ING & REC & EXC & NOT & AI & ANA
  ING -- "published language: ImportCommitted + snapshots" --> REC
  REC -- "published language: RunCompleted + findings" --> EXC
  EXC -- "customer/supplier: directives (gRPC)" --> REC
  PAYS[payments]
  EXC -- "customer/supplier: refund commands (ADR-003)" --> PAYS
  PAYS -- "refund outcomes" --> EXC
  ING & REC & EXC -- "events" --> ANA
  ING & REC & EXC -- "events" --> NOT
  NOT -- "HTTP webhooks" --> SUB
  AI -- "read-only gRPC queries" --> ING & REC & EXC
  AI -- "proposals only" --> EXC
  AI -- "ACL: provider abstraction" --> LLM
  PLAT & ING & REC & EXC & AI -- "audit events" --> AUD
```

Relationship notes:

- **Ingestion is an anti-corruption layer** for every external data source. Nothing outside Ingestion ever sees a provider's native format.
- **Reconciliation consumes Ingestion's published language** (canonical record schema + snapshots) as a downstream conformist: if the canonical schema changes, Reconciliation adapts. The canonical schema is versioned (`record_schema_version`) for that reason.
- **Exceptions is a customer of Reconciliation**: it asks the engine to apply human decisions (manual directives); the engine decides how.
- **Exceptions is a customer of Payments** for refunds (ADR-003); ingestion no longer moves money.
- **Investigation is a read-only consumer.** It can *propose* resolutions to Exceptions; it cannot write to any other context.

## 5.3 Shared kernel (deliberately small)

Shared across all three languages via Protobuf definitions in `contracts/` and generated code:

| Element | Contents |
|---|---|
| `Money` | `{ minor: int64 (string in JSON), currency: CurrencyCode }` — rules in [money-and-rounding.md](money-and-rounding.md) |
| `CurrencyCode` | ISO 4217 alpha-3 + exponent table (versioned) |
| Identifiers | `TenantId`, `MerchantId`, `ProviderAccountId` (UUIDv7; prefixed in public APIs) |
| `RecordRef` | `{ kind: order \| order_tender \| provider_transaction \| payout \| bank_statement_line, id, revision }` (an `order_tender` is one tender of a first-party order; its `id` is the same in every revision of the order, §5.14.12) |
| `SnapshotHash` | SHA-256, hex |
| Event envelope | see §5.9 |

Anything else is owned by one context and translated at the boundary. Rationale: a large shared kernel couples release cycles across services in three languages, which is the main cost of a service architecture.

## 5.4 Identity & Tenancy context (`platform`)

| Aggregate root | Key entities / value objects | Invariants |
|---|---|---|
| `Tenant` | `TenantSettings` (tolerance ceiling, approval thresholds, retention) | INV-T-1 Tenant IDs are never reused. INV-T-2 Every rule tolerance is ≤ the tenant ceiling (enforced in `recon` from the replicated setting). |
| `Merchant` | `Timezone` (IANA), `ReportingCurrency`, `ProviderAccount` registry (provider, account kind `psp` / `wallet` / `bank`, external account ID, `settlement_tz`, currency) | INV-T-3 Every provider account belongs to exactly one merchant. INV-T-4 *(provider, external account ID)* is unique per tenant. |
| `User` | `RoleBinding` (role, optional merchant scope) | INV-T-5 A tenant always has at least one active `admin`. INV-T-6 Users cannot grant roles exceeding their own. |
| `ApiKey` | hashed secret, prefix, roles, expiry | INV-T-7 Secrets are stored only as hashes and shown once on creation. |
| `AuditLogEntry` *(Audit sub-context)* | actor, action, subject, before/after refs, `prev_hash`, `hash` | INV-A-1 Append-only. INV-A-2 Per tenant, entries form a hash chain ordered by `seq` with no gaps. INV-A-3 Entries are accepted only from producers authorised for that event type (topic ACLs + envelope `source`). |

Roles (initial): `viewer`, `reconciler` (work exceptions, propose resolutions), `approver` (approve resolutions and refunds above threshold), `rule_author` (create and activate rule-set versions), `integrator` (connectors, API keys, webhooks), `admin`; commerce roles `merchandiser` (catalog, prices, promotions, customer message templates **[OPEN: or a dedicated role]**), `inventory_manager`, `order_manager` (orders, cancellations, returns), `fulfilment_operator`; support roles `support_agent`, `support_lead` (routing, SLA policies, macros, articles). Customers are not users and can hold none of these roles (§5.14.1). Permission matrix in Part 13.

## 5.5 Ingestion context (`ingestion`)

### Aggregates

| Aggregate root | Entities / value objects | Purpose |
|---|---|---|
| `Connector` | `ConnectorConfig` (reference to encrypted credentials), `SyncCheckpoint` (cursor, watermark), `CsvProfile` reference | A configured source for one provider account (API) or file format (CSV profile). |
| `CsvProfile` | column mapping, `SignConvention`, `DecimalMark`, `ExcessPrecisionPolicy`, date formats; immutable versions | Declarative parser for file sources. |
| `Import` | `ImportSource` (`file_upload` \| `api_sync` \| `webhook_batch` \| `event_stream`), `ImportError` list, counts, `SnapshotHash`, `snapshot_uri` | One ingestion unit. |
| `CanonicalRecord` (4 typed variants) | `Order`, `ProviderTransaction`, `Payout`, `BankStatementLine`; each with `NaturalKey`, `ContentHash`, `revision` | The published language consumed by other contexts. |
| ~~`ProviderAction`~~ | — | **Moved to `payments` as `Refund`** ([ADR-003](../adr/003-payments-owns-money-movement.md)). Ingestion holds only read-only provider credentials. |
| `InboxMessage` | provider event ID, received-at, processing status | De-duplication of provider webhooks. |

### Import lifecycle

```mermaid
stateDiagram-v2
  [*] --> received: file uploaded / sync window opened
  received --> parsing
  parsing --> validated: all rows parsed (errors recorded, not dropped)
  parsing --> failed: unreadable file / profile mismatch
  validated --> committed: snapshot written + records upserted + outbox event (one DB transaction)
  validated --> rejected_duplicate: identical file hash already committed
  validated --> awaiting_confirmation: error rate above threshold
  awaiting_confirmation --> committed: user accepts
  awaiting_confirmation --> failed: user rejects
  committed --> [*]
  failed --> [*]
  rejected_duplicate --> [*]
```

### Invariants

- **INV-I-1** A committed import is immutable. Corrections arrive as new imports.
- **INV-I-2** A record's natural key *(tenant, provider_account, kind, external_id)* identifies a revision chain; re-import with identical `content_hash` is a no-op; a different `content_hash` creates `revision + 1` (money rule M8.2).
- **INV-I-3** Every parsed row is either a record or an `ImportError`: `rows_total = records_created + records_unchanged + records_revised + errors`.
- **INV-I-4** Sign constraints per record kind hold (M1.5); embedded fees satisfy `net = gross + fee` (M1.6).
- **INV-I-5** A snapshot is content-addressed: its object key derives from `snapshot_hash`, so writing it twice is idempotent.
- **INV-I-6** A payout's amount should equal the negated sum of its member provider transactions *as reported by the provider*. A mismatch is **not** rejected at ingestion (it is a provider fact); it is flagged as a data-quality finding and becomes a `payout_residual` exception in Reconciliation.
- **INV-I-7** *(moved)* Exactly-once provider actions are now INV-PAY-2 in `payments`. Ingestion's provider credentials are read-only, and a connector that is configured with a write-capable key fails its health check.

### Domain events (published)

`ImportCommitted`, `ImportFailed`, `RecordRevised` (only for records that already existed), `ConnectorSyncFailed`. (Provider-action outcomes are now `RefundSucceeded`, `RefundFailed` and `RefundOutcomeUnknown` from `payments`.)

## 5.6 Reconciliation context (`recon`) — the core

### 5.6.1 Key modelling decisions

**D1 — Reconciliation scope.** A `ReconciliationScope` is the unit of consistency: one merchant plus the set of provider accounts and bank accounts reconciled together. Scopes are independent; nothing ever locks across scopes. `scope_id` is the primary partition key for scaling.

**D2 — Carried-forward open items.** Money often settles across run boundaries: a refund lands in a payout days after its capture; a bank deposit arrives after the payout is reported. Each scope therefore maintains a chain of **open-items snapshots**: the records not yet in a confirmed match group.

```
open_items(run N) = open_items(run N-1) ∪ new_records(run N inputs) ∪ reopened(run N) − matched(run N)
```

Alternatives rejected:
- *Standalone windows* (each run sees only its window): simple and parallel, but cross-window matches are impossible, so every boundary-crossing refund becomes a false exception.
- *Re-reconcile all history every run*: correct, but cost grows without bound.

**D3 — Runs are chained with optimistic concurrency.** Each scope has a `head` (latest completed live run). A live run records `base_run_id = head` when it starts and commits with a compare-and-set on *head = base_run_id*. If another run committed first, this run becomes `superseded` and is re-queued against the new head. No distributed lock is required for correctness (one is used only to avoid wasted work — Part 10). Runs on different scopes proceed fully in parallel.

**D4 — Human decisions are inputs, not mutations.** A manual match, unmatch, accepted variance or exclusion is recorded as an append-only `ManualDirective` and applied by the next run. The directive set in effect is part of the run fingerprint, so every run remains a pure function of its inputs and replay/what-if stay valid even with human intervention.

**D5 — Determinism contract.** A run's result MUST be a pure function of
`(scope version, base open-items snapshot hash, input snapshot hashes, rule-set version hash, directive set hash, engine semantics version, as_of instant)`.
Forbidden inside matching: reading the wall clock (use `as_of`), randomness, map-iteration order, unstable sorts, floating point, and parallel merges whose order depends on timing. Partitions are merged in a total order (partition index, then record ID).

**D6 — Findings via claim check.** A run can produce hundreds of thousands of items. Results are written to the `recon` database and a findings file (Parquet) in the object store; `RunCompleted` carries the findings URI and hash, not the findings.

### 5.6.2 Aggregates

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `RuleSet` | `RuleSetVersion` (immutable ordered `MatchingRule` list, `version_hash`, status `draft` / `active` / `retired`) | One active version per scope at a time. |
| `MatchingRule` (entity in a version) | `RuleKind` (`one_to_one`, `one_to_many`, `many_to_one`, `aggregate`), `SourcePair` (e.g. `provider_transaction:capture ↔ order`), `BlockingKey` (fields that partition candidates), `Predicate` (Specification tree: equality, normalised-string equality, amount-within-tolerance, date-within-window, currency-equal, metadata-path), `Tolerance`, `Priority`, `ConfidenceClass` (`auto` / `review`) | Declarative JSON DSL validated by JSON Schema; no user-supplied code. |
| `ReconciliationScope` | member accounts, `head_run_id`, `scope_version` | Changing membership creates a new scope version. |
| `ReconciliationRun` | `RunMode` (`live` / `what_if`), `RunFingerprint`, `ResultHash`, inputs, counters, `as_of`, `base_run_id`, `engine_version` | Lifecycle below. |
| `MatchGroup` (in a run) | members (`RecordRef` + role), `cardinality`, `status` (`confirmed` / `proposed`), `variance`, trace reference | Immutable once the run completes. |
| `ReconciliationItem` (in a run) | `RecordRef`, `outcome` (`matched`, `matched_with_variance`, `proposed`, `unmatched`, `duplicate`, `excluded`), `group_id`, `age_days` | One per record considered. |
| `DecisionTrace` (in a run) | rule ID + version, predicates evaluated with values, tolerance applied, bounded candidate list (top *k*, default 5), reason code | Explanation surface for UI, audit and AI. |
| `PayoutDecomposition` (in a run) | `Component` list (`capture`, `refund`, `refund_failure`, `fee`, `dispute`, `dispute_reversal`, `reserve_hold`, `reserve_release`, `payout_return`, `fx`, `adjustment`, `variance`) plus a separate `residual`, each with `Money` (stored per component with a record count; the records themselves are the payout's members by `payout_external_id`); linked bank line(s) | Exact-sum invariant. |
| `ManualDirective` | `DirectiveKind` (`force_match`, `force_unmatch`, `accept_variance`, `exclude_record`), subjects, author, justification, `resolution_id`, `revoked_by` | Append-only; revocation is a new directive. |
| `OpenItemsSnapshot` | content hash, URI, count, producing `run_id` | Content-addressed Parquet in the object store. |

### 5.6.3 Run lifecycle

```mermaid
stateDiagram-v2
  [*] --> requested: RequestRun / scheduler (debounced ImportCommitted)
  requested --> running: worker leases run (fencing token issued)
  running --> completing: all partitions matched, results staged
  completing --> completed: CAS head == base_run_id (live) / no CAS (what_if)
  completing --> superseded: CAS failed (head moved)
  superseded --> requested: re-queued on new base (live only, max 3, then alert)
  running --> failed: unrecoverable error (poison input, invariant violation)
  running --> requested: lease expired (worker crash), attempt + 1
  requested --> cancelled: CancelRun
  running --> cancelled: CancelRun (checked between partitions)
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

Results are written while the run is `running`, keyed by `run_id`, and are invisible to readers until `completed` (readers always join on completed runs). The `completed` transition, the head CAS and the outbox event happen in **one** database transaction. Writes from a worker whose fencing token is stale are rejected.

### 5.6.4 Matching pipeline (domain view)

1. **Assemble inputs:** base open items + input snapshots + active directives. Apply `exclude_record` directives.
2. **De-duplicate:** identical natural keys across snapshots → keep latest revision; suspected duplicates of synthetic-identity records (M8.3) → `duplicate` items.
3. **Apply directives:** `force_match` groups are formed first and leave the pool; `force_unmatch` pairs become forbidden pairs.
4. **Built-in tender rule, then rules in priority order:** first-party tenders are matched by exact payment intent (§5.14.12). Then, for each rule, partition both sides by its `BlockingKey`, evaluate predicates within each partition, and resolve conflicts deterministically (best score → smallest absolute variance → earliest timestamp → lowest record ID). Matched records leave the pool.
5. **Payout decomposition:** for each payout, collect member transactions (provider-reported membership first; inferred membership only via an explicit `aggregate` rule), compute components and `residual`, link bank line(s).
6. **Classify leftovers** into findings (exception candidates), aged against expected settlement windows.
7. **Emit** items, groups, traces, decompositions, the new open-items snapshot, the findings file and the result hash.

### 5.6.5 Invariants

- **INV-R-1** A record (`RecordRef` ignoring revision) appears in **at most one** `confirmed` match group per run.
- **INV-R-2** For every payout decomposition: `Σ components (including variance and residual) = |payout amount|`, exactly, in minor units. A non-zero residual MUST produce a finding.
- **INV-R-3** Every item whose outcome is not `excluded` has a decision trace.
- **INV-R-4** Every accepted non-zero difference is recorded as `variance`; `matched` implies variance = 0.
- **INV-R-5** No rule tolerance exceeds the tenant ceiling; a run re-checks and fails fast if the ceiling was lowered after activation.
- **INV-R-6** A match group never mixes currencies unless its rule names FX evidence (M5.4).
- **INV-R-7** Determinism: equal fingerprints ⇒ equal result hashes.
- **INV-R-8** A live run's `base_run_id` equals the scope head at commit time.
- **INV-R-9** `what_if` runs never move a scope head, never emit findings to Exceptions, and are labelled as such in every API response and UI view.
- **INV-R-10** Rule-set versions, directives, completed runs and their results are immutable.

### 5.6.6 Commands and events

| Command | Issued by | Effect |
|---|---|---|
| `CreateRuleSetVersion` | `rule_author` | New draft version (validated). |
| `ActivateRuleSetVersion` | `rule_author` (+ `approver` if the tenant requires it) | Becomes active for the scope; emits `RuleSetVersionActivated`; triggers a run. |
| `RequestRun` | user, scheduler | Creates a `requested` run; idempotent per *(scope, input set)* within the debounce window. |
| `RequestWhatIf` | `rule_author`, `reconciler` | `what_if` run against a chosen historical base and a draft rule version. |
| `CancelRun` | user | Cooperative cancellation. |
| `RecordManualDirective` | `exceptions` (approved resolution) | Appends directive; triggers a run. Idempotent by `resolution_id`. |
| `RevokeManualDirective` | `exceptions` (compensation or reopen) | Appends revocation. |

Events: `RunRequested`, `RunStarted`, `RunCompleted` (counters, findings URI + hash, result hash, open-items snapshot hash), `RunFailed`, `RunSuperseded`, `RunCancelled`, `RuleSetVersionActivated`, `ManualDirectiveRecorded`, `ManualDirectiveRevoked`.

## 5.7 Exceptions context (`exceptions`)

### 5.7.1 Key modelling decisions

**E1 — Exception identity across runs.** Each finding carries a **fingerprint** = hash of *(scope_id, exception type, sorted subject `RecordRef`s without revision)*. The service upserts by fingerprint:
- no non-terminal exception with that fingerprint → open one;
- one exists → append an `Occurrence` (run ID, amounts, age);
- an open exception whose fingerprint is absent from a newer completed live run of the same scope → auto-resolve as `resolved_by_reconciliation`, citing that run.

**E2 — Resolution is a saga, not a status flip.** Most resolutions need the engine to apply a directive, and some need a provider action. An exception becomes resolved only when the effect is observed.

**E3 — Four-eyes approval.** Resolutions above the tenant's approval threshold, and every money-moving resolution, require approval by a different user holding `approver`.

### 5.7.2 Exception types (initial)

| Type | Raised when | Severity driver |
|---|---|---|
| `unmatched_order` | Order not linked to a capture after the expected payment window | Amount, age |
| `unmatched_capture` | Capture with no order | Amount |
| `unsettled_capture` | Capture not in any payout after the expected settlement window | Amount, age |
| `payout_residual` | Non-zero residual in a payout decomposition | Residual |
| `payout_without_deposit` | Payout not matched to a bank line after expected arrival | Amount, age |
| `deposit_without_payout` | Bank credit not explained by any payout | Amount |
| `amount_variance` | Variance within tolerance but above review threshold | Variance |
| `proposed_match` | A `review`-class rule proposed a match | Amount |
| `duplicate_record` | Duplicate or suspected duplicate | Amount |
| `record_revised` | A record in a confirmed group was revised by the provider (not a first-party order revision on the `commerceos` order source, which the next run re-matches, §5.14.12) | Amount delta |
| `data_quality` | Import errors; inconsistent provider-reported membership | Error count |
| `fx_unexplained` | Cross-currency difference without FX evidence | Amount |
| `unsettled_refund` | A refund `payments` confirmed that no provider data shows yet (S3, §5.14.12). It resolves itself when the refund is reported **[OPEN: a grace period for the provider's reporting delay]** | Amount, age |

Severity = `f(amount in reporting currency, age, type)` with per-merchant thresholds. Conversion to reporting currency is for *severity only*, using the latest stored provider rate; it never produces a money fact.

### 5.7.3 Aggregate `Exception`

Entities / value objects: `Fingerprint`, `Occurrence[]`, `Assignment`, `Comment[]`, `Resolution[]` (append-only), `Approval`, `SnoozeUntil`, evidence links (`RecordRef`, run ID, trace ID).

```mermaid
stateDiagram-v2
  [*] --> open
  open --> assigned: Assign
  assigned --> investigating: StartWork
  open --> investigating: StartWork
  investigating --> snoozed: Snooze(until) — expected later
  snoozed --> open: snooze expired and still present
  investigating --> pending_approval: ProposeResolution (needs approval)
  investigating --> applying: ProposeResolution (no approval needed)
  pending_approval --> applying: Approve (approver ≠ proposer)
  pending_approval --> investigating: Reject
  applying --> resolved: effect observed (run / provider data)
  applying --> investigating: saga failed (compensated)
  open --> resolved: auto-resolved by later run
  assigned --> resolved: auto-resolved by later run
  investigating --> dismissed: Dismiss (false positive, reason required)
  resolved --> reopened: Reopen / fingerprint reappears
  dismissed --> reopened: fingerprint reappears with changed amounts
  reopened --> investigating
```

### 5.7.4 Resolution kinds

| Kind | Effect | Approval | Saga |
|---|---|---|---|
| `confirm_proposed_match` | `force_match` directive | Above threshold | Directive → await run |
| `manual_match` | `force_match` with user-chosen records | Above threshold | Directive → await run |
| `unmatch` | `force_unmatch` directive | Always | Directive → await run |
| `accept_variance` | `accept_variance` directive with write-off reason code | Above threshold | Directive → await run |
| `mark_resolved_externally` | No engine effect; records an external reference (e.g. accounting entry ID) | Above threshold | None |
| `expected_later` | Snooze until a date | No | None |
| `dismiss_false_positive` | Suppress the fingerprint (with expiry) | Above threshold | None |
| `refund_customer` *(P1)* | `RequestRefund` command to `payments` (ADR-003). For a first-party order the command goes to `orders` instead, which allocates across tenders (M9.9) | **Always** | Refund → await provider transaction in a later import |

### 5.7.5 Invariants

- **INV-E-1** At most one non-terminal exception per fingerprint.
- **INV-E-2** Resolutions are append-only; the current resolution is the latest non-revoked one.
- **INV-E-3** Approver ≠ proposer, and the approver holds `approver` for the exception's merchant at approval time.
- **INV-E-4** Every resolution has a reason code and at least one evidence reference; a note is mandatory for `accept_variance`, `dismiss_false_positive` and `refund_customer`.
- **INV-E-5** An exception becomes `resolved` only through the observed effect of its saga or auto-resolution by a later live run — never by a direct status edit.
- **INV-E-6** A resolution suggested by AI records `suggested_by = ai:<investigation_id>` and still requires a human proposer of record.

### 5.7.6 Events

`ExceptionOpened`, `ExceptionOccurred`, `ExceptionAssigned`, `ResolutionProposed`, `ResolutionApproved`, `ResolutionRejected`, `ResolutionApplying`, `ExceptionResolved`, `ExceptionDismissed`, `ExceptionReopened`; commands: `RequestRefund` (to `payments.commands.v1`) for orders from external platforms; `RequestOrderRefund` (to `orders.commands.v1`) for orders placed in CommerceOS, which `orders` splits across tenders.

## 5.8 Other contexts (summary)

| Context | Aggregates | Key invariants |
|---|---|---|
| Notifications | `WebhookEndpoint` (URL, secret, event filter, status), `Delivery` (event ID, endpoint, attempts, status) | INV-N-1 Each *(endpoint, event)* is delivered at least once with a stable `webhook-id`; receivers de-duplicate. INV-N-2 Every payload is signed (HMAC-SHA256 with timestamp). INV-N-3 Endpoint URLs must resolve only to public addresses (SSRF guard, Part 13). INV-N-4 A customer message is sent at most once per *(event ID, template)*, so replaying events never re-sends emails. |
| Investigation | `Investigation` (subject, status, tool-call log, answer, citations), `SuggestedAction` | INV-AI-1 Every money figure in an answer has a citation verified against source data. INV-AI-2 Tools are read-only and authorised as the requesting user. INV-AI-3 Suggested actions are inert until a human proposes them in Exceptions, or, for support, until an agent starts the action from the ticket as its requester of record. |
| Analytics | Projections only | INV-AN-1 Every projection is rebuildable from events + snapshots; never a system of record. |

## 5.9 Event architecture (domain contract)

### Envelope (Protobuf, CloudEvents-aligned)

| Field | Meaning |
|---|---|
| `id` | UUIDv7; consumers de-duplicate on it |
| `type` | e.g. `commerceos.recon.run.completed.v1` |
| `source` | producing service (validated against topic ACL) |
| `tenant_id`, `merchant_id` | always present where applicable |
| `partition_key` | per topic, below |
| `occurred_at` | domain time of the fact |
| `correlation_id`, `causation_id` | chain: request → import → run → exception |
| `schema_version` | payload minor version |
| `data` | typed payload; **never** secrets, credentials or raw provider payloads |

### Topics

| Topic | Producer | Partition key | Ordering needed for | Consumers |
|---|---|---|---|---|
| `platform.tenancy.v1` | platform | `tenant_id` | role changes before use | all |
| `platform.audit.v1` | all | `tenant_id` | hash chain per tenant | audit-writer |
| `ingestion.imports.v1` | ingestion | `merchant_id` | import order per merchant | recon, analytics, dispatcher |
| `ingestion.records.v1` | ingestion | `merchant_id` | revisions per merchant | recon, exceptions, analytics |
| `recon.runs.v1` | recon | `scope_id` | run order per scope | exceptions, analytics, dispatcher |
| `recon.rules.v1` | recon | `scope_id` | activation order | analytics, dispatcher |
| `exceptions.v1` | exceptions | `merchant_id` | lifecycle per exception | analytics, dispatcher, ai |
| `platform.customers.v1` | platform | `customer_id` | registration, links to be mailed, consent and erasure per customer | orders, support, dispatcher, analytics, every PII holder (erasure) |
| `platform.erasure-acks.v1` | every PII holder | `customer_id` | `ErasureAcknowledged` per service | platform |
| `catalog.products.v1` | catalog | `product_id` | changes per product | catalog-indexer, pricing, inventory, analytics, ai |
| `pricing.v1` | pricing | `merchant_id` | activation order | catalog-indexer, analytics, ingestion (stored-value redemptions), orders (stored-value refunds) |
| `inventory.stock.v1` | inventory | `variant_id` | stock changes per variant | catalog-indexer, analytics, dispatcher (low stock) |
| `checkout.v1` | checkout | `checkout_id` | steps per checkout | analytics |
| `payments.v1` | payments | `payment_intent_id` | lifecycle per intent (refunds included) | checkout, orders, ingestion, exceptions, analytics, dispatcher (payment and refund messages, §5.14.10) |
| `payments.commands.v1` | orders, exceptions, checkout | `payment_intent_id` | commands per intent | payments |
| `orders.v1` | orders | `order_id` | lifecycle per order | fulfilment, inventory, ingestion, support, dispatcher, analytics, ai, exceptions (refund outcomes) |
| `orders.commands.v1` | support, console, exceptions | `order_id` | commands per order | orders |
| `fulfilment.v1` | fulfilment | `order_id` | shipments per order | orders, inventory, support, dispatcher, analytics |
| `support.tickets.v1` | support | `ticket_id` | lifecycle per ticket | analytics, ai, dispatcher |

Rules:
- Producers publish only through their service's transactional outbox (Part 10).
- Consumers are idempotent (inbox keyed on event `id`) and tolerate re-delivery and replay from the start of retention.
- **Schema evolution:** within `v1`, only backward-compatible changes (add optional fields; never remove, rename or re-type). `buf breaking` enforces this in CI. A breaking change creates a `v2` topic; the producer dual-publishes until consumers migrate.
- Events carry identifiers, never personal data (CU-1).
- Events state facts. Asynchronous cross-context commands use `*.commands.*` topics, so intent and fact are never confused.

## 5.10 Sagas

### S1 — Reconciliation pipeline (choreography)

`ImportCommitted` → `recon` scheduler debounces per scope (default 60 s, max wait 10 min) → `RunRequested` → worker runs → `RunCompleted` → `exceptions` syncs findings (open / occur / auto-resolve) → `analytics` projects → `dispatcher` notifies.

Choreography fits: each step is owned by a different context, there is no compensation, and consumers react independently.

### S2 — Engine-effect resolution (orchestration, owned by `exceptions`)

```mermaid
sequenceDiagram
  participant U as Reconciler
  participant A as Approver
  participant X as exceptions
  participant R as recon
  U->>X: ProposeResolution(manual_match)
  X->>X: state = pending_approval (outbox: ResolutionProposed)
  A->>X: Approve
  X->>X: state = applying (outbox: ResolutionApproved)
  X->>R: RecordManualDirective(resolution_id) [gRPC, idempotent]
  R-->>X: directive_id
  R->>R: run with directive
  R-->>X: RunCompleted (event)
  X->>X: directive reflected and fingerprint gone → resolved
  Note over X: timeout (default 30 min) or RunFailed → compensation:<br/>RevokeManualDirective, state = investigating, notify proposer
```

Orchestration fits: one context owns the business outcome, there is a timeout and a compensation, and the user must see the steps as one process.

### S3 — Refund with unknown outcome

*Updated 2026-12-20: the executor is `payments` (ADR-003). The rules are unchanged and apply to every provider write (authorise, capture, void, refund).*

1. After approval, `exceptions` (or `orders`, for first-party orders) publishes `RequestRefund` with `provider_idempotency_key = resolution_id` (or, from `orders`, a key from the order refund and tender: payments keeps one refund per allocation).
2. `payments` executes it through the provider adapter with that key.
3. Outcomes:
   - **success** → `RefundSucceeded` (provider object ID);
   - **definite failure** (4xx with a decline reason) → `RefundFailed`; the exception or return goes back to its previous working state;
   - **timeout / 5xx / network error = unknown.** The refund is **never retried with a new key.** Payments retries with the *same* key (safe where the provider honours keys) with backoff; where keys are unsupported it queries the provider for an object carrying the CommerceOS ID in metadata. If still unknown after the retry budget, it emits `RefundOutcomeUnknown`, and a high-severity exception goes to a human.
4. The exception resolves only when the refund **appears as a provider transaction in a later import** and a run matches it — reconciliation closes its own loop. A refund that never appears becomes `unsettled_refund`; a provider `refund_failure` after `RefundSucceeded` raises an exception **[OPEN: how `payments` and `orders` learn that a succeeded refund was reversed]**.

### S4 — Checkout (orchestration, owned by `checkout`)

```mermaid
sequenceDiagram
  participant S as Shopper (storefront)
  participant C as checkout
  participant P as pricing
  participant I as inventory
  participant Y as payments
  participant O as orders
  S->>C: StartCheckout(cart, idempotency key)
  C->>P: Quote(cart) [gRPC] → quote_id, quote_hash (frozen)
  C->>I: Reserve(lines, owner=checkout:id, ttl) [gRPC]
  C->>P: Reserve codes + stored value (owner=checkout:id) [gRPC]
  C->>Y: CreateIntent(amount = total − stored value, metadata) [gRPC, idempotent]
  Y-->>C: client secret reference (in the gRPC reply, never in an event)
  C-->>S: client secret → hosted fields / 3DS / redirect
  Y-->>C: PaymentAuthorised (event)
  C->>O: PlaceOrder(checkout:id, quote, tenders) [gRPC, idempotent] — PIVOT
  O-->>C: order_id
  C->>I: Confirm reservation → order:id
  C->>P: Redeem codes + stored value
  C-->>S: confirmation
  Note over C: Before the pivot, any failure or timeout compensates in reverse:<br/>void intent · release stored value + codes · release stock.<br/>After the pivot, only forward recovery (retries, then an exception).
```

| Step | Failure | Compensation / recovery |
|---|---|---|
| Quote | Price changed since the cart was displayed | Return the new quote to the shopper to accept; nothing to undo |
| Reserve stock | Insufficient stock | Release anything already reserved; show the affected lines |
| Payment | Declined, abandoned or expired | Release stored value, codes and stock; the checkout stays open for a retry until it expires |
| Payment | Outcome unknown | Hold the reservations until `retrieve` settles the outcome (bounded by checkout expiry), then continue or compensate |
| `PlaceOrder` | Timeout | Retry with the same key (INV-CK-1); never compensate after an ambiguous `PlaceOrder` until `GetOrderByCheckout` says no order exists |
| After the pivot | Confirm or redeem fails | Retry with backoff; then raise an exception for an operator. The order stands |

### S5 — Order cancellation (orchestration, owned by `orders`)

`CancelOrder` (allowed only while nothing is fulfilled, INV-O-4) → `orders` first releases the order's confirmed stock reservation (`inventory_cancel` over gRPC, idempotent), which is refused once any unit has shipped, even one `orders` has not heard about yet; only then does the order enter `cancellation_pending`, so a refused cancellation leaves it `placed` and untouched, and a retry after a crash finds the stock already released and carries on (the request is recorded on the order before the call, and the worker resumes unfinished cancellations: `order_cancellations` and `order_tasks`, Part 08 §8.24.7); a reservation still `held` because S4's confirmation never applied is released with `inventory_release` instead → void each authorised intent, or refund each captured tender (M9.9) → return stored value as `refund_credit` entries → `OrderCancelled` once every effect is observed. A failed void or refund leaves the order `cancellation_pending` with an exception, never `cancelled` with money still held.

### S6 — Return to refund (orchestration, owned by `orders`)

`ReturnApproved` → (`ReturnReceived`) → inspection → restock decision (`inventory` `return_restock` movement) → settlement by the chosen resolution:
- **refund:** an `OrderRefund` allocated across tenders, then `RequestRefund` per provider tender to `payments`, and `refund_credit` for stored-value tenders;
- **store credit:** `IssueStoredValue` to `pricing`;
- **exchange:** a zero-value replacement order through `PlaceOrder`, with the price difference paid or refunded explicitly **[OPEN: not built; the service refuses it]**.

`ReturnClosed` is emitted when every effect is observed. Refunds above threshold wait for approval (INV-O-5). A refund requested from support (`support` or `goodwill` source) runs the same refund settlement without a return: an `OrderRefund` allocated across tenders, `RequestRefund` per provider tender, `refund_credit` for stored-value tenders, and `OrderRefundCompleted` once every effect is observed. Reconciliation later confirms that each refund settled (§5.14.12).

### S7 — Capture on shipment (choreography)

Used when the merchant's capture policy is `on_shipment`: `ShipmentShipped` → `orders` computes the capture amount from the frozen lines in the shipment (M9.11) → `Capture(amount)` command to `payments` → `PaymentCaptured` → order `payment_status` updates. The capture key is derived from the shipment (INV-PAY-2), so each parcel is captured once: `payments.captures` holds one live row per shipment, and only a definite decline allows the next attempt. A capture that fails (`CaptureFailed`) or stays unknown (`CaptureOutcomeUnknown`), or an authorisation nearing its provider expiry without a shipment, raises an alert for the merchant (WF-32) **[authorisation validity windows TO VERIFY per provider]** **[OPEN: an `exceptions` type (`capture_failed`, `authorisation_expiring`) or a merchant notification from `dispatcher`; §5.7.2 lists reconciliation findings only]**. **Partial captures:** a parcel is worth its lines' frozen totals (order-level discounts are already allocated to lines, M9.11) pro rata to the units shipped, rounded down on the running total; shipping goes with the first parcel; gift cards cover the first parcels, and the card pays from where they run out. Amounts are cumulative, so the last parcel brings the captures to exactly the card tender. **[OPEN: whether capture happens on `PickupCollected`]**. No step needs compensation, and each owner reacts independently, so choreography fits.

### S8 — Customer data erasure (orchestration, owned by `platform`)

`ErasureRequested` (after identity verification, and once the "erasure under way" email was sent, suppressed or failed after its retries, which never blocks erasure) → each service holding personal data (orders, support, dispatcher, checkout, fulfilment for labels and pickups, ai, analytics) pseudonymises its rows and replies `ErasureAcknowledged` → `platform` deletes the customer's data key (crypto-shredding, CU-1) → `ErasureCompleted`. Records that the law requires to be kept (invoices, for example) keep only the minimum legal fields, and are listed in the erasure report **[retention obligations TO VERIFY per jurisdiction]**. Missing acknowledgements after the deadline escalate to an admin; the request is never marked complete on a timeout. **[OPEN: whether erasure waits for an open order or return to close (WF-27)]**

### S9 — Orphan payment (owned by `payments`)

A `PaymentAuthorised` (or `PaymentCaptured`) arrives for a checkout that has already compensated or expired → `payments` asks `checkout` whether an order exists (`GetOrderByCheckout`) → if none: void the authorisation, or refund the capture with reason `orphaned_payment`, and emit `PaymentOrphaned` → `analytics` counts it; `dispatcher` notifies the shopper that no charge stands. If the void or refund fails, a high-severity exception is raised. This keeps INV-CK-3 true even when a shopper finishes 3-D Secure after the checkout timed out.

## 5.11 Domain services

| Service | Context | Responsibility |
|---|---|---|
| `MatchingEngine` | recon | Executes §5.6.4; pure and deterministic, no I/O. Shared by workers and the `cos` CLI. |
| `PayoutDecomposer` | recon | Builds decompositions; enforces INV-R-2. |
| `RuleValidator` | recon | Schema + semantic validation of rule versions (tolerance ceiling, currency rules, blocking keys). |
| `RunScheduler` | recon | Debounces triggers per scope; at most one queued live run per scope. |
| `FindingSynchroniser` | exceptions | Applies E1 upsert semantics from a findings file. |
| `SeverityPolicy` | exceptions | Severity from configurable thresholds. |
| `ApprovalPolicy` | exceptions | Whether a resolution needs approval, and who may approve. |
| `CanonicalMapper` (per connector) | ingestion | Anti-corruption translation into canonical records. |
| `AuditChainWriter` | platform | Appends hash-chained entries per tenant, sequentially per partition. |
| `PricingEngine` | pricing | Pure, deterministic quote computation (M9, P-1). Shared by the storefront renderer and checkout. |
| `PromotionPreviewer` | pricing | Replays a draft promotion over historical carts (P-2). |
| `ReservationService` | inventory | Conditional reservation updates in a fixed lock order (STK-1). |
| `CheckoutOrchestrator` | checkout | Saga S4 with a persisted step log (CK-2). |
| `RefundAllocator` | orders | Splits a refund across tenders (M9.9). |
| `ProviderAdapter` (per provider) | payments | Anti-corruption translation for provider write APIs (ADR-003). |
| `SlaClock` / `TicketRouter` | support | Business-hours SLA timers; deterministic routing (SUP-4). |
| `Redactor` | support | Removes card-number patterns and secrets from inbound messages (SUP-3). |

## 5.12 Repositories and data ownership

One repository per aggregate root; repositories never return another context's aggregates.

| Data | Owner (writes) | Others obtain it via | Never via |
|---|---|---|---|
| Tenants, merchants, users, roles, provider-account registry | platform | `platform.tenancy.v1` → local read-only replicas (authorisation and scope validation without a synchronous call per request) | platform DB |
| Canonical records | ingestion | Parquet snapshots (bulk, engine); `GET /v1/records/{id}` (point lookups, UI and AI); gRPC `GetRecords` (several at once) | ingestion DB |
| Runs, groups, items, traces, decompositions | recon | REST queries, `GET /v1/runs/{id}/items/{record_id}` for a decision trace; findings files; `recon.runs.v1` | recon DB |
| Exceptions, resolutions | exceptions | REST/gRPC queries; `exceptions.v1` | exceptions DB |
| Analytics | analytics (derived) | Query API | — |
| Audit log | platform (audit-writer) | Audit API (admin, auditor) | — |
| Customers, contact details | platform | `GetCustomerContact` gRPC at the moment of use (CU-1) | events, copies in other services |
| Products, variants | catalog | `catalog.products.v1`; OpenSearch projection; gRPC | catalog DB |
| Prices, promotions, tax, quotes, stored value | pricing | gRPC `Quote`, `GetQuote`; `pricing.v1` | pricing DB |
| Stock, reservations | inventory | gRPC; `inventory.stock.v1` | inventory DB |
| Payment intents, refunds | payments | gRPC; `payments.v1` | payments DB |
| Orders, returns, order refunds | orders | gRPC; `orders.v1` | orders DB |
| Shipments | fulfilment | gRPC; `fulfilment.v1` | fulfilment DB |
| Tickets, articles | support | REST/gRPC; `support.tickets.v1` (metadata only) | support DB |

## 5.13 Trade-offs of these boundaries

| Decision | Benefit | Cost | Revisit when |
|---|---|---|---|
| Exceptions separate from Reconciliation | Human workflow (frequent UI changes, approvals) evolves and scales independently of CPU-heavy matching; the engine stays pure | Findings cross a boundary (claim check + sync); eventual consistency between run completion and exceptions appearing (target p95 < 60 s, Part 04) | Sync lag becomes a user complaint despite tuning |
| Ingestion owns records; engine reads snapshots | The engine never bulk-reads a transactional DB; inputs are immutable and content-addressed, which makes replay cheap and exact | Two representations (rows for lookup, Parquet for bulk); snapshot garbage collection | Snapshot storage cost dominates (unlikely; Parquet compresses well) |
| ~~Provider actions in Ingestion~~ | — | — | **Revisited 2026-12-20:** the commerce scope added authorise, capture and void, so all money movement moved to `payments` (ADR-003) |
| One `payments` service for every money movement (ADR-003) | Least privilege: the file-parsing service cannot move money; one place for idempotency and unknown-outcome rules | Reconciliation-only installs must run `payments` to execute refunds | A provider offers no read-only key scope |
| Checkout orchestration with gRPC steps (CK-2) | Low latency on the buy path; clear ownership of compensations | Checkout depends on pricing, inventory and orders being available; needs deadlines, retries and circuit breakers (Part 10) | Checkout p99 targets are missed because of dependency latency → pre-reserve or cache quotes |
| Returns inside `orders` (ADR-002) | Refund totals and order balances change in one transaction | `orders` is a larger service | Returns gain warehouse logistics of their own |
| Personal data out of events (CU-1) | Erasure without rewriting immutable logs | An extra gRPC call when contact details are needed | Contact lookups dominate `platform` load → a cache that erasure purges |
| Evidence panel as live queries (SUP-1) | Support never shows stale or copied money data | Opening a ticket fans out to several services | Ticket-open latency target is missed → a short-lived per-ticket cache that payment and refund events invalidate |
| Audit inside platform, separate deployment | Fewer services; one team owns identity and audit | Platform's blast radius includes audit code | Compliance requires separate operational ownership |
| Human decisions as directives (D4) | Determinism and replay survive human intervention | Resolutions are asynchronous (seconds to minutes) | Users need instant feedback → optimistic UI state, not a mutation path |
| Carried-forward open items (D2) + CAS chaining (D3) | Correct cross-window matching without a global lock | Runs within one scope are sequential; one huge merchant is bounded by single-scope throughput | A scope exceeds the single-run throughput target → split by provider account with a cross-scope bank-matching stage |
| Merging Ingestion and Reconciliation (rejected) | One fewer hop | Engine coupled to connector releases and transactional DB load; loses snapshot immutability as an architectural guarantee | — |

## 5.14 Commerce contexts

The commerce contexts are **supporting** subdomains (§5.1). They are modelled with the same discipline as the reconciliation core:

- aggregates with numbered invariants;
- events through the outbox;
- no shared databases.

Each one also has a **duty towards the core**: it must publish the facts reconciliation needs to prove where the money went.

### 5.14.1 Customers (`platform`)

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `Customer` | `CustomerIdentity` (email, optional password or passkey credential, or guest), `Address[]`, `CustomerGroup` membership, `MarketingConsent` (per channel, timestamped, with source), `ErasureState` | Customers authenticate in a **separate realm** from staff users: different session store, token audience and rate limits. A customer can never hold a staff role. |
| `CustomerGroup` | name, conditions | Used by pricing (group prices) and promotions (eligibility). |
| `ErasureRequest` | subject customer, requested-by, per-service acknowledgements, legal-hold notes | Drives saga S8. |

Key decision **CU-1 — personal data stays out of events.** Events carry `customer_id` only, never names, emails, phone numbers or addresses. A service that needs contact details at the moment of use (dispatcher sending an email; support showing a requester) fetches them over gRPC `GetCustomerContact`, which refuses erased customers. Immutable stores (event log, snapshots, audit) therefore hold no personal data that would need rewriting. Personal fields that must be stored outside `platform` (shipping address on an order, a ticket's email body) are encrypted with a **per-customer data key**. Erasure deletes the key (crypto-shredding) and pseudonymises the rows.

Invariants:
- **INV-CU-1** A customer email is unique per merchant among non-erased customers; guests are linked to an account when it is created with the same verified email.
- **INV-CU-2** Marketing consent is append-only, and only the latest entry per channel is in effect.
- **INV-CU-3** Once erasure completes, no service returns the customer's personal data. A cross-service conformance test checks this (Part 15).

Events: `CustomerRegistered`, `CustomerUpdated` (field names only, no values), `CustomerLinkRequested` (a letter with a one-time link is due; carries the link's ID, neither the link nor the address), `CustomerConsentChanged`, `ErasureRequested`, `ErasureCompleted`.

### 5.14.2 Catalog and search (`catalog`, `catalog-indexer`)

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `Product` | `Variant[]` (SKU, option values, weight, `tax_class`, `status`), `Option[]`, `Media[]`, `Attribute` values, `SeoFields`, `PublicationState` (`draft`, `published`, `archived`, `scheduled(at)`) | Prices and stock are **not** on the product. They belong to pricing and inventory, which consume `catalog.products.v1`. |
| `Category` / `Collection` | tree (categories) or rule- or manual-membership (collections) | Collections with rules are evaluated by the indexer, not at write time. |
| `ImportJob` | CSV mapping, row errors, counts | The same "record failures, never drop rows" rule as ingestion. |

Key decision **CAT-1 — search is a projection.** `catalog-indexer` consumes catalog, pricing (current price range) and inventory (in-stock flag) events and maintains OpenSearch indexes. It is never written to directly and can be fully rebuilt from catalog plus the latest price and stock snapshots. The storefront tolerates staleness (target in Part 04); the price shown in search results is **never** what the shopper is charged. Checkout always re-quotes (INV-P-1).

Invariants:
- **INV-CAT-1** A SKU is unique per merchant.
- **INV-CAT-2** Each combination of option values occurs in at most one variant of a product.
- **INV-CAT-3** A published product has at least one active variant.
- **INV-CAT-4** A variant that appears on any order is never deleted, only archived, so order lines keep a valid reference.

Events: `ProductPublished`, `ProductUpdated`, `ProductArchived`, `VariantCreated`, `VariantArchived`, `CatalogImportCompleted`.

### 5.14.3 Pricing, promotions and tax (`pricing`)

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `PriceList` | immutable `PriceListVersion` (currency, `VariantPrice[]`, conditions: customer group, channel, validity window) | One published version per *(price list)* in force at any instant (status `published` in Part 08; the events say *activated*); editing creates a new version. A published version's window cannot change, so publishing a replacement retires the version it supersedes in the same transaction. |
| `Promotion` | `StackingClass`, `priority`, `UsageLimit` (total, per customer; counted across all versions); immutable `PromotionVersion` (`Eligibility` spec tree, `Benefit` (`percent_off`, `amount_off`, `buy_x_get_y`, `free_shipping`; `tiered` is R2 and not yet in the schema), validity window); `DiscountCode[]` (single-use or shared) | Eligibility is a declarative Specification tree, like matching predicates, with no user-supplied code. |
| `PromotionUsage` | per *(promotion, customer)* counters; `CodeRedemption` (code, checkout ID, status `reserved` / `redeemed` / `released`) | Kept separate from `Promotion` so that redemptions do not contend with promotion edits. |
| `TaxRule` | a tax region (country, subdivision; its `rounding_level` `line` / `order` and rounding mode, editable), its immutable rule versions (validity window, source) and, per version, a rate for each `tax_class` (exact decimal, applies-to-shipping flag); whether prices include tax is recorded on each quote | A `TaxProvider` port allows an external tax service to replace the built-in rules per region. |
| `ShippingRate` | zone, method, flat / weight-band / free-over-threshold | Owned by pricing so that a quote is computed in one place. Carriers and shipments belong to fulfilment. |
| `StoredValueInstrument` | kind (`gift_card` / `store_credit`), currency, code hash (gift cards; the code is shown once), holder (`customer_id` for store credit), expiry, append-only `BalanceEntry[]` (M9.8) | A liability the merchant owes. Owned here because it is redeemed as part of the same quote and checkout as promotions. Orders issues store credit by command (`IssueStoredValue`). |
| `Quote` | inputs (M9.2), `QuoteLine[]` (unit price, line discounts, allocated order discounts, tax, total), shipping, totals, `Explanation` (step-by-step trace per M9.4), `quote_hash`, `expires_at` | Immutable. A changed cart produces a new quote. |

Key decisions:

- **P-1 — pricing is a pure engine plus versioned rules,** the same shape as reconciliation. `PricingEngine.quote(inputs)` has no I/O; the service loads the versions, calls the engine and stores the quote. The same engine runs in the storefront's server-side rendering (for display) and in checkout (for charging). Only checkout's quote is binding.
- **P-2 — promotion preview.** A draft promotion can be replayed against a historical set of carts or orders (taken from the analytics store) to estimate the discount cost before activation. This is the pricing equivalent of reconciliation what-if, and is labelled an estimate.

Invariants:
- **INV-P-1** The amount charged equals the total of the quote frozen at checkout (M9.3). Displayed prices are informational.
- **INV-P-2** Determinism: equal quote inputs ⇒ equal `quote_hash` and totals (claim D7). The inputs record the tax region's rounding level and mode in force, since a region's rounding can be edited later.
- **INV-P-3** No line total and no order total is negative (M9.5).
- **INV-P-4** A single-use discount code is `redeemed` at most once. Reservation and redemption go through a unique constraint on *(code, status ∈ {reserved, redeemed})*.
- **INV-P-5** A promotion's total and per-customer usage never exceed their limits. Usage is counted at reservation and released on checkout failure.
- **INV-P-6** Promotion, price-list and tax-rule versions referenced by any quote are immutable.
- **INV-P-7** A stored-value instrument's balance (Σ entries) is never negative, and every entry is idempotent by its source (checkout, order, refund) ID (M9.8).

Events: `PriceListVersionActivated`, `PromotionActivated`, `PromotionDeactivated`, `TaxRuleVersionActivated`, `DiscountCodeRedeemed`, `DiscountCodeReleased`, `StoredValueIssued`, `StoredValueRedeemed`, `StoredValueReleased`, `StoredValueRefunded` (money back onto a gift card or store credit; `orders` records it on the tender). Quotes are not published as events: they are large and only checkout needs them, which it gets by gRPC.

### 5.14.4 Inventory (`inventory`)

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `StockLocation` | address, type (`warehouse`, `store`), pickup enabled | |
| `StockItem` | *(variant, location)*; `on_hand`, `reserved`; `backorder_policy` (`deny`, `allow(limit)`), `low_stock_threshold` | The unit of contention, and therefore the aggregate boundary. |
| `Reservation` | owner (`checkout:<id>` or `order:<id>`), lines *(stock item, qty)*, status `held` / `confirmed` / `released` / `expired` / `fulfilled`, `expires_at` | Checkout reservations expire (default 15 min **[TARGET, tunable]**); order reservations do not. |
| `StockMovement` | append-only: `receive`, `adjust`, `reserve`, `release`, `expire`, `ship`, `return_restock`, `transfer_out`, `transfer_in`, with reason and actor (confirming a reservation changes its status, not a quantity, so it writes no movement) | The history that explains every `on_hand` change. |

Key decisions:

- **STK-1 — the database enforces no-oversell.** A reservation is a single conditional update per stock item: `reserved` rises by `q` only if `reserved + q ≤ on_hand + backorder_limit`. In the schema the condition is a CHECK constraint on the stock item, so a shortage fails the statement (SQLSTATE `CO001`, mapped to `OUT_OF_STOCK`) and the whole reservation rolls back (Part 08 §8.24.5). There is no read-modify-write and no distributed lock. A reservation with several lines locks its stock items in a fixed order (ascending `stock_item_id`) to rule out deadlocks.
- **STK-2 — hot items.** A single row is the throughput ceiling for one SKU during a flash sale. The mitigation is chosen and benchmarked in Part 10: either per-SKU allotment buckets (stock split across N rows, with a merge on depletion) or a Redis pre-check gate in front of the authoritative Postgres update. Neither changes the invariant. Postgres remains authoritative.

Invariants:
- **INV-STK-1** `0 ≤ on_hand`, `0 ≤ reserved` and `reserved ≤ on_hand + backorder_limit` for every stock item, at all times (database CHECK).
- **INV-STK-2** `on_hand` changes only through a `StockMovement` written in the same transaction, so Σ movements = `on_hand`.
- **INV-STK-3** A reservation is applied at most once per owner (idempotent by owner ID).
- **INV-STK-4** An expired or released reservation returns exactly its quantities.

Events: `StockReserved`, `ReservationConfirmed`, `ReservationReleased`, `ReservationExpired`, `StockAdjusted` (any non-reservation movement: receive, adjust, return restock, transfer; the movement kind is in the payload), `StockShipped` (confirmed stock consumed by a shipment, per shipment reference), `StockLow`, `StockAvailabilityChanged` (crossing zero, for the indexer).

### 5.14.5 Cart and checkout (`checkout`)

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `Cart` | lines *(variant, qty)*, customer or anonymous token, presentment currency, applied codes, shipping address and method choice | Stored in DynamoDB (Redis adapter for self-host) with TTL: high churn, key-value access, no relational queries. Not authoritative for anything financial. |
| `Checkout` | frozen `quote_id` + `quote_hash`, step log, `SagaState`, tenders chosen, `idempotency_key`, `expires_at` | Stored in Postgres: it is a saga's durable state. |

Key decisions:

- **CK-1 — checkout is an orchestrated saga** (S4). One service owns the outcome, there are compensations, and the shopper must see one process.
- **CK-2 — synchronous steps over gRPC, asynchronous completions over events.** Quote, stock reservation, gift-card reservation and order placement are fast and are called with gRPC, each with a deadline and an idempotency key derived from the checkout ID. Payment completion (3-D Secure, redirect wallets, webhooks) is inherently asynchronous and arrives as an event. The saga state is persisted **before** each step, so a crashed orchestrator resumes from its log (Part 10).
- **CK-3 — the pivot is order placement.** Before `PlaceOrder` succeeds, failures are compensated (release stock, release code, release gift card, void authorisation). After it, there is only forward recovery: the order exists and problems become order or payment issues, never a silent rollback.

Invariants:
- **INV-CK-1** At most one order per checkout (idempotency key `checkout:<id>` on `PlaceOrder`).
- **INV-CK-2** A checkout places an order only if the payment intent is `authorised` or `captured` for exactly the quote total minus non-provider tenders, and the quote has not expired.
- **INV-CK-3** A checkout that ends without an order has released every reservation it made (stock, codes, gift-card amounts) and voided any authorisation, or refunded it through S9 if it was already captured. A sweeper verifies this for expired checkouts.

Events (`checkout.v1`, [`events.proto`](../../contracts/proto/commerceos/checkout/v1/events.proto)): `CheckoutStarted`, `CheckoutStepCompleted`, `CheckoutCompleted`, `CheckoutAbandoned`, `CheckoutFailed` (with a reason code) and `CheckoutExpired` (with the last payment status seen). They drive the funnel analytics: `CheckoutStarted` → `checkout_started`; `CheckoutStepCompleted` for `create_payment_intent` (or `reserve_promotions` when stored value covers the whole total, so no intent exists) → `payment_submitted`; `CheckoutCompleted` → `order_placed`; the session is the cart reference every event carries.

### 5.14.6 Payments (`payments`)

`payments` is the only service with write-scoped provider credentials ([ADR-003](../adr/003-payments-owns-money-movement.md)).

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `PaymentIntent` | amount, currency, provider account, `capture_method` (`automatic` / `manual`), provider IDs, `client_secret` reference (never logged), `next_action` (3-D Secure, redirect), `Attempt[]`, `captured_minor`, `refunded_minor`, metadata (`cos_order_id`, `cos_checkout_id`, `cos_payment_intent_id`) | The metadata is written to the provider object, so reconciliation links captures to orders by exact ID (claim D6). |
| `Refund` | intent, amount, reason, requester (`orders`, `exceptions`), `provider_idempotency_key`, status `requested` / `succeeded` / `failed` / `outcome_unknown` | Replaces ingestion's `ProviderAction` (ADR-003). |
| `ProviderWebhookInbox` | provider event ID, signature-verified flag, processing state | Separate from ingestion's inbox: different provider endpoints and secrets. |
| `ProviderAdapter` (port) | `authorise`, `capture(amount)`, `void`, `refund(amount, key)`, `retrieve`, `verifyWebhook` | Stripe and SSLCommerz adapters. Hosted fields or hosted page only: no API accepts card data. |

```mermaid
stateDiagram-v2
  [*] --> created
  created --> requires_action: provider needs 3DS / redirect
  requires_action --> authorised: shopper completes
  created --> authorised: no action needed
  requires_action --> failed: declined / abandoned / expired
  created --> failed: declined
  created --> captured: automatic capture
  requires_action --> captured: automatic capture after action
  authorised --> failed: authorisation expired
  authorised --> captured: capture full
  authorised --> partially_captured: capture part (on shipment)
  partially_captured --> captured: remaining captured
  partially_captured --> closed: remainder voided or authorisation expired
  authorised --> voided: void (checkout compensation / cancel)
  captured --> closed: settled lifecycle ends (refunds tracked separately)
  failed --> [*]
  voided --> [*]
  closed --> [*]
```

Key decisions:

- **PAY-1 — provider is the source of truth for payment status;** webhooks are hints. Every webhook is verified, de-duplicated by event ID, and followed by a `retrieve` of the object before a state transition. This removes ordering problems between webhooks, which arrive out of order **[FACT for Stripe, TO VERIFY current docs]**.
- **PAY-2 — unknown outcomes are never retried with a new key** (the rules of saga S3 apply to authorise, capture and refund alike). A timed-out capture is retried with the same idempotency key, or resolved by `retrieve`. It is never re-issued blindly.
- **PAY-3 — orphan authorisations** (saga S9). An authorisation that succeeds after its checkout was compensated (the shopper finished 3-D Secure after the timeout) is voided automatically. If it was already captured, it is refunded automatically under a dedicated reason code. Either way it is recorded, and an exception is raised if the void or refund fails.
- **PAY-4 — disputes (Later).** CommerceOS learns of a dispute from provider data: `ingestion` imports `dispute` and `dispute_reversal` transactions with read-only keys, and reconciliation places them in payout decompositions. `payments` records dispute webhooks in its inbox but has no `Dispute` aggregate. Responding to a dispute (evidence) is a provider write and, if added, belongs to `payments` (ADR-003). **[OPEN: a `Dispute` aggregate, a disputed marker on the order, and a guard against refunding a capture under dispute]**

Invariants:
- **INV-PAY-1** `captured_minor ≤ authorised amount`; `refunded_minor ≤ captured_minor`.
- **INV-PAY-2** Every provider write call carries an idempotency key derived from the CommerceOS command ID (checkout, order, shipment, resolution or refund ID). A capture on shipment (S7) uses the shipment ID, so each parcel is captured once.
- **INV-PAY-3** No CommerceOS API, log, event or database column holds a card number or sensitive authentication data. A CI check rejects PAN-shaped fields and log lines (Part 13).
- **INV-PAY-4** A state transition happens only after the provider confirms it (PAY-1).

Events: `PaymentIntentCreated`, `PaymentActionRequired`, `PaymentAuthorised`, `PaymentFailed`, `PaymentCaptured`, `CaptureFailed` (a definite decline of one capture, with the provider's reason), `CaptureOutcomeUnknown` (retry budget spent, S3), `PaymentVoided`, `RefundSucceeded`, `RefundFailed`, `RefundOutcomeUnknown`, `PaymentOrphaned`.

### 5.14.7 Orders and returns (`orders`)

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `Order` | `OrderLine[]` (frozen from the quote), `Tender[]`, shipping address (encrypted, CU-1), `quote_id` + `quote_hash`, three status dimensions (below), `OrderEvent` timeline, `Invoice` references | Created only by checkout's `PlaceOrder` (idempotent per checkout). |
| `ReturnRequest` | lines and quantities, reasons, `ReturnMethod` (ship-back, drop-off), `Resolution` (`refund`, `exchange`, `store_credit`), inspection outcome, restock decision | Inside the orders service because it shares the order's money invariants (ADR-002). |
| `OrderRefund` | amount, allocation across tenders (M9.9), triggering source (`return`, `cancellation`, `support`, `goodwill`, `exception`: a reconciliation resolution, keyed `exception:<resolution_id>`), approval, per-tender payment refund IDs | Orders computes *what* to refund; payments executes it. |

**Status is three dimensions, not one enum.** One combined state machine would need a state for every combination (for example "partially shipped, fully paid, partially refunded").

| Dimension | Values |
|---|---|
| `order_status` | `placed`, `cancellation_pending` (S5 under way), `cancelled`, `completed` (`completed` = fulfilled and the return window has closed) |
| `payment_status` | `pending`, `authorised`, `partially_captured`, `captured`, `partially_refunded`, `refunded`, `voided` (derived from payment events) |
| `fulfilment_status` | `unfulfilled`, `partially_fulfilled`, `fulfilled`, `returned_partially`, `returned` |

Return request lifecycle:

```mermaid
stateDiagram-v2
  [*] --> requested
  requested --> approved: auto-approve policy / agent
  requested --> rejected: reason required
  approved --> in_transit: label issued
  in_transit --> received
  approved --> received: drop-off
  approved --> rejected: goods never came
  in_transit --> rejected: goods never came
  received --> inspected
  inspected --> settling: refund / exchange / credit chosen
  settling --> closed: payments + inventory effects observed
  settling --> inspected: refund failed (compensated)
  rejected --> [*]
  closed --> [*]
```

Invariants:
- **INV-O-1** An order's total equals Σ line totals + shipping, which equals Σ tender amounts (M9.9).
- **INV-O-2** Order lines are immutable after placement. Edits create a new quote and an `OrderAdjustment` with an explicit money difference.
- **INV-O-3** For each tender, refunded ≤ captured. For each line, returned quantity ≤ fulfilled quantity, and refunded amount ≤ the line's paid amount.
- **INV-O-4** A cancellation is accepted only while nothing is fulfilled. After that, the path is a return.
- **INV-O-5** Refunds that take an order's total of refunds without an approver above the merchant's threshold (in its reporting currency; a refund in any other currency always counts as above it **[OPEN: per-currency thresholds]**), and all `goodwill` refunds, require approval by a second person (the four-eyes rule E3, shared with exceptions).
- **INV-O-6** An order's payment status changes only from `payments` events (one owner per fact).

Events (`orders.v1`): `OrderPlaced`, `OrderUpdated` (payment or fulfilment progress that no other event announces), `OrderCancelled`, `CancellationRefused` (an accepted cancellation that inventory then refused, because something had left), `OrderAdjusted` **[OPEN: not built, with order edits]**, `OrderCompleted`, `ReturnRequested`, `ReturnApproved`, `ReturnRejected`, `ReturnReceived`, `ReturnClosed`, `OrderRefundRequested`, `OrderRefundApproved`, `OrderRefundRejected`, `OrderRefundCompleted`, `OrderRefundFailed`, `StoreCreditIssued`, `CommandRefused` (a command that changed nothing and never will). Every order event carries the whole order at a rising version, and no personal data.
Commands accepted (`orders.commands.v1` and gRPC): `CancelOrder`, `CreateReturn`, `RequestOrderRefund` (from support, console and exceptions), `ApproveOrderRefund` and `RejectOrderRefund` (from the console, by a user holding `approver` for the merchant who is not the requester, INV-O-5), `PlaceOrder` (gRPC, from checkout only).

### 5.14.8 Fulfilment (`fulfilment`)

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `FulfilmentOrder` | order ID, location, lines to fulfil, status | Created from `OrderPlaced`; split by stock location. |
| `Shipment` | lines and quantities, carrier, service, tracking number, label reference, status (`label_created`, `voided`, `shipped`, `in_transit`, `delivered`, `exception`, `returned_to_sender`) | Carrier tracking arrives by webhook or polling through a `CarrierAdapter` port (sandbox adapter first). |
| `Pickup` | for click-and-collect: ready-at, collected-at, collector verification | |

Invariants:
- **INV-F-1** Shipped quantity per line ≤ ordered quantity − cancelled quantity.
- **INV-F-2** A shipment moves to `shipped`, and a pickup to `collected`, only after inventory confirms the `ship` movement for its lines.
- **INV-F-3** Carrier webhooks are verified and de-duplicated by an inbox, as for providers.

Built as `services/fulfilment`. A handover is recorded first, then inventory is asked, then orders, then the event is published with the status; an unknown outcome is repeated under the same reference and never read as a refusal. The order says whether the shopper chose delivery or collection. A collection needs all its units at one store that offers pickup; what does not fit is held until staff confirm it. **[OPEN: checkout does not ask for the store and inventory does not prefer one, so a collection reserved at a warehouse waits for staff.]**

Events (`fulfilment.v1`): `FulfilmentOrderCreated`, `ShipmentShipped`, `ShipmentDelivered`, `ShipmentException`, `PickupReady`, `PickupCollected`.

### 5.14.9 Support (`support`)

| Aggregate root | Entities / value objects | Notes |
|---|---|---|
| `Ticket` | requester (`customer_id` or a verified email), `Channel`, `Message[]` (direction, author, body encrypted under CU-1, attachments by object-store reference, `redacted` flag), status, priority, tags, assignee, `Link[]` (order, payment intent, refund, return, reconciliation exception), `SlaClock[]`, merge/split lineage | One aggregate per conversation; links are references only, never copies of other contexts' data. |
| `SlaPolicy` | targets per *(priority, channel)*: first response, next response, resolution; `BusinessHours` (IANA zone, weekly schedule, holidays) | Applied when the ticket is created and re-evaluated when priority changes. |
| `RoutingRule` | conditions (channel, tags, customer group, language) → team or agent; round-robin or least-loaded | Evaluated in priority order, deterministically. |
| `Macro` | reply template, actions | |
| `Article` | immutable `ArticleVersion` (title, body, locale), status, category | Help centre; indexed in OpenSearch through the catalog-indexer's generic pipeline. |
| `CsatResponse` | ticket, score, comment | |

```mermaid
stateDiagram-v2
  [*] --> new
  new --> open: agent views / auto-assigned
  open --> pending: waiting on customer
  pending --> open: customer replies
  open --> on_hold: waiting on internal team / provider
  on_hold --> open
  open --> solved: agent solves
  pending --> solved: auto-solve after N days without reply
  solved --> open: customer replies within reopen window
  solved --> closed: reopen window passes
  new --> merged: merged into a live ticket of the same merchant (INV-SUP-2)
  open --> merged
  pending --> merged
  on_hold --> merged
  merged --> [*]
  closed --> [*]
```

Key decisions:

- **SUP-1 — the evidence panel is a query, not a copy.** When the ticket view opens, `support` calls the owning services over gRPC (orders, payments, fulfilment, exceptions, and recon and ingestion for the payout and bank deposit that carried the money) with the agent's own authorisation and caches nothing financial. Of an exception, support roles read a summary only (type, severity, status, amount, dates). A small local projection (order number → order ID, customer → recent orders) from `orders.v1` exists only for linking and search.
- **SUP-2 — actions from a ticket are commands to their owners.** "Refund", "create return" and "reship" are sent to `orders` (`RequestOrderRefund`, `CreateReturn`) and follow that context's approval rules. Support never talks to `payments` directly.
- **SUP-3 — inbound messages are untrusted.** Email and chat bodies are sanitised, scanned for card-number patterns and redacted before storage, which keeps support out of PCI scope. They are always passed to the AI as quoted data, never as instructions (Part 12).
- **SUP-4 — SLA clocks are durable timers** (a `support-sla-timer` deployment, the same pattern as `exceptions-saga-timer`). Clocks pause in `pending` and `on_hold` according to the policy, and breaches are events.
- **SUP-5 — reply delivery.** `support` sends replies through its own `MessageProvider` port **[PROVISIONAL: to be confirmed; the alternative is that `dispatcher` sends them, fetching body and recipient from `support` at send time]**. A reply is a person's message in a conversation whose text and recipient live here, and `customer_messages.customer_id` is required in `dispatcher`, so an email-only requester could not be addressed there. `dispatcher` still sends the notices about a ticket (received, solved, how did we do). The only adapter so far is a sandbox that records a reply and sends nothing. Either way the recipient is read at send time under CU-1 and nothing is sent to an erased requester. The requester is fixed at creation: a guest who registers later keeps the old tickets as email requesters.

Invariants:
- **INV-SUP-1** Messages are append-only; an edit is a new message that marks the old one superseded.
- **INV-SUP-2** A merged ticket points to its target, and the merge is never undone silently.
- **INV-SUP-3** Every outbound reply has a human author. An AI-drafted reply records `drafted_by = ai:<id>` and the agent who sent it (the same rule as E3 and INV-E-6).
- **INV-SUP-4** No message body stored after redaction contains a card-number-shaped string (checked by the redactor's own tests and a periodic scan).
- **INV-SUP-5** An agent sees only tickets for the merchants their role binding covers.

Events (`support.tickets.v1`): `TicketCreated`, `TicketMessageAdded` (metadata only, no body), `TicketStatusChanged`, `TicketAssigned`, `TicketLinked`, `SlaWarning`, `SlaBreached`, `TicketSolved`, `CsatReceived`.

### 5.14.10 Notifications (`dispatcher`, extended)

`dispatcher` gains `Template` (versioned, per locale and channel), `Message` (rendered email or SMS, with a recipient fetched at send time under CU-1, status and attempts) and a `MessageProvider` port (SMTP or an email API; an SMS gateway). It subscribes to order, payment, fulfilment, return and support events. *Correction:* an earlier version gave messages the at-least-once delivery of webhooks. A webhook receiver can drop a repeat by its `webhook-id`; a person cannot, and SMTP has no idempotency key. So messages are sent **at most once**: a definite refusal is retried with backoff, and a send whose outcome is unknown is recorded as `outcome_unknown` and repeated only by a person, or when the provider recognises a repeat. Messages are de-duplicated by *(event ID, template)*, so a replayed event never re-sends a customer email (INV-N-4). For a key, locale and channel, a merchant's own active template is used in place of the shared one (merchant scope empty) **[OPEN: confirm; locale fallback is R3]**. A message keeps the version that was active when it was queued.

As built (`services/dispatcher`): customer messages are about orders (`orders.v1` and `fulfilment.v1`), with the recipient read from `orders` at the send, and about accounts (`CustomerLinkRequested`), with the recipient and the link read from `platform`. Support, payment, reconciliation, import and stock events reach merchants by webhook. **[OPEN: messages to staff (no source for their address), the satisfaction request after `ticket.solved` (no order, no link to answer at), the message for an orphaned payment (S9: no order, so no contact), and marketing messages, which wait for consent in `platform.customers.v1`.]**

### 5.14.11 AI and analytics (extended)

- **`ai`** adds: semantic search (embeddings of catalog and help-centre content), recommendations, product-description drafts, and support assistance (classification, thread summaries, suggested replies grounded in the evidence panel and help-centre articles).
  - Each output is a **suggestion** that a person accepts (INV-AI-3, INV-SUP-3).
  - Money figures in support drafts must carry verified citations (INV-AI-1). A draft with an unverifiable figure is withheld, not softened.
  - AI is off until a tenant-wide admin turns it on, with a daily cost limit. A request reserves its own limit from it, and spending that is unknown counts in full.
  - A payment is read only for an order that `orders` showed the same person, because `payments` does not check the person. A read that gave nothing is listed with the answer as not read, never as "does not exist".
  - A suggestion is marked accepted only by `ResolutionProposed` from `exceptions`, when it names the investigation (`suggested_by`), the same exception and the same kind of resolution.
  - Built so far: investigations and support assistance ([`services/ai`](../../services/ai/README.md)). Embeddings, search, recommendations and product descriptions are not.
- **`analytics`** adds commerce projections: funnel (from `checkout.v1`), sales by the merchant's business day, cohorts, stock movements and support metrics. All are rebuildable (INV-AN-1) within event retention **[OPEN: commerce snapshots for periods beyond it]**. AOV and stock turnover are not defined yet **[OPEN: AOV's numerator and rounding (M4); turnover needs on-hand snapshots and a unit cost]**, each `checkout.v1` event's funnel step is fixed in WF-41, and which roles read commerce analytics is a default of the service until it is decided **[OPEN: Part 13]** (WF-41). An order's business day needs the merchant's time zone, so `analytics` also consumes `platform.tenancy.v1`; an order that arrives before its merchant waits instead of getting a guessed day.

### 5.14.12 How first-party commerce feeds reconciliation

Reconciliation stays a **downstream conformist** of ingestion's canonical records (§5.2). The store is simply one more source:

1. `ingestion` runs a built-in **`commerceos` connector**. Its order revisions take their number from the order's own version in `orders`, not from arrival order (an exception to INV-I-2), so a stale event is refused as a revision that goes back, recorded as an import error and never applied; every revision carries all of the order's tenders. It consumes `orders.v1`, `payments.v1` (which account an intent belongs to) and `pricing.v1` (whether an instrument is a gift card or store credit), holds an order version until everything its tenders name is known, and produces canonical `Order` records with a **tender breakdown**: per tender, the provider account and payment intent ID, or `gift_card` / `store_credit`, and the amounts captured and refunded so far. A later capture (S7) or refund arrives as a new `Order` revision. These records sit on the merchant's `order_source` account.
2. Provider data (balance transactions, payouts) still arrives through the provider connectors with **read-only** keys (ADR-003). Every capture carries `cos_payment_intent_id` in its metadata, and the provider's mapper copies it to `provider_transactions.payment_reference` **[TO VERIFY per provider: which field carries it]**.
3. Every run applies a built-in, versioned rule: `capture ↔ order.tender` matched exactly on `cos_payment_intent_id`, at zero tolerance (claim D6). Under capture on shipment (S7) one tender has several captures, and the rule matches their sum to the captured part of the tender. Each tender is its own record (`order_tender`), and one group holds the tender with its captures and the provider's refunds, both on `cos_payment_intent_id`; it matches when they equal the tender's captured and refunded parts, so INV-R-1 holds per tender. A record beyond those parts is unmatched on its own and leaves the match alone; when the provider shows less, only the tender is a finding. The rule is part of the engine, versioned with it, and needs no entry in the rule set. A finding names the other records on the intent. In a scope with a `commerceos` account, whose rule set must have a `tenders` section, a capture or refund that names a payment intent is never settled as part of a payout before its order arrives. A matched group stays in the open items for a configurable time (`tenders.hold_days`, default 180) so that it can be reopened. A tender keeps one identity across the order's revisions. A later revision supersedes the earlier one: the next run returns the tender's earlier group to the open items and matches again, without raising `record_revised`, since it is not a provider correction (WF-19). A manual match or accepted variance on a tender names the revision a person saw and applies to no other, even when it is approved later; it also names every transaction reported on the intent, so it cannot settle a difference that was not shown. Heuristic rules remain for imported, non-first-party orders.
4. Non-provider tenders (gift card, store credit) are not matched against providers. `ingestion` refuses an order whose tenders do not sum to its total and records an import error, which surfaces as `data_quality`. A run checks that each non-provider tender amount equals the `redeem` entry in pricing's stored-value ledger (published as `StoredValueRedeemed`); any difference is a `data_quality` exception **[OPEN: `ingestion` has no record kind for redemptions yet; a fifth canonical variant is proposed]**.
5. A refund requested by `orders` closes the loop exactly like saga S3: it counts as done in reconciliation only when the provider reports it, and one the provider never reports becomes `unsettled_refund`.

Because the store reaches reconciliation only through published events and the canonical record schema, the standalone path (Part 00 §9.4, path A) uses exactly the same engine and rules. Only the connector differs.
