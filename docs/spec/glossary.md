# Glossary (Ubiquitous Language)

> Status: **Draft v0.2** (batch A; commerce and support terms added in batch B1). This is the single source of truth for domain terms. Code identifiers, API fields, table names, UI copy and documentation **must** use these terms. A term changes here first, in the same PR as the code that changes it.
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
| **Order** | A record of a sale. In the full platform, orders are created by the `orders` service at checkout. In standalone reconciliation they are imported from the merchant's own order system. Either way, reconciliation sees the same canonical order record (first-party orders reach `ingestion` as the `commerceos` source). | `order` |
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

## Commerce

| Term | Definition | Code identifier |
|---|---|---|
| **Shopper** | A person browsing or buying in the storefront. Becomes a customer when they create an account or place an order. | `shopper` (UI only) |
| **Customer** | A merchant's buyer, with an account or a guest identity (email). Distinct from a user, who is staff. | `customer` |
| **Product** | A sellable item as presented to shoppers (title, description, media). Has one or more variants. | `product` |
| **Variant** | A specific purchasable version of a product (e.g. size M, red), identified by a SKU. Prices and stock attach to variants, never to products. | `variant`, `sku` |
| **Price list** | A versioned set of variant prices for one currency, with optional conditions (customer group, channel, dates). | `price_list`, `price_list_version` |
| **Presentment currency** | The currency the shopper sees and is charged in. | `presentment_currency` |
| **Settlement currency** | The currency the provider pays the merchant in. When it differs from the presentment currency, the conversion is an `fx` component in reconciliation (money rule M5). | `settlement_currency` |
| **Promotion** | A versioned rule that reduces a price: a discount code, an automatic discount, buy X get Y, tiered, or free shipping. Has eligibility conditions, a stacking class and usage limits. | `promotion`, `promotion_version` |
| **Discount code** | A shopper-entered code that activates a promotion. Single-use codes are redeemed at most once (INV-P-4). | `discount_code` |
| **Tax rule** | A versioned set of rates for a tax region, one per product tax class. The region holds the rounding level (line or order) and mode; whether prices include tax is recorded on each quote. | `tax_rule` |
| **Quote** | The priced result of a cart at one instant: per-line prices, discounts, shipping and tax, with an explanation and a `quote_hash`. Deterministic and replayable (money rule M9.2). | `quote`, `quote_hash` |
| **Cart** | A shopper's mutable list of variants and quantities. Short-lived; becomes an order only through checkout. | `cart` |
| **Checkout** | The process (and saga) that turns a cart into an order: freeze the quote, reserve stock, authorise payment, create the order. | `checkout` |
| **Stock item** | The quantity of one variant at one location: `on_hand`, `reserved` and `available = on_hand − reserved`. | `stock_item` |
| **Reservation** | A hold on stock for a checkout or an order, with an expiry. Confirmed into an allocation when the order is placed; released on expiry or cancellation. | `reservation` |
| **Payment intent** | The `payments` service's record of one attempt to collect money for a checkout: amount, currency, provider, status (`requires_action`, `authorised`, `captured`, `voided`, `failed`), provider IDs. | `payment_intent` |
| **Authorisation** | A provider's hold on the shopper's funds without moving them. Does not affect the merchant's provider balance, so it is not a provider transaction. | `status = authorised` |
| **Void** | Cancelling an authorisation before capture. No money moves. | `void` |
| **Tender** | One way an order was paid: a card or wallet payment intent, a gift card or store credit. An order can have several tenders. | `tender`, `tender_kind` |
| **Gift card** | A prepaid balance the merchant owes its holder, redeemable as a tender. A liability recorded as an append-only balance ledger (money rule M9.8). | `gift_card` |
| **Store credit** | A balance the merchant owes a customer (usually from a return), redeemable as a tender. Same ledger rules as gift cards. | `store_credit` |
| **Order line** | One variant and quantity in an order, with its frozen unit price, allocated discounts and tax. | `order_line` |
| **Shipment** | A set of order lines (or parts of lines) sent together, with a carrier and tracking number. An order can have several shipments (partial fulfilment). | `shipment` |
| **Return (RMA)** | A shopper's request to send back some order lines, with reasons. Approved returns lead to a refund, an exchange or store credit. | `return_request` |
| **Exchange** | A return settled by a replacement item instead of (or as well as) money. | `exchange` |
| **Refund (commerce)** | Money owed back to a shopper for an order, split across its tenders. Executed by `payments` for card and wallet tenders (ADR-003). It becomes a provider-transaction `refund` once the provider reports it. | `refund` |

## Support

| Term | Definition | Code identifier |
|---|---|---|
| **Agent** | A staff user who works support tickets. Holds the `support_agent` role (or `support_lead`). | `support_agent` |
| **Ticket** | One customer conversation about one issue, with messages, status, priority, tags, assignee and links to orders, payments and reconciliation exceptions. | `ticket` |
| **Channel** | Where a ticket came from or replies go: `email`, `web_form`, `chat`, `phone`, `api`. A help form opened from an order page is `web_form` with the order linked. | `channel` |
| **Macro** | A reusable reply template, optionally with actions (set tags, status, priority or assignee; never anything that moves money). | `macro` |
| **SLA policy** | First-response, next-response and resolution targets by priority and channel, measured in business hours when the policy has them, otherwise around the clock. | `sla_policy` |
| **Business hours** | The support team's working schedule, in an IANA time zone, with holidays. The SLA clocks of a policy that names business hours run only inside them. | `business_hours` |
| **Help-centre article** | A published self-service answer, versioned, searchable, linkable from tickets. | `article` |
| **CSAT** | Customer-satisfaction rating requested after a ticket is solved. | `csat_response` |
| **Evidence panel** | The ticket's linked view of the order, shipments, payments, refunds and reconciliation status, each item linking to its source record. | — (UI) |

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
