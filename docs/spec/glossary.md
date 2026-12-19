# Glossary (Ubiquitous Language)

> Status: **Draft v0.1** (batch A). This is the single source of truth for domain terms. Code identifiers, API fields, table names, UI copy and documentation **must** use these terms. A term changes here first, in the same PR as the code that changes it.
> Lifecycle states and invariants are defined in Part 05 (Domain model); this file defines meaning only.

---

## Organisation and access

| Term | Definition | Code identifier |
|---|---|---|
| **Tenant** | The isolation boundary. All data belongs to exactly one tenant; no query may cross tenants. A self-hosted install usually has one tenant; a service provider (P3) may run many. | `tenant` |
| **Merchant** | A business whose money flows are reconciled. A tenant has one or more merchants (e.g. a marketplace with several legal entities). Currency, time zone and provider accounts are configured per merchant. | `merchant` |
| **User** | A human who signs in. Belongs to one tenant; granted roles per tenant, optionally scoped to merchants. | `user` |
| **Role** | A named set of permissions (e.g. `viewer`, `reconciler`, `approver`, `admin`). | `role` |
| **Service account / API key** | A non-human principal used by integrations; has roles like a user. | `api_key` |

## Sources and data

| Term | Definition | Code identifier |
|---|---|---|
| **Provider** | An external party that holds or moves the merchant's money: a payment service provider (Stripe, SSLCommerz), a wallet (bKash), or a bank. | `provider` |
| **Provider account** | A merchant's specific account at a provider (e.g. one Stripe account, one bank account). Amounts are signed relative to an account. The merchant's own order system is also registered as an account (`account_kind = order_source`) so that every record belongs to exactly one account. | `provider_account`, `account_kind` ∈ `psp`, `wallet`, `bank`, `order_source` |
| **Connector** | Code that obtains data from a provider — via API, webhook, or file — and translates it into CommerceOS records through an anti-corruption layer. | `connector` |
| **CSV profile** | A declarative mapping from a file format (columns, date formats, sign conventions, decimal handling) to CommerceOS records. A connector for file-only providers. | `csv_profile` |
| **Source** | The origin type of a record set: `orders`, `provider_transactions`, `payouts`, `bank_statement`. | `source_kind` |
| **Import** | One ingestion of data from a source (one uploaded file, one API sync window). Immutable once committed. | `import` |
| **Snapshot** | The content-addressed set of records produced by one import, stored as Parquet in the snapshot store. Identified by a SHA-256 hash over normalised records. | `snapshot_hash` |
| **External ID** | The identifier a provider or the merchant's system assigns to a record (e.g. Stripe `txn_…`). Unique per *(provider account, record kind, external ID)*. | `external_id` |
| **Order** | The merchant's own record of a sale, as exported from their order system. CommerceOS does not manage orders in v0.x; it imports them. | `order` |
| **Provider transaction** | Any event, other than a payout, that changes the merchant's balance at a provider account: `capture`, `refund`, `refund_failure`, `fee`, `dispute`, `dispute_reversal`, `reserve_hold`, `reserve_release`, `payout_return` (funds of a failed payout returned to the balance), `adjustment`. Currency conversion is recorded as FX attributes on the transaction, not as a separate kind. Corresponds to a "balance transaction" in some providers. | `provider_transaction`, `kind` |
| **Capture** | A provider transaction that moves a customer's payment into the merchant's provider balance. (Authorisations that never capture do not affect balance and are not provider transactions.) | `kind = capture` |
| **Refund** | Return of captured funds to the customer; decreases the provider balance. May be partial; may settle in a later payout than its capture. | `kind = refund` |
| **Dispute (chargeback)** | A customer-initiated reversal; debits the balance (`dispute`) and may later credit it back (`dispute_reversal`). | `kind = dispute`, `dispute_reversal` |
| **Fee** | A provider charge. Either embedded in a transaction (`fee_minor` on a capture) or a standalone transaction (monthly fee, dispute fee). | `fee_minor`, `kind = fee` |
| **Reserve** | Funds held back by the provider (`reserve_hold`) and later released (`reserve_release`). | `kind = reserve_hold`, `reserve_release` |
| **Adjustment** | Any other provider-initiated balance change, with a provider-supplied reason. | `kind = adjustment` |
| **Payout** | Transfer of funds from the provider balance to a bank account. A record type of its own (not a provider-transaction kind), with a non-positive amount on the provider account and, later, a positive bank statement line on the bank account. A payout *contains* the provider transactions it settles (membership via `payout_external_id`). | `payout` |
| **Settlement** | The provider's grouping of transactions into a payout. Used informally; the modelled concept is the payout and its member transactions. | — |
| **Bank statement line** | One credit or debit on a bank account, from a bank export or feed. | `bank_statement_line` |
| **Settlement date** | The calendar date on which the provider considers a transaction settled, in the provider's settlement time zone. | `settlement_date` |
| **Business date** | The calendar date of an event in the merchant's configured time zone; used for reports and period boundaries. | `business_date` |

## Reconciliation

