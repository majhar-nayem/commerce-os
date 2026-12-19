# 05 — Domain-Driven Design

> Status: **Draft v0.1** (batch B) · Depends on: [Glossary](glossary.md), [Money rules](money-and-rounding.md), [00](00-critical-evaluation.md)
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

Investment rule: core subdomains get the most design rigour, property-based tests and review. Generic subdomains use standard solutions (OIDC provider, conventional RBAC) instead of invention.

## 5.2 Bounded contexts and services

Each bounded context is owned by exactly one service. A service owns its database; no service reads another service's database.

| Context | Service | Language | Owns (system of record) |
|---|---|---|---|
| Identity & Tenancy | `platform` | TypeScript | tenants, merchants, users, roles, role bindings, API keys, provider-account registry, audit log |
| Ingestion | `ingestion` | Go | connectors, CSV profiles, imports, canonical records (orders, provider transactions, payouts, bank statement lines), Parquet snapshots, provider-webhook inbox, provider actions |
| Reconciliation | `recon` (control API + workers) | Go | rule sets and versions, reconciliation scopes, runs, open-items snapshots, match groups, items, decision traces, payout decompositions, manual directives |
| Exceptions | `exceptions` | TypeScript | exceptions, occurrences, assignments, comments, resolutions, approvals, resolution sagas |
| Notifications | `dispatcher` | Go | webhook endpoints, subscriptions, deliveries, attempts |
| Investigation | `ai` | Python | investigations, tool calls, citations, suggested actions, evaluation records |
| Analytics | `analytics` (projector + query API) | Python | ClickHouse read models (derived, rebuildable) |
| — | `console` | TypeScript (React) | nothing (pure client) |

Audit is a context inside `platform`, run as a separate deployment (`platform-audit-writer`) so that audit ingestion scales and fails independently of the API.

### Context map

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
  EXC -- "customer/supplier: provider actions (command topic)" --> ING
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
- **Investigation is a read-only consumer.** It can *propose* resolutions to Exceptions; it cannot write to any other context.

## 5.3 Shared kernel (deliberately small)

Shared across all three languages via Protobuf definitions in `contracts/` and generated code:

| Element | Contents |
|---|---|
| `Money` | `{ minor: int64 (string in JSON), currency: CurrencyCode }` — rules in [money-and-rounding.md](money-and-rounding.md) |
| `CurrencyCode` | ISO 4217 alpha-3 + exponent table (versioned) |
| Identifiers | `TenantId`, `MerchantId`, `ProviderAccountId` (UUIDv7; prefixed in public APIs) |
| `RecordRef` | `{ kind: order \| provider_transaction \| payout \| bank_statement_line, id, revision }` |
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

Roles (initial): `viewer`, `reconciler` (work exceptions, propose resolutions), `approver` (approve resolutions), `rule_author` (create and activate rule-set versions), `integrator` (connectors, API keys, webhooks), `admin`. Permission matrix in Part 13.

## 5.5 Ingestion context (`ingestion`)

### Aggregates

| Aggregate root | Entities / value objects | Purpose |
|---|---|---|
| `Connector` | `ConnectorConfig` (reference to encrypted credentials), `SyncCheckpoint` (cursor, watermark), `CsvProfile` reference | A configured source for one provider account (API) or file format (CSV profile). |
| `CsvProfile` | column mapping, `SignConvention`, `DecimalMark`, `ExcessPrecisionPolicy`, date formats; immutable versions | Declarative parser for file sources. |
| `Import` | `ImportSource` (`file_upload` \| `api_sync` \| `webhook_batch`), `ImportError` list, counts, `SnapshotHash`, `snapshot_uri` | One ingestion unit. |
| `CanonicalRecord` (4 typed variants) | `Order`, `ProviderTransaction`, `Payout`, `BankStatementLine`; each with `NaturalKey`, `ContentHash`, `revision` | The published language consumed by other contexts. |
| `ProviderAction` | `ActionKind` (`refund` initially), `ProviderIdempotencyKey`, `ActionOutcome` | A money-moving call to a provider, executed only on an approved command from Exceptions. Lives here because Ingestion holds provider credentials and connector code. |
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
- **INV-I-7** A `ProviderAction` executes at most once per `ProviderIdempotencyKey`; the key is sent to the provider where supported (Stripe supports idempotency keys **[FACT, TO VERIFY current semantics]**).

### Domain events (published)

`ImportCommitted`, `ImportFailed`, `RecordRevised` (only for records that already existed), `ConnectorSyncFailed`, `ProviderActionSucceeded`, `ProviderActionFailed`, `ProviderActionOutcomeUnknown`.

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
| `PayoutDecomposition` (in a run) | `Component` list (`capture`, `refund`, `fee`, `dispute`, `dispute_reversal`, `reserve_hold`, `reserve_release`, `fx`, `adjustment`, `variance`, `residual`), each with `Money` + `RecordRef`s; linked bank line(s) | Exact-sum invariant. |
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
  superseded --> requested: re-queued on new base (live only; max 3, then alert)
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
4. **Rules in priority order:** for each rule, partition both sides by its `BlockingKey`, evaluate predicates within each partition, and resolve conflicts deterministically (best score → smallest absolute variance → earliest timestamp → lowest record ID). Matched records leave the pool.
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
| `record_revised` | A record in a confirmed group was revised by the provider | Amount delta |
| `data_quality` | Import errors; inconsistent provider-reported membership | Error count |
| `fx_unexplained` | Cross-currency difference without FX evidence | Amount |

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
| `refund_customer` *(P1)* | `ProviderAction` refund via Ingestion | **Always** | Provider action → await provider transaction in a later import |

### 5.7.5 Invariants

- **INV-E-1** At most one non-terminal exception per fingerprint.
- **INV-E-2** Resolutions are append-only; the current resolution is the latest non-revoked one.
- **INV-E-3** Approver ≠ proposer, and the approver holds `approver` for the exception's merchant at approval time.
- **INV-E-4** Every resolution has a reason code and at least one evidence reference; a note is mandatory for `accept_variance`, `dismiss_false_positive` and `refund_customer`.
- **INV-E-5** An exception becomes `resolved` only through the observed effect of its saga or auto-resolution by a later live run — never by a direct status edit.
- **INV-E-6** A resolution suggested by AI records `suggested_by = ai:<investigation_id>` and still requires a human proposer of record.

### 5.7.6 Events

`ExceptionOpened`, `ExceptionOccurred`, `ExceptionAssigned`, `ResolutionProposed`, `ResolutionApproved`, `ResolutionRejected`, `ResolutionApplying`, `ExceptionResolved`, `ExceptionDismissed`, `ExceptionReopened`; command: `ProviderActionRequested`.

## 5.8 Other contexts (summary)

| Context | Aggregates | Key invariants |
|---|---|---|
| Notifications | `WebhookEndpoint` (URL, secret, event filter, status), `Delivery` (event ID, endpoint, attempts, status) | INV-N-1 Each *(endpoint, event)* is delivered at least once with a stable `webhook-id`; receivers de-duplicate. INV-N-2 Every payload is signed (HMAC-SHA256 with timestamp). INV-N-3 Endpoint URLs must resolve only to public addresses (SSRF guard, Part 13). |
| Investigation | `Investigation` (subject, status, tool-call log, answer, citations), `SuggestedAction` | INV-AI-1 Every money figure in an answer has a citation verified against source data. INV-AI-2 Tools are read-only and authorised as the requesting user. INV-AI-3 Suggested actions are inert until a human proposes them in Exceptions. |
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
| `ingestion.actions.v1` | ingestion | `merchant_id` | outcome after request | exceptions |
| `recon.runs.v1` | recon | `scope_id` | run order per scope | exceptions, analytics, dispatcher |
| `recon.rules.v1` | recon | `scope_id` | activation order | analytics, dispatcher |
| `exceptions.v1` | exceptions | `merchant_id` | lifecycle per exception | analytics, dispatcher, ai |
| `exceptions.commands.v1` | exceptions | `merchant_id` | provider actions per merchant | ingestion |