| Term | Definition | Code identifier |
|---|---|---|
| **Reconciliation run** | One execution of the matching engine over a defined scope (merchant, provider accounts, date window, input snapshots) with a specific rule-set version and engine version. Produces items and exceptions. Immutable once completed. | `reconciliation_run` |
| **Run fingerprint** | Hash of *(sorted input snapshot hashes, rule-set version hash, engine version, scope)*. Two runs with the same fingerprint must produce the same result hash. | `run_fingerprint` |
| **Result hash** | Hash over the run's normalised output (items, groups, exceptions, traces). Used to prove determinism. | `result_hash` |
| **Rule set** | An ordered, versioned collection of matching rules for a merchant. Versions are immutable; editing creates a new version. | `rule_set`, `rule_set_version` |
| **Matching rule** | A declarative predicate plus scoring that proposes matches between records of two (or three) sources, e.g. "provider capture ↔ order where `metadata.order_id = order.external_id` and amounts are equal". | `matching_rule` |
| **Candidate** | A record that a rule considered as a possible match for another record. Retained in the decision trace (bounded). | `candidate` |
| **Match group** | A set of records the engine decided belong together, with a cardinality: 1:1, 1:N (one payout ↔ N transactions), N:1, or N:M. | `match_group` |
| **Reconciliation item** | The engine's verdict on one record in a run: matched, matched with variance, unmatched, duplicate, or excluded. | `reconciliation_item` |
| **Variance** | The difference, in minor units, between amounts that a rule accepted as a match within tolerance. Always recorded explicitly; never silently absorbed. | `variance_minor` |
| **Tolerance** | The maximum variance a rule accepts, as absolute minor units and/or basis points. Capped per tenant. | `tolerance` |
| **Payout decomposition** | The breakdown of one payout (or bank deposit) into typed components — captures, refunds, fees, disputes, reserves, FX, adjustments, variance — summing exactly to the payout amount. Unattributed remainder is a `residual` and always raises an exception. | `payout_decomposition` |
| **Exception** | A condition requiring human attention: an unmatched record, a residual, a duplicate, a variance above review threshold, a stale payout, a data-quality fault. Has a type, severity, owner and lifecycle. | `reconciliation_exception` |
| **Resolution** | A recorded human (or approved automated) decision that closes an exception, with a reason code, note and evidence references. Immutable; reversing it creates a new resolution. | `exception_resolution` |
| **Decision trace** | The structured explanation of why the engine produced an item: rule and version, inputs compared, tolerance applied, candidates considered, outcome. | `decision_trace` |
| **What-if run (replay)** | A run executed against historical snapshots with a *proposed* rule-set version, producing a diff against a baseline run without changing live state. | `run.mode = what_if` |
| **Run diff** | The comparison of two runs' results: newly matched, newly unmatched, changed groups, changed variances. | `run_diff` |

## Platform and engineering

| Term | Definition | Code identifier |
|---|---|---|
| **Minor unit** | The smallest unit of a currency per ISO 4217 exponent (cents for USD, poisha for BDT, yen for JPY). All amounts are integers in minor units. See [money-and-rounding.md](money-and-rounding.md). | `*_minor` |
| **Idempotency key** | A client-supplied key that makes a mutating API request safe to retry. Scoped per tenant and endpoint. | `Idempotency-Key` header |
| **Outbox** | The table where domain events are written in the same database transaction as the state change, for reliable asynchronous publication. | `outbox_events` |
| **Inbox** | The table that records processed external messages (provider webhooks, consumed events) by message ID, to make consumers idempotent. | `inbox_messages` |
| **Audit log entry** | An append-only, hash-chained record of a security- or finance-relevant action: who, what, when, from where, before/after references. | `audit_log` |
| **Service** | An independently deployable process that owns one bounded context (or a clearly bounded part of one) and its data. No service reads or writes another service's database. | — |
| **Event** | An immutable fact published by the service that owns it, via its outbox, to the event backbone (Redpanda). Named in past tense (`RunCompleted`). | `event_type` |
| **Topic / partition key** | The event-backbone stream an event is published to, and the key that decides its partition. Ordering is guaranteed only within a partition key. | `topic`, `partition_key` |
| **Saga** | A multi-step, multi-service process coordinated by events and compensations instead of a distributed transaction. | `saga` |
| **Snapshot store** | S3-compatible object storage (MinIO locally, S3 in AWS) holding content-addressed Parquet snapshots of imported records. | `snapshot_uri` |
| **Port / adapter** | An interface owned by the domain (port) and its technology-specific implementation (adapter). Used where a dependency must be swappable or faked in tests (clock, LLM provider, object store, event bus). | — |
| **Deployment mode** | `compose` (every service on one machine, for evaluation and small installs) or `kubernetes` (Helm chart, production). Same images, same configuration schema. | `deployment_mode` |

## AI investigation

| Term | Definition | Code identifier |
|---|---|---|
| **Investigation** | An AI-assisted analysis of one exception (or a group), producing a summary, hypotheses and suggested next steps. | `investigation` |
| **Evidence** | Records, decision traces, run diffs and provider data fetched by read-only tools during an investigation. | `evidence` |
| **Citation** | A reference from a claim in an AI output to a specific evidence record (type + ID + field). Every financial figure in AI output must carry a citation that is verified against the database before display. | `citation` |
| **Suggested action** | A proposed resolution or follow-up produced by AI. Never executed without a human approval by a user holding the required permission. | `suggested_action` |