Rules:
- Producers publish only through their service's transactional outbox (Part 10).
- Consumers are idempotent (inbox keyed on event `id`) and tolerate re-delivery and replay from the start of retention.
- **Schema evolution:** within `v1`, only backward-compatible changes (add optional fields; never remove, rename or re-type). `buf breaking` enforces this in CI. A breaking change creates a `v2` topic; the producer dual-publishes until consumers migrate.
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

### S3 — Provider action (refund) with unknown outcome

1. `exceptions` publishes `ProviderActionRequested` after approval, with `provider_idempotency_key = resolution_id`.
2. `ingestion` executes it through the connector with that key.
3. Outcomes:
   - **success** → `ProviderActionSucceeded` (provider object ID);
   - **definite failure** (4xx with a decline reason) → `ProviderActionFailed`; the exception returns to `investigating`;
   - **timeout / 5xx / network error = unknown.** The action is **never retried with a new key.** Ingestion retries with the *same* key (safe where the provider honours keys) with backoff; where keys are unsupported it queries the provider for an object carrying the resolution ID in metadata. If still unknown after the retry budget, it emits `ProviderActionOutcomeUnknown`, and a high-severity exception goes to a human.
4. The exception resolves only when the refund **appears as a provider transaction in a later import** and a run matches it — reconciliation closes its own loop.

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

## 5.12 Repositories and data ownership

One repository per aggregate root; repositories never return another context's aggregates.

| Data | Owner (writes) | Others obtain it via | Never via |
|---|---|---|---|
| Tenants, merchants, users, roles, provider-account registry | platform | `platform.tenancy.v1` → local read-only replicas (authorisation and scope validation without a synchronous call per request) | platform DB |
| Canonical records | ingestion | Parquet snapshots (bulk, engine); gRPC `GetRecords` (point lookups, UI and AI) | ingestion DB |
| Runs, groups, items, traces, decompositions | recon | gRPC queries; findings files; `recon.runs.v1` | recon DB |
| Exceptions, resolutions | exceptions | REST/gRPC queries; `exceptions.v1` | exceptions DB |
| Analytics | analytics (derived) | Query API | — |
| Audit log | platform (audit-writer) | Audit API (admin, auditor) | — |

## 5.13 Trade-offs of these boundaries

| Decision | Benefit | Cost | Revisit when |
|---|---|---|---|
| Exceptions separate from Reconciliation | Human workflow (frequent UI changes, approvals) evolves and scales independently of CPU-heavy matching; the engine stays pure | Findings cross a boundary (claim check + sync); eventual consistency between run completion and exceptions appearing (target p95 < 60 s, Part 04) | Sync lag becomes a user complaint despite tuning |
| Ingestion owns records; engine reads snapshots | The engine never bulk-reads a transactional DB; inputs are immutable and content-addressed, which makes replay cheap and exact | Two representations (rows for lookup, Parquet for bulk); snapshot garbage collection | Snapshot storage cost dominates (unlikely; Parquet compresses well) |
| Provider actions in Ingestion | Credentials and provider code in one place | Ingestion gains a money-moving path — higher security sensitivity | A second action type appears → consider a dedicated `actions` service |
| Audit inside platform, separate deployment | Fewer services; one team owns identity and audit | Platform's blast radius includes audit code | Compliance requires separate operational ownership |
| Human decisions as directives (D4) | Determinism and replay survive human intervention | Resolutions are asynchronous (seconds to minutes) | Users need instant feedback → optimistic UI state, not a mutation path |
| Carried-forward open items (D2) + CAS chaining (D3) | Correct cross-window matching without a global lock | Runs within one scope are sequential; one huge merchant is bounded by single-scope throughput | A scope exceeds the single-run throughput target → split by provider account with a cross-scope bank-matching stage |
| Merging Ingestion and Reconciliation (rejected) | One fewer hop | Engine coupled to connector releases and transactional DB load; loses snapshot immutability as an architectural guarantee | — |
