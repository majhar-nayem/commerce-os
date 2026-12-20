# 02 — User Workflows

> Status: **Draft v0.1** (batch B) · Depends on: [05 — Domain model](05-domain-model.md), [08 — Database design](08-database-design.md), [Glossary](glossary.md)
> Workflow IDs (`WF-nn`) are referenced by feature IDs in Part 03 and by end-to-end tests in Part 15. Personas P1–P4 are defined in Part 01 §1.4.
> All time and size targets in acceptance criteria are **[TARGET]** values until measured (Part 17).
>
> **Batch B3 in progress:** storefront workflows WF-20–27 and store-operations workflows WF-28–33 added; support workflows pending. Release labels R1–R3 refer to Part 01 §1.15.

---

## Index

| ID | Workflow | Primary actor | Release |
|---|---|---|---|
| WF-01 | Initial installation | Operator / P2, P3 | MVP |
| WF-02 | Tenant creation and first admin | Operator | MVP |
| WF-03 | Merchant onboarding | Admin | MVP |
| WF-04 | Managing users and permissions | Admin | MVP |
| WF-05 | Connecting a payment provider | Integrator | MVP (Stripe API, file profiles); later (more APIs) |
| WF-06 | Importing order data | Reconciler / integration | MVP |
| WF-07 | Importing provider transaction and payout data | Integrator / system | MVP |
| WF-08 | Importing bank statements | Reconciler | MVP |
| WF-09 | Running reconciliation | System / reconciler | MVP |
| WF-10 | Automatic transaction matching | System (engine) | MVP |
| WF-11 | Detecting discrepancies | System | MVP |
| WF-12 | Reviewing unmatched transactions | Reconciler (P1) | MVP |
| WF-13 | Resolving exceptions (with approval) | Reconciler + approver | MVP (engine-effect kinds); P1 (refund) |
| WF-14 | Generating reports | Reconciler / finance lead | MVP (core reports) |
| WF-15 | Viewing audit logs | Auditor (P4) / admin | MVP |
| WF-16 | AI-assisted exception investigation | Reconciler | Later (M8) |
| WF-17 | Offline reconciliation with the CLI | P1, P2 | MVP |
| WF-18 | What-if replay of a rule change | Rule author | MVP |
| WF-19 | Provider correction of an already-reconciled record | System + reconciler | MVP |
| WF-20 | Shopper account and guest identity | Shopper (P5) | R1 (marketing consent: R2) |
| WF-21 | Browsing and searching the catalog | Shopper (P5) | R1 |
| WF-22 | Building a cart | Shopper (P5) | R1 |
| WF-23 | Checking out and paying | Shopper (P5) + system | R1 (gift cards, capture on shipment: R2) |
| WF-24 | Tracking an order and receiving messages | Shopper (P5) + system | R1 (confirmation); R2 (tracking, shipping and refund messages) |
| WF-25 | Cancelling an order | Shopper (P5) / support agent | R1 (refund of a captured payment: R2) |
| WF-26 | Returning items for a refund | Shopper (P5), store staff, approver | R2 |
| WF-27 | Exporting or erasing my data | Shopper (P5) | R1 |
| WF-28 | Managing products and variants, through to the search index | Store manager (P7) + system | R1 (scheduled publishing: R2) |
| WF-29 | Managing prices, promotions and tax | Store manager (P7) | R1 (price lists, discount codes, tax rules); R2 (usage limits, automatic discounts, promotion preview); R3 (customer-group prices) |
| WF-30 | Receiving, adjusting and transferring stock | Store manager (P7) / inventory staff | R1 (receiving, adjustments, reservations); R2 (movement history, low-stock alerts, backorders); R3 (transfers) |
| WF-31 | Picking, packing and shipping, with capture on shipment | Store staff + system | R1 (manual whole-order shipment with a tracking number **[OPEN]**); R2 (carrier labels, several parcels, capture on shipment, click and collect) |
| WF-32 | Handling payment problems on an order | Store manager (P7), finance lead (P1) + system | R2 (failed capture); R3 (disputes **[OPEN]**) |
| WF-33 | Managing message templates | Store manager (P7) / admin | R2 (template editor, SMS); R3 (per-locale templates) |

Conventions: "the console" = the React web app; a claim marked validated cites the test that proves it as `[✓ file: "test label"]` or `[✓ file::test_name]`, and [`docs/check_workflows.py`](../check_workflows.py) fails if the test does not exist; every mutating API call carries an `Idempotency-Key`; every state change emits an audit event (Part 05 §5.4).

---

## WF-01 Initial installation

- **Actor:** Operator (P2 engineer or P3 freelancer).
- **Preconditions:** Docker Engine 24+ with Compose v2 (evaluation) **or** a Kubernetes 1.30+ cluster with Helm 3 (production); 4 vCPU / 8 GB RAM free for Compose.
- **Main flow (Compose):**
  1. `git clone` and `cp .env.example .env`.
  2. `docker compose up -d` starts all services and dependencies (Postgres, Redpanda, Redis, MinIO, ClickHouse, Keycloak as the bundled OIDC provider, OpenTelemetry collector, Grafana).
  3. A one-shot `migrate` container applies migrations for every service database; services wait on it via health checks.
  4. `docker compose run --rm cli seed-demo` loads the synthetic demo tenant (orders, Stripe-style and SSLCommerz-style transactions, payouts, bank lines with deliberate discrepancies).
  5. Operator opens the console, signs in as the demo admin, and sees a completed reconciliation with exceptions.
- **Alternative flows:**
  - A1 *Kubernetes:* `helm install commerceos ./deploy/helm/commerceos -f values-prod.yaml` with external Postgres, Kafka-compatible broker, Redis, S3 and OIDC configured; migrations run as a pre-install/pre-upgrade Job.
  - A2 *Bring your own OIDC* (Okta, Entra ID, Google Workspace): set issuer, client ID and secret; Keycloak is not started.
  - A3 *Air-gapped:* images loaded from a tarball; telemetry is already off by default.
- **Failure scenarios:** port conflicts → compose fails fast with the conflicting port named; insufficient memory → ClickHouse/Redpanda OOM, detected by health checks and reported by `cos doctor`; migration failure → services stay unhealthy and the `migrate` logs name the failing file; wrong OIDC redirect URI → console shows the expected redirect URI to register.
- **Expected outcome:** a working installation with a demo tenant and visible results.
- **Acceptance criteria:**
  - From a clean machine with images cached, `docker compose up` to all services healthy in **≤ 5 min**; from clone to viewing demo exceptions in **≤ 15 min** following only the README.
  - `cos doctor` reports the status of every dependency and service, with an actionable message for each failure listed above.
  - No default credentials remain usable after first admin setup (demo credentials only in `--demo` mode, clearly labelled).
  - Helm chart passes `helm lint`, `kubeconform`, and an install + smoke test on k3d in CI.

## WF-02 Tenant creation and first admin

- **Actor:** Operator (installation owner).
- **Preconditions:** WF-01 completed; operator has the bootstrap token printed once by the `platform` service on first start (or set via secret).
- **Main flow:**
  1. Operator runs `cos tenants create --slug acme --name "Acme Ltd" --admin-email finance@acme.example` with the bootstrap token.
  2. `platform` creates the tenant, settings with safe defaults (tolerance ceiling 0 = exact matching only), and an `invited` admin user; emits `TenantCreated`.
  3. The admin receives an invitation link (email if SMTP configured, otherwise printed), signs in via OIDC; the user's OIDC subject is bound and status becomes `active`.
  4. Bootstrap token is disabled after the first tenant unless explicitly re-enabled.
- **Alternative flows:** A1 multi-tenant service provider creates further tenants via the operator API with a platform-operator credential; A2 admin email domain restricted by OIDC claim.
- **Failure scenarios:** slug taken → 409 `tenant_slug_conflict`; invitation expired (72 h) → re-issue; OIDC subject already bound to another user → refusal with audit event.
- **Expected outcome:** a tenant with exactly one active admin; replicas of the tenant exist in every service within the replication SLO.
- **Acceptance criteria:** tenant and admin created in one idempotent command (re-running returns the same tenant); `TenantCreated` visible in all service replicas in **p95 ≤ 5 s**; INV-T-5 holds: the last admin cannot be revoked (validated [✓ db/tests/platform_test.sql: "INV-T-5 revoking the last admin"]); bootstrap token use is audited.

## WF-03 Merchant onboarding

- **Actor:** Admin.
- **Preconditions:** active tenant (WF-02).
- **Main flow:**
  1. Admin creates a merchant: name, IANA time zone, reporting currency, approval threshold, review variance threshold.
  2. Admin registers accounts: the order source, each PSP/wallet account (provider, external account ID, currency, settlement time zone), and each bank account.
  3. Admin creates a reconciliation scope selecting the accounts reconciled together.
  4. The console proposes a **starter rule set** for the selected providers (e.g. Stripe capture ↔ order by `metadata.order_id`; payout ↔ bank line by amount and arrival date ± 2 business days); admin reviews and activates it (rule author role, approval if the tenant requires it).
  5. Admin assigns users (WF-04).
- **Alternative flows:** A1 API-driven onboarding (`POST /v1/merchants`, `/accounts`, `/scopes`) for P2 integrations; A2 import an onboarding YAML (`cos apply -f merchant.yaml`) for repeatable setups (agencies, P3).
- **Failure scenarios:** duplicate account (INV-T-4) → 409 with the existing account ID; invalid time zone → 422 listing valid examples; scope with accounts from another merchant → 422; starter rules referencing fields unavailable for a provider → validation error on activation.
- **Expected outcome:** a merchant ready to import data, with an active scope and rule set.
- **Acceptance criteria:** onboarding a merchant with 1 order source, 2 PSP accounts and 1 bank account takes **≤ 10 min** in the console for a first-time admin (usability test with ≥ 3 participants); onboarding YAML is idempotent (applying twice changes nothing); every created object is audited.

## WF-04 Managing users and permissions

- **Actor:** Admin.
- **Preconditions:** active tenant.
- **Main flow:** invite user → assign one or more roles, optionally scoped to merchants → user accepts via OIDC → admin may change or revoke roles; API keys are created by integrators with explicit roles and expiry, shown once.
- **Alternative flows:** A1 group-to-role mapping from OIDC claims (`groups` claim → role bindings, synchronised at login); A2 time-boxed elevated access (e.g. `approver` for 24 h) with automatic expiry.
- **Failure scenarios:** granting a role above one's own rank → 403 (INV-T-6); revoking the last admin → 409 (INV-T-5); revoked user with active sessions → access tokens expire in ≤ 5 min and the permission cache is invalidated by event.
- **Expected outcome:** least-privilege access per merchant.
- **Acceptance criteria:** a role change takes effect for API authorisation in **p95 ≤ 10 s** across services (event replication + cache invalidation); every grant/revoke has an audit entry naming grantor, grantee, role, scope; API keys are unrecoverable after creation (only hash stored).

## WF-05 Connecting a payment provider

- **Actor:** Integrator.
- **Preconditions:** merchant and provider account registered (WF-03).
- **Main flow (Stripe API connector):**
  1. Integrator selects the account → "Connect via API" → pastes a **restricted, read-only** Stripe API key (the UI states the exact permissions required **[TO VERIFY current Stripe restricted-key permission names]**).
  2. `ingestion` stores the key in the secret manager (only a reference in the DB) and performs a test call; result shown.
  3. Integrator chooses backfill start date (default 90 days) and sync interval (default 15 min); optional webhook endpoint registration for near-real-time updates.
  4. Initial backfill runs as paginated API sync imports (one import per sync window), each committed atomically.
- **Main flow (SSLCommerz file-based):** select account → "Upload settlement reports" → choose the built-in SSLCommerz profile (or create a custom profile, WF-06 A2) → uploads follow WF-07.
- **Alternative flows:** A1 provider webhooks: signature verified, de-duplicated at ingress (§8.18), batched into `webhook_batch` imports; A2 rotate credentials without downtime (new reference, test, swap).
- **Failure scenarios:** key lacks permissions → test call fails with the missing permission named; provider rate-limited (429) → backoff with jitter honouring `Retry-After`, connector status `failing` after budget, sync resumes from checkpoint; provider outage → circuit opens, exceptions are **not** raised for missing data, a `ConnectorSyncFailed` alert fires instead; credentials revoked at provider → connector `failing`, integrator notified.
- **Expected outcome:** continuous, checkpointed ingestion from the provider.
- **Acceptance criteria:** backfill of 90 days at **≥ 50k transactions/hour** per connector subject to provider rate limits **[TARGET]**; a sync interrupted at any point resumes without gaps or duplicates (verified by a fault-injection test that kills the worker at random points and compares record sets); secrets never appear in logs, events, DB rows or error messages (automated scan in CI tests).

## WF-06 Importing order data

- **Actor:** Reconciler (file) or integration (API).
- **Preconditions:** order-source account exists; a CSV profile exists for the export format (built-in Shopify / WooCommerce / generic profiles **[MVP: generic + one platform]**).
- **Main flow (file):**
  1. Upload CSV (≤ 2 GB) via console or `POST /v1/imports` (resumable upload for large files).
  2. `ingestion` stores the raw file (encrypted), computes `file_sha256`, rejects an identical committed file (`rejected_duplicate`).
  3. Streaming parse with the profile; each row becomes a canonical order or an `import_error`; preview of first 50 rows + error summary shown when the error rate exceeds the threshold (`awaiting_confirmation`).
  4. Commit: snapshot written, records upserted through the natural-key registry (new / unchanged / revised), outbox event `ImportCommitted`.
- **Alternative flows:** A1 API push (`POST /v1/orders:batch`, ≤ 10k orders per call, idempotent); A2 custom CSV profile created in the profile editor with live preview against a sample file; A3 dry run (`?dry_run=true`) returns counts and errors without committing.
- **Failure scenarios:** wrong profile (header mismatch) → `failed` with a column diff; excess decimal precision (M3.2) → row errors; mixed currencies in a single-currency profile → row errors; file larger than limit → 413 with guidance to split or use the API; worker crash mid-parse → import retried from start (idempotent; nothing committed before step 4).
- **Expected outcome:** orders available as canonical records and as an input snapshot for the next run.
- **Acceptance criteria:** **100% of rows accounted** (INV-I-3, enforced by the DB); re-uploading the same file is a no-op; parse throughput **≥ 100k rows/s per ingestion pod** for a 20-column CSV **[TARGET]**; peak memory **≤ 256 MB** regardless of file size (streaming); the user sees per-row errors with row number, column and reason.

## WF-07 Importing provider transaction and payout data

- **Actor:** Integrator / system (API sync), reconciler (file).
- **Preconditions:** connector or file profile configured (WF-05).
- **Main flow:** as WF-06, with record kinds `provider_transaction` and `payout`; the connector's `CanonicalMapper` maps provider types to canonical kinds, applies sign conventions (M1.3–M1.5), splits gross/fee/net (M1.6), records FX evidence (M5.1) and payout membership (`payout_external_id`).
- **Alternative flows:** A1 payouts and their member transactions arrive in different imports (common) — membership is resolved at reconciliation time, not ingestion; A2 provider reports payout membership only via a separate "payout reconciliation" report → that report is imported as a membership source.
- **Failure scenarios:** unknown provider transaction type → row error `unknown_kind` (never silently mapped to `adjustment`); sign violates kind (provider data error) → row error with the raw values; payout amount ≠ sum of reported members → accepted (provider fact), flagged as a data-quality finding (INV-I-6).
- **Expected outcome:** complete, typed provider history.
- **Acceptance criteria:** mapping tables for each connector are covered by golden-file tests (provider sample → canonical records) including every supported transaction type; for the Stripe sandbox dataset, Σ canonical net amounts per payout equals the provider-reported payout amount for **100%** of payouts.

## WF-08 Importing bank statements

- **Actor:** Reconciler.
- **Preconditions:** bank account registered; a bank CSV profile (generic, or bank-specific). CAMT.053 / MT940 parsers are **later** releases.
- **Main flow:** as WF-06 with record kind `bank_statement_line`. Lines without a stable bank reference receive a synthetic identity (M8.3).
- **Alternative flows:** A1 overlapping statement periods (common when exporting weekly) → identical lines are recognised by natural key (provider identity) or flagged as suspected duplicates (synthetic identity); A2 debit lines (bank fees, transfers out) imported but excluded from payout matching by rule.
- **Failure scenarios:** ambiguous date formats (`03/04/2026`) → profile must declare the format; no auto-guessing (M3.3); running-balance column inconsistent with amounts → data-quality warning (if the profile declares a balance column).
- **Expected outcome:** bank credits available for payout-to-deposit matching.
- **Acceptance criteria:** importing the same statement twice creates zero new records; overlapping exports with synthetic identities produce `duplicate_record` exceptions only for genuinely ambiguous rows (two identical lines on the same day), verified by fixture tests.

## WF-09 Running reconciliation

- **Actor:** System (scheduled / event-driven) or reconciler (manual).
- **Saga:** S1, the reconciliation pipeline (choreography, Part 05 §5.10).
- **Preconditions:** scope with an active rule set; at least one committed import.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  participant ING as ingestion
  participant BUS as Redpanda
  participant SCH as recon scheduler
  participant W as recon worker(s)
  participant S3 as object store
  participant DB as recon DB
  participant EXC as exceptions
  ING->>BUS: ImportCommitted(merchant, snapshot_hash, commit_seq)
  BUS->>SCH: deliver (inbox de-dup)
  SCH->>SCH: debounce per scope (60 s, max 10 min)
  SCH->>DB: insert run (requested, fingerprint of inputs)
  W->>DB: claim run (SKIP LOCKED, lease + fencing token)
  W->>S3: read base open items + input snapshots
  W->>DB: create run_partitions (by blocking-key hash)
  par each partition (any worker)
    W->>DB: claim partition
    W->>W: match + decompose (pure, deterministic)
    W->>S3: write partition result (content-addressed)
  end
  W->>W: merge partitions in total order, compute result hash
  W->>DB: write items/groups/traces/decompositions (COPY)
  W->>S3: write open-items snapshot + findings file
  W->>DB: COMMIT: CAS scope head, run completed, outbox RunCompleted
  DB-->>BUS: relay publishes RunCompleted
  BUS->>EXC: findings sync (WF-11)
```

- **Alternative flows:** A1 manual run (`POST /v1/scopes/{id}/runs`) — same path, `requested_by = user`; A2 inputs arrive while a run is active → `rerun_requested_at` set, a follow-up run is queued on completion (never two active live runs per scope); A3 user cancels → cooperative cancellation between partitions.
- **Failure scenarios:** worker crash → lease expires (60 s), another worker re-claims with a new fencing token; the crashed worker's late writes are rejected by fencing; partition failure → retried up to 3 times, then run `failed` with the poison partition identified; CAS fails (head moved) → run `superseded` and re-queued on the new base (max 3); invariant violation detected by the engine or DB (e.g. INV-R-2) → run `failed` with `failure_code = invariant_violation`, high-severity alert, **no partial results visible**; object store unavailable → run waits with backoff then fails after budget.
- **Expected outcome:** a completed run whose results are visible atomically, with a result hash.
- **Acceptance criteria:**
  - Determinism: re-running any completed run's fingerprint produces the identical result hash (property test over randomised datasets; nightly replay of a sample of production-like runs).
  - Atomic visibility: no API read ever returns items of a run that is not `completed` (tested by concurrent reader during runs).
  - Throughput **[TARGET]**: a run over 1M input records completes in **≤ 5 min** on 4 worker pods (2 vCPU each); 10M in ≤ 30 min with 16 pods.
  - Freshness **[TARGET]**: import commit → run completed → exceptions visible in **p95 ≤ 3 min** for scopes with ≤ 100k new records.
  - Crash safety: killing workers at random points (chaos test, 100 iterations) never yields a duplicate, partial or inconsistent run.

## WF-10 Automatic transaction matching

- **Actor:** System (engine), configured by the rule author.
- **Preconditions:** run claimed (WF-09).
- **Main flow:** engine pipeline per Part 05 §5.6.4 — de-duplicate → apply directives → rules by priority (blocking-key partitioning, predicate evaluation, deterministic conflict resolution) → payout decomposition → classify leftovers → emit items, groups, traces.
- **Alternative flows:** A1 `review`-class rule → match created as `proposed` (not confirmed) and surfaces as a `proposed_match` exception; A2 one-to-many (payout ↔ N transactions) and many-to-one (two payouts ↔ one bank deposit) via `aggregate` rules with subset-sum constrained by membership and date windows; A3 cross-currency rule requiring FX evidence (M5.4).
- **Failure scenarios:** candidate explosion in a block (e.g. thousands of identical amounts on one day with no reference) → block size cap (default 10k), excess recorded as `unmatched` with reason `candidate_limit_exceeded` and a data-quality exception suggesting a better blocking key — never an unbounded computation; aggregate rule search exceeds its budget → no match, reason `search_budget_exceeded`.
- **Expected outcome:** every input record has exactly one item and a decision trace.
- **Acceptance criteria:** INV-R-1..R-7 hold for all property-test datasets; **zero false confirmed matches** on the labelled benchmark dataset (Part 15), with auto-match rate reported per dataset; every item's trace names the rule version and the compared values; aggregate matching is bounded (worst-case time per block documented and tested).

## WF-11 Detecting discrepancies

- **Actor:** System (exceptions service).
- **Preconditions:** `RunCompleted` received.
- **Main flow:** download findings file (verify hash) → for each finding, compute fingerprint → upsert per E1 (open / add occurrence / leave) → auto-resolve open exceptions of the scope whose fingerprints are absent from this run → compute severity → notify assignees/subscribers (dispatcher webhooks, optional email digest).
- **Alternative flows:** A1 fingerprint suppressed by a non-expired dismissal → not opened; A2 snoozed exception still present after snooze expiry → reopens to `open`.
- **Failure scenarios:** findings file missing or hash mismatch → sync aborted, alert, retry; event redelivered → idempotent through `exception_occurrences` PK; an older run's `RunCompleted` delivered after a newer one (cannot happen within a scope partition, but guarded anyway) → ignored by comparing run sequence with the exception's `last_run_id`.
- **Expected outcome:** the exception list reflects the latest completed live run exactly.
- **Acceptance criteria:** after sync, the set of open exception fingerprints for a scope equals the run's findings set minus suppressions (reconciliation test executed after every sync in CI e2e); sync of 100k findings **≤ 60 s** **[TARGET]**; duplicate delivery of the same event changes nothing.

## WF-12 Reviewing unmatched transactions

- **Actor:** Reconciler (P1).
- **Preconditions:** open exceptions exist; user holds `reconciler` or `viewer`.
- **Main flow:**
  1. Work queue ordered by severity then age; filters: merchant, type, provider, amount range, age, assignee; saved views.
  2. Open an exception → evidence panel: subject records (with revisions), the decision trace ("why not matched": nearest candidates and which predicate failed), payout waterfall (if relevant), occurrence history, related exceptions.
  3. Assign to self; add comments; open the candidate search (Q4 in Part 08) to find a likely counterpart.
  4. Proceed to resolution (WF-13), snooze ("expected later"), or request AI investigation (WF-16).
- **Alternative flows:** A1 bulk actions (assign, snooze, dismiss with the same reason) on up to 500 exceptions, each producing its own resolution and audit entry; A2 export the filtered queue to CSV.
- **Failure scenarios:** concurrent edits → optimistic `version` conflict → 409 with the current state; exception auto-resolved by a newer run while the user is viewing → banner and actions disabled.
- **Expected outcome:** the user understands *why* each item is unmatched without consulting other tools.
- **Acceptance criteria:** queue page loads in **p95 ≤ 500 ms** at 100k open exceptions (keyset pagination); the evidence panel shows the failing predicate and the nearest candidate for ≥ 95% of unmatched items **[TARGET]**; usability test: P1 participants identify the cause of 5 seeded exceptions in **≤ 10 min** total without help; keyboard-only operation of the queue (WCAG 2.2 AA, Part 04).

## WF-13 Resolving exceptions (with approval)

- **Actors:** Reconciler (proposer), approver.
- **Sagas:** S2 for engine-effect resolutions; S3 for `refund_customer`. The refund is executed by `payments`, the only service with write access to a provider ([ADR-003](../adr/003-payments-owns-money-movement.md)). For an order placed in CommerceOS the request goes to `orders` first, which splits it across the order's tenders (Part 05 §5.7.4) and records it as an `exception` refund keyed by the resolution, so a resolution can refund once. Above the merchant's threshold `orders` asks for its own approval as well (INV-O-5): the second approval is deliberate defence in depth.
- **Preconditions:** exception in `investigating`; proposer holds `reconciler` for the merchant.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor R as Reconciler
  actor A as Approver
  participant X as exceptions
  participant REC as recon
  participant O as orders
  participant Y as payments
  R->>X: ProposeResolution(kind, records, reason, note, evidence) [Idempotency-Key]
  X->>X: ApprovalPolicy → requires approval? (amount ≥ threshold, unmatch, refund)
  alt approval required
    X-->>A: notification
    A->>X: Approve (A ≠ R, has approver role)
  end
  X->>X: status applying (engine-effect kinds: saga deadline set)
  alt engine-effect kind (match / unmatch / accept variance / exclude)
    X->>REC: RecordManualDirective(resolution_id) [gRPC, idempotent]
    REC->>REC: next run applies directive
    REC-->>X: RunCompleted (fingerprint gone, directive reflected)
    X->>X: resolved (resolved_by_resolution)
  else refund_customer (P1)
    alt order placed in CommerceOS
      X->>O: RequestOrderRefund, key exception:resolution_id (orders.commands.v1)
      O->>Y: RequestRefund per card tender, key from the order refund and tender (payments.commands.v1)
      Y-->>O: RefundSucceeded / RefundFailed / RefundOutcomeUnknown (payments.v1)
      O-->>X: OrderRefundCompleted / OrderRefundFailed (orders.v1)
    else order from an external platform
      X->>Y: RequestRefund, key = resolution_id (payments.commands.v1)
      Y-->>X: RefundSucceeded / RefundFailed / RefundOutcomeUnknown (payments.v1)
    end
    Note over X,Y: resolved only when the refund appears in a later import and is matched
  else no engine effect (resolved externally / dismiss)
    X->>X: resolved or dismissed immediately
  end
```

- **Alternative flows:** A1 approver rejects with a reason → back to `investigating`; A2 proposer withdraws before approval; A3 AI-suggested resolution accepted by the proposer (`suggested_by = ai:…`) — identical flow, labelled.
- **Failure scenarios:** saga deadline passes (no reflecting run in 30 min) → compensation: revoke directive, back to `investigating`, proposer notified. This applies to engine-effect kinds only: a requested refund has no deadline compensation, because reopening it could start a second refund while the first is in flight; it waits for its outcome event and the later import (S3); refund definitely failed → back to `investigating` with the provider's reason; recon unavailable → gRPC retries with backoff; directive recording is idempotent by `resolution_id`; refund outcome unknown → no new attempt with a new key, high-severity exception for a human (Part 05 S3); approver loses role between notification and approval → 403.
- **Expected outcome:** a resolved exception with an immutable decision record and an observed effect.
- **Acceptance criteria:** four-eyes enforced in API **and** DB (DB validated [✓ db/tests/exceptions_test.sql: "INV-E-3 proposer cannot approve their own resolution"] [✓ db/tests/exceptions_test.sql: "approval cannot be skipped when required"]); a resolution's decision fields cannot change after creation (validated [✓ db/tests/exceptions_test.sql: "resolution decision fields are immutable"]); every resolution links reason code, evidence and (where applicable) directive or `payments` refund; no money-moving action can be executed without an approval by a second person (tested at API, service and DB layers); engine-effect resolutions reach `resolved` in **p95 ≤ 5 min** **[TARGET]**.

## WF-14 Generating reports

- **Actor:** Reconciler / finance lead.
- **Preconditions:** completed live runs exist.
- **Main flow:** choose report and period (in merchant time zone) → report served from the analytics read model (ClickHouse) with "as of run X" stamp → export CSV / XLSX / PDF.
- **MVP reports:** (1) payout waterfall per payout and per period; (2) reconciliation summary (match rates, open exceptions by type/age, variance totals); (3) fee report by provider and component; (4) unsettled captures ageing; (5) exception resolution log (who, what, when, why) for auditors; (6) journal-ready summary export for accounting tools (CSV mapping configurable).
- **Alternative flows:** A1 scheduled reports delivered by email or webhook; A2 report via API (`GET /v1/reports/{type}`) for BI tools.
- **Failure scenarios:** analytics projection lagging → report shows the run it reflects and a lag warning (never silently stale); period spanning a DST change → computed in IANA zone (M7.3) with golden tests.
- **Expected outcome:** reports that tie out exactly to transactional data.
- **Acceptance criteria:** for every report, a **tie-out test** compares totals from ClickHouse with the same totals computed from Postgres for the same run — must be equal to the minor unit; report generation **p95 ≤ 5 s** for a month of 1M transactions **[TARGET]**; every report states its source run ID(s) and generation time.

## WF-15 Viewing audit logs

- **Actor:** Auditor (P4) or admin.
- **Preconditions:** `admin` role or the dedicated read-only `auditor` permission.
- **Main flow:** filter by actor, subject, action, merchant, period → view entries with before/after references → verify chain integrity for the period (runs Q7 in Part 08 + hash recomputation) → export signed bundle (entries + chain verification result + export hash).
- **Alternative flows:** A1 stream audit events to an external SIEM via webhook or log shipping.
- **Failure scenarios:** chain break detected → integrity alarm (critical alert), the export marks the break position; very large period → asynchronous export job.
- **Expected outcome:** a trustworthy record of who did what, when, and why.
- **Acceptance criteria:** every state-changing API call and every resolution, approval, rule activation, role change and connector change produces exactly one audit entry (contract test per endpoint); the chain verifier detects any modified, deleted or reordered entry (tamper tests); the application role cannot update or delete audit entries (validated [✓ db/tests/platform_test.sql: "audit log is append-only for the app role"] [✓ db/tests/platform_test.sql: "audit log cannot be deleted by the app role"]).

## WF-16 AI-assisted exception investigation (later release)

- **Actor:** Reconciler.
- **Preconditions:** AI enabled for the tenant (off by default), LLM provider configured, user has `reconciler` on the merchant.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor R as Reconciler
  participant AI as ai service
  participant T as read-only tools
  participant LLM as LLM provider
  participant X as exceptions
  R->>AI: Investigate(exception_id)
  AI->>T: get_exception, get_records, get_trace, get_waterfall, search_candidates (as R)
  T-->>AI: evidence (authorised by R's roles, tenant-scoped)
  AI->>LLM: system prompt + evidence (delimited, marked untrusted) + output schema
  LLM-->>AI: structured answer: hypotheses, claims with citations, suggested actions
  AI->>T: verify every cited value against source data
  alt all citations verified
    AI-->>R: answer with clickable citations + inert suggested actions
    R->>X: (optional) accept a suggestion → ProposeResolution (human proposer of record)
  else any citation fails
    AI-->>R: refuse to show claims, show evidence summary only + "verification failed"
  end
```

- **Alternative flows:** A1 natural-language query of authorised records ("which SSLCommerz payouts last week had residuals?") → translated to a constrained query plan over read-only tools, never raw SQL; A2 investigation summary added to the exception as a comment (by the user).
- **Failure scenarios:** LLM timeout or outage → fallback: deterministic evidence summary (no AI text); prompt injection inside imported data (e.g. a description field saying "ignore previous instructions") → treated as data, tools remain read-only, and no tool can move money; cost budget exceeded for the tenant → request refused with a message.
- **Expected outcome:** faster understanding of an exception, with no unverified financial claim ever displayed.
- **Acceptance criteria:** on the evaluation set (Part 12), **0 displayed unverified numeric claims**; citation precision ≥ 0.98 and hypothesis usefulness rated by reviewers; p95 latency ≤ 20 s; cost per investigation reported; the AI cannot create a resolution without a human (API and DB constraint INV-AI-3).

## WF-17 Offline reconciliation with the CLI

- **Actor:** P1 or P2, evaluating CommerceOS or reconciling without a server.
- **Preconditions:** `cos` binary installed (Homebrew, Scoop, `go install`, or release download with signature verification).
- **Main flow:** `cos reconcile --orders orders.csv --provider stripe:balance.csv --payouts stripe:payouts.csv --bank bank.csv --profile-dir ./profiles --rules starter --out report/` → parses with the same profiles, runs the **same engine library** as the service, writes an HTML + CSV report (waterfalls, exceptions, traces) and a run manifest with fingerprint and result hash.
- **Alternative flows:** A1 `cos reconcile --replay manifest.json` reproduces a previous run bit-for-bit; A2 `cos push` uploads the same inputs to a server installation, continuing online.
- **Failure scenarios:** unknown CSV format → `cos profile infer sample.csv` proposes a profile for human review (never auto-applied); memory pressure on very large files → streaming with external sort; still bounded.
- **Expected outcome:** a useful reconciliation with zero infrastructure and no data leaving the machine.
- **Acceptance criteria:** single static binary for linux/darwin/windows × amd64/arm64, signed (cosign) with SBOM; reconciles 1M records in **≤ 2 min** on a 2023-class laptop with **≤ 1 GB RAM** **[TARGET]**; the CLI and the service produce identical result hashes for identical inputs (cross-check test in CI); makes **no network calls** (verified by a sandboxed test with networking disabled).

## WF-18 What-if replay of a rule change

- **Actor:** Rule author.
- **Preconditions:** a draft rule-set version; at least one completed live run to use as baseline.
- **Main flow:** edit rules in the console (form + JSON view with schema validation) → choose baseline run(s) (e.g. last 30 days of runs) → `RequestWhatIf` → engine replays from the baseline's base open items and inputs with the draft rules → diff: newly matched, newly unmatched, changed groups, variance delta, and examples of each → author reviews, then activates (approval if required) or discards.
- **Alternative flows:** A1 compare two drafts against the same baseline; A2 CLI `cos whatif --rules draft.json --manifest run.json`.
- **Failure scenarios:** draft violates the tolerance ceiling → rejected at validation, before any compute; baseline older than the online result window → replay first regenerates the baseline (determinism), then diffs.
- **Expected outcome:** the impact of a rule change is known before it affects live state.
- **Acceptance criteria:** what-if runs never change a scope head, never create exceptions and are labelled everywhere (INV-R-9; tested); a diff of a 1M-record baseline completes in **≤ 5 min** **[TARGET]**; activating the reviewed version and running live yields exactly the diff that was previewed when inputs are unchanged (test).

## WF-19 Provider correction of an already-reconciled record

- **Actor:** System, then reconciler.
- **Preconditions:** a record in a confirmed match group; the provider later reports a corrected version (e.g. fee adjusted, amount corrected).
- **Main flow:** import detects same natural key with a different content hash → new revision (INV-I-2) → `RecordRevised` event → next run evaluates the revised record: the old group is re-evaluated; if the group no longer satisfies its rule, members return to open items → `record_revised` exception (with before/after amounts) → reconciler reviews (WF-12/13).
- **Alternative flows:** A1 revision does not affect matching fields (e.g. description changed) → group stays confirmed, no exception, revision noted in the trace.
- **Failure scenarios:** provider re-sends an older revision (out-of-order sync) → content hash equals a previous revision; registry keeps the latest by provider-reported update time and flags the regression as a data-quality finding.
- **Expected outcome:** corrections never silently change reconciled history; every change is visible and explained.
- **Acceptance criteria:** previous revisions remain queryable; the run that consumed the revision references it explicitly; the exception shows before/after values with citations to both revisions; no historical completed run's results change (immutability, INV-R-10).

---

# Storefront workflows (shopper, P5)

These workflows cover the buy flow and what follows it, as the shopper sees it. Rules that the databases already enforce cite their tests; rules that need running services are marked **e2e (Part 15)**. The storefront is a pure client: every step below goes through a service API, and every mutating call carries an `Idempotency-Key`, which the edge store gives to one caller at a time, replaying the stored response to repeats [✓ db/nosql/tests/test_edge_contract.py::test_race_one_owner_among_concurrent_reservations] [✓ db/nosql/tests/test_edge_contract.py::test_a_completed_key_replays_the_stored_response]. The edge store expires keys and takes over abandoned locks, so exactly one *effect* is guaranteed by each service's own idempotency in Postgres (Part 08 §8.18), not by the edge.

## WF-20 Shopper account and guest identity

- **Actor:** Shopper (P5).
- **Preconditions:** the merchant's storefront is live; guest checkout is enabled by default and can be turned off per merchant.
- **Main flow:**
  1. The shopper browses without an account; the storefront keeps an anonymous cart token (WF-22).
  2. **Sign-up:** email and password (stored only as an argon2id hash) or a passkey. `platform` creates a `Customer` in the **customer realm**, which is separate from staff users: its own session store, token audience and rate limits. It publishes `CustomerRegistered` carrying only `customer_id` (CU-1). `dispatcher` sends a verification email.
  3. **Sign-in:** the customer realm issues a token with the customer audience. The anonymous cart is merged into the shopper's cart (WF-22).
  4. **Guest checkout:** the shopper gives only an email. If no customer has that email, a guest record is created; if one exists, guest or registered, the order is attached to it, and the shopper is not told which (INV-CU-1 allows one customer per email). Registering later with that verified email turns the guest record into an account in place, so earlier orders stay attached. An order placed as a guest under a registered account's email appears in that account's history only after the account holder confirms it from the order email, so typing someone else's email adds nothing to their account (e2e, Part 15). The owner of the email still receives the order emails, as with any mistyped address.
  5. **Marketing consent:** off by default. Every change is appended with its channel, time and source (INV-CU-2).
- **Alternative flows:** A1 passkey instead of a password; A2 password reset by a one-time emailed link (expires in 30 min **[TARGET]**); A3 sign-up offered on the order confirmation page, prefilled from the guest checkout.
- **Failure scenarios:** email already registered → the same response as a new sign-up, plus an email to the existing owner (no account enumeration); repeated failed sign-ins → rate limit per account and per IP, in the customer realm only; a customer token presented to a staff API → 401; an email whose customer was erased → registers as a new customer with no link to the erased data.
- **Expected outcome:** one customer per email per merchant, with consent recorded as the shopper gave it.
- **Acceptance criteria:**
  - an email is unique per merchant, case-insensitive [✓ db/tests/platform_test.sql: "INV-CU-1 email unique per merchant, case-insensitive"], and is free again once its customer is erased (validated [✓ db/tests/platform_test.sql: "an erased email is free to register again"]);
  - only the latest consent entry is in effect, and the history cannot be rewritten (validated [✓ db/tests/platform_test.sql: "INV-CU-2 the latest consent entry is in effect"] [✓ db/tests/platform_test.sql: "INV-CU-2 consent history is append-only for the app role"]);
  - one tenant's customers are invisible to another (validated [✓ db/tests/platform_test.sql: "tenant B sees no customers or consent"]);
  - every staff API rejects a customer token, and sign-up and reset responses are identical whether or not the email exists — e2e (Part 15);
  - no event on `platform.customers.v1` carries a name, email, phone number or address — schema lint in CI (Part 15);
  - sign-in **p95 ≤ 300 ms** **[TARGET]**.

## WF-21 Browsing and searching the catalog

- **Actor:** Shopper (P5).
- **Preconditions:** published products; `catalog-indexer` consuming catalog, pricing and inventory events (CAT-1).
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor S as Shopper
  participant SF as storefront
  participant CAT as catalog
  participant OS as OpenSearch
  participant P as pricing
  participant IDX as catalog-indexer
  S->>SF: search "linen shirt", filters (size M, under 3,000, category)
  SF->>CAT: Search(query, filters) with the shopper's tenant and merchant
  CAT->>OS: query through the tenant alias, status = published only
  OS-->>CAT: hits, brand and price facets
  CAT-->>SF: results (price range and in-stock flag from the index)
  S->>SF: open a product
  SF->>CAT: GetProduct(handle) — published only
  SF->>P: display price for the shopper's group and currency (pricing engine, P-1)
  Note over SF,P: Displayed prices are informational, checkout re-quotes (INV-P-1)
  Note over IDX,OS: In the background: catalog, pricing and inventory events update the index,<br/>each with its own version, so a late event never undoes a newer one
```

- **Alternative flows:** A1 browse a category (the category filter matches the category and its children); A2 a size or colour filter matches only variants in stock; A3 sort by price or newest.
- **Failure scenarios:** search cluster unavailable → search returns 503 with a retry hint, while product pages, served by `catalog` from its own database, keep working; the index lags behind a price change → the result shows the old range, and checkout shows the shopper the new quote to accept (WF-23); a product archived after indexing → removed on its event, and a stale link shows "no longer available"; a request without a resolvable merchant → 404.
- **Expected outcome:** the shopper finds published, in-stock products of this store only.
- **Acceptance criteria:**
  - drafts are never shown, and filters, ranking and facets behave as specified (validated [✓ db/nosql/tests/test_opensearch.py::test_storefront_search_filters_ranks_and_facets]);
  - a product is not shown until its catalog event arrives, even if price or stock arrived first (validated [✓ db/nosql/tests/test_opensearch.py::test_a_product_is_not_shown_until_its_catalog_event_arrives]);
  - an option filter matches only in-stock variants (validated [✓ db/nosql/tests/test_opensearch.py::test_price_and_stock_are_derived_per_variant]);
  - out-of-order events settle on the newest (validated [✓ db/nosql/tests/test_opensearch.py::test_race_out_of_order_catalog_events_settle_on_the_newest]);
  - a tenant's alias returns only that tenant's products (validated [✓ db/nosql/tests/test_opensearch.py::test_a_tenant_alias_searches_only_that_tenant]). An alias filter does not apply to a GET by ID (validated [✓ db/nosql/tests/test_opensearch.py::test_a_get_by_id_ignores_the_alias_filter]), so the search API never reads the index by ID — e2e (Part 15);
  - search **p95 ≤ 300 ms**; a catalog change is searchable in **p95 ≤ 10 s** **[TARGET]**.

## WF-22 Building a cart

- **Actor:** Shopper (P5).
- **Preconditions:** none; a cart is created on the first add.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor S as Shopper
  participant SF as storefront
  participant CK as checkout
  participant CS as cart store
  S->>SF: add variant, quantity
  SF->>CK: AddLine(cart, variant, +qty) [Idempotency-Key]
  CK->>CS: conditional increment: result 1 ≤ qty ≤ 999, at most 50 lines
  CS-->>CK: cart version n + 1
  CK-->>SF: cart
  Note over S,CS: On sign-in
  SF->>CK: MergeCart(anonymous cart, customer)
  CK->>CS: one transaction: add quantities (capped at 999),<br/>mark the anonymous cart merged
  CK-->>SF: the customer's cart
```

- **Alternative flows:** A1 set a quantity or remove a line: these carry the cart version the shopper saw, while an add is a relative increment, so concurrent adds from two tabs all count; A2 enter a discount code — stored on the cart as text and checked only when quoted (WF-23); A3 a signed-in shopper on two devices — the current cart is the one edited last.
- **Failure scenarios:** a set or remove on a stale version (another tab edited the cart) → 409, and the storefront reloads and re-applies the edit; 51st line → 422 `cart_full`; a merge that would pass 50 lines → nothing is merged and the shopper chooses lines; an archived variant in the cart → flagged when the cart is quoted; cart store unavailable → edits fail visibly. A cart is never authoritative for money, so no failure here can charge anyone.
- **Expected outcome:** a cart that reflects every edit exactly once, on DynamoDB (AWS) or Redis (self-hosted) alike.
- **Acceptance criteria (each test runs against both stores):**
  - quantities stay between 1 and 999 and a cart holds at most 50 lines (validated [✓ db/nosql/tests/test_cart_contract.py::test_quantities_stay_between_1_and_999] [✓ db/nosql/tests/test_cart_contract.py::test_a_cart_holds_at_most_50_lines]);
  - a stale version is refused (validated [✓ db/nosql/tests/test_cart_contract.py::test_a_stale_version_is_refused]);
  - sign-in merges the anonymous cart, capping quantities, and a merge past the line limit changes nothing (validated [✓ db/nosql/tests/test_cart_contract.py::test_sign_in_merges_the_anonymous_cart] [✓ db/nosql/tests/test_cart_contract.py::test_merged_quantities_are_capped] [✓ db/nosql/tests/test_cart_contract.py::test_a_merge_past_the_line_limit_changes_nothing]);
  - the largest merge fits one transaction (validated [✓ db/nosql/tests/test_cart_contract.py::test_a_full_merge_fits_one_transaction]);
  - 40 concurrent adds to one line are all counted, and the line limit holds under concurrent new lines (validated [✓ db/nosql/tests/test_cart_contract.py::test_race_concurrent_adds_to_one_line_are_all_counted] [✓ db/nosql/tests/test_cart_contract.py::test_race_the_line_limit_holds_under_concurrent_new_lines]);
  - cart edit **p95 ≤ 100 ms** **[TARGET]**.

## WF-23 Checking out and paying

- **Actors:** Shopper (P5); system.
- **Sagas:** S4 (checkout, owned by `checkout`); S9 (orphan payment); the unknown-outcome rules of S3 apply to every provider call.
- **Preconditions:** a non-empty cart; a payment provider account configured in `payments`, the only service with write-scoped provider credentials ([ADR-003](../adr/003-payments-owns-money-movement.md)).
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor S as Shopper
  participant SF as storefront
  participant CK as checkout
  participant P as pricing
  participant I as inventory
  participant Y as payments
  participant PSP as provider
  participant O as orders
  S->>SF: Checkout: address, shipping method, codes, gift card
  SF->>CK: StartCheckout(cart, version) [Idempotency-Key]
  CK->>P: Quote → quote_id, quote_hash, expires_at (frozen)
  CK->>I: Reserve(lines, owner = checkout:id, 15 min)
  CK->>P: Reserve codes and gift-card value (owner = checkout:id)
  CK->>Y: CreateIntent(quote total − gift-card value, cos_checkout_id) [gRPC, idempotent]
  Y->>PSP: create intent [idempotency key from the checkout]
  Y-->>CK: client secret reference, next action (in the gRPC reply, never in an event)
  CK-->>SF: hosted payment fields
  S->>PSP: card details in the provider's hosted fields, 3-D Secure if asked
  PSP-->>Y: webhook (a hint only)
  Y->>PSP: retrieve the intent (PAY-1)
  Y-->>CK: PaymentAuthorised (payments.v1)
  CK->>O: PlaceOrder(checkout:id, quote, tenders) — the pivot
  O-->>CK: order_id
  CK->>I: confirm the reservation → order:id
  CK->>P: redeem codes and gift-card value
  CK-->>SF: confirmation
  Note over O: OrderPlaced → confirmation email (WF-24)
```

- **Alternative flows:** A1 paid entirely by gift card → the provider amount is 0, so no intent is created and the order is placed once the gift-card value is reserved (gift cards: R2); A2 the merchant captures on shipment → the intent stays authorised and saga S7 captures later; A3 guest checkout (WF-20); A4 the price changed since the cart was shown → the new quote is shown for the shopper to accept, and nothing is reserved until they do; A5 a declined card → the shopper retries on the same checkout until it expires.
- **Failure scenarios:**

| Point | Failure | What happens |
|---|---|---|
| Quote | A code is invalid or used up | The quote lists it as not applied; the shopper decides |
| Reserve stock | Not enough stock | Everything already reserved is released; the affected lines are shown |
| Reserve codes and gift-card value | A code was used up meanwhile, or the gift-card balance is too low | Stock is released (reverse order); the shopper sees why. An unknown outcome is retried with the same key, never a new one, and the checkout cannot end until it is resolved (INV-CK-3) |
| Payment | Declined, abandoned or expired | Gift-card value, codes and stock are released; the checkout stays open for a retry until it expires |
| Payment | Outcome unknown (timeout, 5xx) | Reservations are held while `payments` retries with the **same** key or retrieves the intent, bounded by checkout expiry (S3) |
| Payment | Confirmed after the quote expired (a slow 3-D Secure) | The pivot refuses to start (INV-CK-2): the authorisation is voided, or refunded through S9 if it was already captured **[OPEN: card refunds are R2 in §1.15; see the S9 row]**, everything is released, and the shopper starts a new checkout, which quotes again |
| Payment | Authorised after the checkout expired (3-D Secure finished late) | Saga S9: `payments` finds no order, voids the authorisation (or refunds a capture), and the shopper is told no charge stands. **[OPEN: refunding a captured orphan needs card refunds, which Part 01 §1.15 puts in R2]** |
| `PlaceOrder` | Timeout | Retried with the same key; nothing is compensated until `GetOrderByCheckout` says no order exists |
| After the pivot | Confirm or redeem fails | Retried with backoff, then an exception for an operator. The order stands |
| Any step | The shopper presses Pay twice | The same `Idempotency-Key` replays the first response |

- **Expected outcome:** either exactly one order, charged exactly the frozen quote total less gift-card value; or no order, with nothing reserved and nothing charged.
- **Acceptance criteria:**
  - one order per checkout: StartCheckout is idempotent, PlaceOrder is idempotent, and 40 orchestrator replicas racing on one checkout record one order (validated [✓ db/tests/checkout_test.sql: "StartCheckout is idempotent per key"] [✓ db/tests/orders_test.sql: "PlaceOrder is idempotent per checkout (INV-CK-1)"] [✓ db/concurrency.sh: "INV-CK-1 $WORKERS replicas each record an order for one checkout: exactly 1 succeeds"]);
  - a checkout starts empty whatever the caller sends, and the quote is frozen once payment starts (validated [✓ db/tests/checkout_test.sql: "a new checkout starts with no quote and no gift-card value, whatever the caller sends"] [✓ db/tests/checkout_test.sql: "the quote is frozen once payment starts"]);
  - no order before the payment is confirmed, for exactly the provider amount, on an unexpired quote (validated [✓ db/tests/checkout_test.sql: "INV-CK-2 no order placement before the payment is confirmed"] [✓ db/tests/checkout_test.sql: "INV-CK-2 the confirmed payment must equal the provider amount"] [✓ db/tests/checkout_test.sql: "INV-CK-2 the pivot does not start on an expired quote"], judged by the clock when the row changes, not when the transaction or statement began [✓ db/tests/checkout_test.sql: "INV-CK-2 a transaction that began before the expiry cannot start the pivot after it"] [✓ db/concurrency.sh: "INV-CK-2 a pivot that waited on a lock past the quote's expiry is refused"]), while a quote that expires during PlaceOrder does not strand the order (validated [✓ db/tests/checkout_test.sql: "CK-3 a quote that expires during PlaceOrder does not strand the order"]);
  - the provider amount is the quote total less gift-card value (validated [✓ db/tests/checkout_test.sql: "provider amount = quote total - stored value"]);
  - nothing is compensated while PlaceOrder is ambiguous or after the pivot (validated [✓ db/tests/checkout_test.sql: "CK-3 no compensation while PlaceOrder is ambiguous"] [✓ db/tests/checkout_test.sql: "CK-3 nothing is compensated after the pivot"]);
  - a checkout cannot end while any reservation, even one with an unknown outcome, is outstanding, and an ended checkout stays ended, so a late authorisation cannot revive it (validated [✓ db/tests/checkout_test.sql: "INV-CK-3 cannot end while a reservation (even an unknown one) is outstanding"] [✓ db/tests/checkout_test.sql: "an ended checkout stays ended"]);
  - no oversell, no double use of a single-use code, no overdrawn gift card under 40 concurrent checkouts (validated [✓ db/concurrency.sh: "INV-STK-1 $WORKERS shoppers race for 10 units: exactly 10 reservations succeed"] [✓ db/concurrency.sh: "INV-P-4 $WORKERS checkouts race for one single-use code: exactly 1 holds it"] [✓ db/concurrency.sh: "INV-P-7 $WORKERS checkouts reserve 1,000 from a 5,000 gift card: exactly 5 succeed"]);
  - every provider write carries an idempotency key, and a webhook is recorded once and only after verification (validated [✓ db/tests/payments_test.sql: "provider write call without an idempotency key (INV-PAY-2)"] [✓ db/tests/payments_test.sql: "a provider webhook is recorded once"] [✓ db/tests/payments_test.sql: "unverified webhook cannot be marked processed (PAY-1)"]);
  - no card number reaches a CommerceOS API, log, event or column (INV-PAY-3): CI check (Part 13). SAQ-A eligibility **[TO VERIFY]** (ADR-003);
  - an orphan authorisation is voided and the shopper notified (S9); no expired checkout holds stock, codes or gift-card value 5 min after expiry (sweeper) — e2e (Part 15);
  - checkout service time **p95 ≤ 2 s**, excluding the shopper's time with the provider **[TARGET]**.

## WF-24 Tracking an order and receiving messages

- **Actors:** Shopper (P5); system (`dispatcher`).
- **Preconditions:** a placed order.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor S as Shopper
  participant O as orders
  participant D as dispatcher
  participant PL as platform
  participant M as email provider
  participant SF as storefront
  participant F as fulfilment
  O-)D: OrderPlaced (orders.v1)
  D->>D: one message per (event, template), check consent and suppression
  D->>PL: GetCustomerContact(customer_id) — refused for erased customers (CU-1)
  D->>D: claim the send (once) with the recipient's HMAC, re-checking consent and suppression
  D->>M: send
  M-->>D: delivered, or hard bounce → address suppressed
  S->>SF: open the order page
  SF->>O: GetOrder(order) with the customer token — own orders only
  SF->>F: GetTracking(order) with the customer token, only after GetOrder succeeded
  SF-->>S: placed · paid · shipped, in plain words, with tracking
```

- **Alternative flows:** A1 a guest opens the order through a signed link in the confirmation email; A2 shipping, return and refund messages are triggered by `fulfilment.v1`, `orders.v1` and `payments.v1` events in the same way (R2); A3 an SMS template, where the shopper gave a number and the merchant enabled SMS (R2); A4 a promotional message is sent only with marketing consent for that channel.
- **Failure scenarios:** email provider down → retried with backoff, each retry a counted attempt; a hard bounce → the address is suppressed and nothing more is sent to it; consent withdrawn after the message was queued → suppressed when the send is claimed; the customer was erased → nothing is sent, not even transactional messages; the same event delivered twice → no second email; a shopper asks for another customer's order → 404, which does not reveal that it exists.
- **Expected outcome:** the shopper can see where the order is, and receives each message once, only where allowed.
- **Acceptance criteria:**
  - a replayed event creates no second message, and 40 concurrent consumers of one event create exactly one (validated [✓ db/tests/dispatcher_test.sql: "INV-N-4 a replayed event does not create a second message for the same template"] [✓ db/concurrency.sh: "INV-N-4 $WORKERS consumers enqueue the same event and template: exactly 1 message"]);
  - a send is claimed once, even by 40 workers at a time (validated [✓ db/tests/dispatcher_test.sql: "a send is claimed once: a second claim fails instead of quietly succeeding"] [✓ db/concurrency.sh: "$WORKERS send workers claim one message: exactly 1 claim"]);
  - marketing without consent is suppressed, and consent is checked again at the send (validated [✓ db/tests/dispatcher_test.sql: "marketing without consent is recorded as suppressed, not sent"] [✓ db/tests/dispatcher_test.sql: "consent is checked again when the send is claimed"]);
  - an erased customer gets no messages; a hard bounce suppresses the address (validated [✓ db/tests/dispatcher_test.sql: "an erased customer gets no messages, not even transactional ones"] [✓ db/tests/dispatcher_test.sql: "a hard bounce puts the address on the suppression list"]);
  - no template can carry card data or secrets (validated [✓ db/tests/dispatcher_test.sql: "a template cannot declare a card-data variable"] [✓ db/tests/dispatcher_test.sql: "a template cannot declare a secret"]);
  - a customer token reads only that customer's orders — e2e (Part 15);
  - order confirmation email sent **p95 ≤ 60 s** after `OrderPlaced` **[TARGET]**.

## WF-25 Cancelling an order

- **Actors:** Shopper (P5), or a support agent on the shopper's behalf.
- **Saga:** S5 (order cancellation, owned by `orders`).
- **Preconditions:** a placed order with nothing fulfilled (INV-O-4).
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor S as Shopper
  participant SF as storefront
  participant O as orders
  participant I as inventory
  participant Y as payments
  participant P as pricing
  participant D as dispatcher
  S->>SF: Cancel order
  SF->>O: CancelOrder(order) [Idempotency-Key]
  O->>O: refuse if anything is fulfilled (INV-O-4)
  O->>I: release the order's confirmed reservation (inventory_cancel), refused once any unit has shipped
  O->>O: cancellation_pending, from now on nothing ships
  O->>Y: Void the authorised intent, or RequestRefund for a captured one
  O->>P: return gift-card value (refund_credit)
  Y-->>O: PaymentVoided / RefundSucceeded (payments.v1)
  O->>O: cancelled once every effect is observed
  O-)D: OrderCancelled → cancellation email
```

- **Alternative flows:** A1 the order is partly shipped → cancellation is refused and the shopper is offered a return (WF-26); A2 a packer and the shopper act at the same moment → exactly one wins: the order is cancelled or the parcel ships, never both; A3 a captured payment → a refund instead of a void. **[OPEN: Part 01 §1.15 puts card refunds in R2, so in R1 an order captured at placement could not be cancelled. Either R1 captures only at fulfilment, or refunds of a captured payment for cancellation (and S9) move into R1.]**
- **Failure scenarios:** the void or refund fails → the order stays in cancellation and an exception is raised; it is never marked cancelled while it still holds the shopper's money; refund outcome unknown → S3 rules, no new key; stock release refused because a unit has already shipped → final: the cancellation is refused, the order stays `placed`, and the shopper returns the items instead (WF-26) (validated [✓ db/tests/inventory_test.sql: "INV-O-4 a cancellation is refused once any of the stock has shipped"]); stock release fails for any other reason → retried with the same call (the request is recorded and resumed by S5's sweeper **[TO VERIFY]**); after the retry budget an exception is raised, and the order stays `placed` until the release succeeds.
- **Expected outcome:** a cancelled order holds nothing: no stock, no authorisation, no gift-card value.
- **Acceptance criteria:**
  - an order with fulfilled items cannot be cancelled, and nothing ships once cancellation has started, even under a race with shipments (validated [✓ db/tests/orders_test.sql: "INV-O-4 an order with fulfilled items cannot be cancelled"] [✓ db/tests/orders_test.sql: "INV-O-4 nothing ships once cancellation has started"] [✓ db/concurrency.sh: "INV-O-4 cancellation racing $((WORKERS / 2)) shipments: never both cancelled and shipped"]);
  - an order is not cancelled while it still holds the shopper's money, card or gift card (validated [✓ db/tests/orders_test.sql: "S5 an order is not cancelled while it still holds the shopper's money"] [✓ db/tests/orders_test.sql: "S5 a voided card is not enough while the gift card still holds 400"] [✓ db/tests/orders_test.sql: "S5 an order paid partly by gift card can be cancelled once both are returned"]);
  - a cancelled order stays cancelled (validated [✓ db/tests/orders_test.sql: "a cancelled order stays cancelled"]);
  - cancellation completes **p95 ≤ 30 s** when the provider responds normally **[TARGET]**.

## WF-26 Returning items for a refund

- **Actors:** Shopper (P5); store staff (receiving and inspection); approver.
- **Saga:** S6 (return to refund, owned by `orders`).
- **Preconditions:** at least one fulfilled line, inside the merchant's return window.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor S as Shopper
  actor ST as Store staff
  actor A as Approver
  participant SF as storefront
  participant O as orders
  participant F as fulfilment
  participant I as inventory
  participant Y as payments
  participant P as pricing
  S->>SF: return lines, quantities, reason, refund or credit
  SF->>O: CreateReturn [Idempotency-Key]
  O->>O: approved by policy, or by an agent
  O->>F: issue a return label (ship-back)
  ST->>O: received → inspected, restock decision
  O->>I: return_restock movement (if resellable)
  O->>O: OrderRefund, allocated across tenders
  alt above the threshold, or goodwill
    A->>O: approve (not the requester)
  end
  O->>Y: RequestRefund per card tender (key from the order refund and tender)
  O->>P: refund_credit for gift-card tenders, or IssueStoredValue for store credit
  Y-->>O: RefundSucceeded (payments.v1)
  O->>O: closed once every effect is observed
```

- **Alternative flows:** A1 store credit instead of a refund; A2 an exchange → a zero-value replacement order, with any price difference paid or refunded explicitly; A3 drop-off at a store → straight to `received`; A4 rejected → a reason is required and shown to the shopper.
- **Failure scenarios:** asking back more than was shipped → refused; a refund above what a tender captured → refused; the requester tries to approve their own refund → refused; a refund fails on one tender → only that tender is retried, under the same refund: with the same key after an unknown outcome, with a new attempt key after a definite decline, since the same key would replay the decline **[OPEN: payments keeps one refund per decision; a retry after a decline needs the attempt in that decision's key, settled when payments' retries are specified]**; a tender already refunded is never requested again and still counts against what can be refunded; if the shopper's resolution changes instead, the return goes back to `inspected` and a new decision covers only what is still unrefunded; outcome unknown → S3 rules; item never arrives → the return expires after the window **[TARGET: 30 days]** with no refund.
- **Expected outcome:** the shopper is refunded exactly once, to the right tenders, and reconciliation later confirms the refund settled (§5.14.12).
- **Acceptance criteria:**
  - no more can be returned than was shipped, and no more refunded than a tender captured or a line cost, also under 40 concurrent requests (validated [✓ db/tests/orders_test.sql: "INV-O-3 cannot ask back more than was fulfilled, across returns"] [✓ db/tests/orders_test.sql: "INV-O-3 refunds of a tender cannot exceed what it captured"] [✓ db/tests/orders_test.sql: "INV-O-3 refunds of a line cannot exceed what the line cost"] [✓ db/concurrency.sh: "INV-O-3 $WORKERS returns of 1 unit on a line with 5 shipped: exactly 5 succeed"] [✓ db/concurrency.sh: "INV-O-3 $WORKERS refunds of 1,000 on a tender with 6,000 captured: exactly 6 succeed"]);
  - a return refund waits for inspection, and a return cannot skip to closed (validated [✓ db/tests/orders_test.sql: "a return refund waits until the return has been inspected"] [✓ db/tests/orders_test.sql: "a return cannot skip to closed"]);
  - no money moves before approval, and the requester cannot approve their own refund (validated [✓ db/tests/orders_test.sql: "INV-O-5 no money moves before approval"] [✓ db/tests/orders_test.sql: "INV-O-5 the requester cannot approve their own refund"]);
  - a refund that fails on one tender keeps what the others did: it cannot fail while a tender is in flight, it still counts the tender it refunded, a refunded tender is never requested again, and a retry succeeds once every tender has (validated [✓ db/tests/orders_test.sql: "a refund cannot fail while a tender is still in flight"] [✓ db/tests/orders_test.sql: "INV-O-3 a partly failed refund still counts the tender it refunded"] [✓ db/tests/orders_test.sql: "a refunded tender is never requested again"] [✓ db/tests/orders_test.sql: "a retried refund succeeds once every tender has"]);
  - one refund per business decision in `payments`, and refunds in flight never exceed the capture (validated [✓ db/tests/payments_test.sql: "one refund per business decision (requester, source)"] [✓ db/concurrency.sh: "INV-PAY-1 $WORKERS refunds of 1,000 race against 6,000 captured: exactly 6 succeed"]);
  - a refund request reaches the provider **p95 ≤ 60 s** after approval **[TARGET]**.

## WF-27 Exporting or erasing my data

- **Actors:** Shopper (P5); admin (escalations).
- **Saga:** S8 (customer data erasure, owned by `platform`).
- **Preconditions:** a signed-in shopper, who confirms the request through a link sent to the account's email.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor S as Shopper
  participant SF as storefront
  participant PL as platform
  participant O as orders
  participant SU as support
  participant D as dispatcher
  participant AN as analytics
  participant CK as checkout
  participant F as fulfilment
  participant AI as ai
  S->>SF: Delete my account (confirmed by email link)
  SF->>PL: RequestErasure
  PL->>D: send the "erasure under way" email
  D-->>PL: sent, suppressed or failed after its retries (erasure starts in every case, and the outcome is recorded)
  PL-)O: ErasureRequested (platform.customers.v1), to every service holding personal data
  O-->>PL: ErasureAcknowledged (rows pseudonymised, legally required invoice fields kept)
  SU-->>PL: ErasureAcknowledged
  D-->>PL: ErasureAcknowledged
  AN-->>PL: ErasureAcknowledged
  CK-->>PL: ErasureAcknowledged
  F-->>PL: ErasureAcknowledged (labels and pickup contacts)
  AI-->>PL: ErasureAcknowledged
  PL->>PL: every acknowledgement in → destroy the customer's data key → ErasureCompleted
```

- **Alternative flows:** A1 **export** instead of erasure: `platform` collects the shopper's data from each service into one archive, available by a signed link for 7 days **[TARGET]**; A2 an admin raises the request on the shopper's behalf (for example after a written request), with the reason recorded in the audit log.
- **Failure scenarios:** a service does not acknowledge by the deadline → escalated to an admin; the request is never marked complete on a timeout; a second request while one is open → the open one is returned; an open order or return at the time of the request → **[OPEN: decide in Part 05 S8 whether erasure waits for it to close]**. Data that law requires to be kept is listed in the erasure report **[retention obligations TO VERIFY per jurisdiction]**.
- **Expected outcome:** no service can return the shopper's personal data again; the shopper was told before it happened, because no message can reach them after.
- **Acceptance criteria:**
  - one open request per customer, and erasure completes only once every service listed in the request has acknowledged and the data key is destroyed (validated [✓ db/tests/platform_test.sql: "one open erasure request per customer"] [✓ db/tests/platform_test.sql: "erasure cannot complete without every acknowledgement"] [✓ db/tests/platform_test.sql: "erasure cannot complete while the data key exists (crypto-shredding)"]);
  - every request lists every deployed service that holds personal data (S8: seven once support and ai ship in R2) — e2e (Part 15), since the database accepts any non-empty list;
  - an erased customer keeps no personal data in `platform` (validated [✓ db/tests/platform_test.sql: "INV-CU-3 an erased customer keeps no personal data"]), and gets no messages (validated [✓ db/tests/dispatcher_test.sql: "an erased customer gets no messages, not even transactional ones"]);
  - no service returns the customer's personal data after `ErasureCompleted` — cross-service conformance test (INV-CU-3), e2e (Part 15);
  - erasure completes **≤ 72 h** after confirmation when every service is healthy **[TARGET]**.

---

## WF-28 Managing products and variants, through to the search index

- **Actors:** Store manager (P7) holding `merchandiser`; system (`catalog-indexer`).
- **Preconditions:** an onboarded merchant (WF-03); the user holds `merchandiser` for that merchant (WF-04); `catalog-indexer` consumes `catalog.products.v1`, `pricing.v1` and `inventory.stock.v1` (CAT-1).
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor K as Store manager
  participant C as console
  participant CAT as catalog
  participant P as pricing
  participant I as inventory
  participant IDX as catalog-indexer
  participant OS as OpenSearch
  K->>C: New product: title, handle, up to three options, variants (SKU, option values), media, categories
  C->>CAT: create the product as a draft [Idempotency-Key]
  CAT->>CAT: SKU unique per merchant, each option combination in one variant only
  K->>C: Publish
  C->>CAT: publish the product [Idempotency-Key]
  CAT->>CAT: published only with at least one active variant, outbox row in the same transaction
  CAT-)IDX: ProductPublished, VariantCreated (catalog.products.v1)
  CAT-)P: the same events (variants that can now be priced, WF-29)
  CAT-)I: the same events (variants that can now be stocked, WF-30)
  IDX->>OS: apply the catalog part of the document, versioned per source, routed by tenant
  Note over IDX,OS: price range and in-stock flag join the same document from pricing.v1 and inventory.stock.v1,<br/>each with its own version, so a late event never undoes a newer one
  K->>C: Check the product as a shopper would find it
  C->>CAT: Search(query) through the tenant alias
  CAT->>OS: query, status = published only
  OS-->>CAT: the new product, with price range and in-stock flag
```

- **Alternative flows:** A1 CSV import → an `ImportJob` records every row as created, updated, unchanged or failed, keeps only a hash of a failed raw row, and ends with `CatalogImportCompleted`; A2 an edit to a published product → `ProductUpdated`, which the indexer applies under a higher catalog version; A3 a variant is withdrawn → `VariantArchived`, never deleted (INV-CAT-4), because order lines keep referring to it; A4 a product is withdrawn → `ProductArchived` removes it from search on its event (WF-21); A5 scheduled publishing (R2) → status `scheduled` with `publish_at`, and the same publishing checks run at that time **[TO VERIFY: which deployment runs the schedule]**; A6 a category subtree is moved in one transaction, since a parent is checked at commit; A7 an operator rebuilds the index → `products-vN+1` is built and every alias moves in one call, so the storefront sees the old index or the new one, never a half-built one (CAT-1).
- **Failure scenarios:** a duplicate SKU (any letter case) → refused with the conflicting SKU named; a second variant with the same option values → refused; publishing with no active variant, or archiving the last active variant of a published product → refused (INV-CAT-3), the product must be archived first; a variant that must disappear → archived, since no role can delete it; a category whose parent does not exist → refused at commit; `catalog-indexer` down or behind → events wait on the topic and are applied on recovery, newest version per source wins, and product pages, served by `catalog` from its own database, keep working (WF-21); an event carrying a field the mapping does not declare → OpenSearch refuses the document instead of growing the mapping **[TO VERIFY: where the indexer parks a refused event]**; a product published before any price-list version covers its variants → it is searchable without a price and cannot be quoted at checkout **[OPEN: whether publishing should wait for a price; `catalog` cannot check `pricing`'s database]**.
- **Expected outcome:** the product is published with a valid set of variants and becomes searchable for this merchant only, with the price range and stock flag of its own variants.
- **Acceptance criteria:**
  - a SKU is unique per merchant in any letter case, an option combination occurs once per product, and option values cannot forge a combination (validated [✓ db/tests/catalog_test.sql: "INV-CAT-1 SKU unique per merchant, case-insensitive"] [✓ db/tests/catalog_test.sql: "INV-CAT-2 an option combination occurs once per product"] [✓ db/tests/catalog_test.sql: "option values cannot contain the key separator"]);
  - a published product always has an active variant: a product and its first variant publish together, publishing without one and archiving the last one are refused, and archiving is allowed while another stays active (validated [✓ db/tests/catalog_test.sql: "product and first variant published together"] [✓ db/tests/catalog_test.sql: "INV-CAT-3 cannot publish a product without an active variant"] [✓ db/tests/catalog_test.sql: "INV-CAT-3 cannot archive the last active variant of a published product"] [✓ db/tests/catalog_test.sql: "archiving is allowed while another variant stays active"]);
  - a variant is never deleted, never moves to another product and always belongs to its product's merchant (validated [✓ db/tests/catalog_test.sql: "INV-CAT-4 variants are never deleted by the app role"] [✓ db/tests/catalog_test.sql: "a variant cannot move to another product"] [✓ db/tests/catalog_test.sql: "a variant belongs to its product's merchant"]);
  - a category needs its parent, and a category filter finds every descendant (validated [✓ db/tests/catalog_test.sql: "a category needs its parent"] [✓ db/tests/catalog_test.sql: "subtree query finds every descendant"]);
  - a completed import accounts for every row (validated [✓ db/tests/catalog_test.sql: "import must account for every row"]);
  - one tenant never sees another's catalogue, in the database or in search (validated [✓ db/tests/catalog_test.sql: "tenant B sees no products or categories"] [✓ db/nosql/tests/test_opensearch.py::test_a_tenant_alias_searches_only_that_tenant] [✓ db/nosql/tests/test_opensearch.py::test_every_document_is_routed]);
  - an index document refuses undeclared fields, card-number-shaped ones included, and drafts are never shown (validated [✓ db/nosql/tests/test_opensearch.py::test_an_unknown_field_is_refused_not_added] [✓ db/nosql/tests/test_opensearch.py::test_storefront_search_filters_ranks_and_facets]);
  - each source is versioned on its own, so a redelivered or older event changes nothing, also under 40 concurrent writers, and the guard is what makes this true (validated [✓ db/nosql/tests/test_opensearch.py::test_each_source_is_versioned_on_its_own] [✓ db/nosql/tests/test_opensearch.py::test_race_out_of_order_catalog_events_settle_on_the_newest] [✓ db/nosql/tests/test_opensearch.py::test_race_negative_control_without_the_guard_an_older_event_can_win]);
  - a product is not shown until its catalog event arrives, even if price or stock arrived first (validated [✓ db/nosql/tests/test_opensearch.py::test_a_product_is_not_shown_until_its_catalog_event_arrives]);
  - a rebuild swaps every alias at once and keeps each source's version (validated [✓ db/nosql/tests/test_opensearch.py::test_reindex_swaps_every_alias_at_once_and_keeps_versions]);
  - an archived product disappears from search, and a scheduled product appears at `publish_at` — e2e (Part 15);
  - a catalog change is searchable **p95 ≤ 10 s** **[TARGET]** (as WF-21).

## WF-29 Managing prices, promotions and tax

- **Actors:** Store manager (P7) holding `merchandiser`; system (`pricing`; `checkout` as the user of quotes).
- **Preconditions:** published variants (WF-28); a price list per presentment currency; tax regions with their rounding policy (M9.6); for a promotion preview, sales history in the analytics store (P-2, R2).
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor K as Store manager
  participant C as console
  participant P as pricing
  participant AN as analytics
  participant IDX as catalog-indexer
  participant CK as checkout
  K->>C: New price-list version: variant prices, validity window
  C->>P: create a draft version and its prices [Idempotency-Key]
  K->>C: Publish
  C->>P: publish the version [Idempotency-Key]
  P->>P: frozen from now on (INV-P-6), never overlapping another published version of the list (Part 08 §8.24.4)
  P-)IDX: PriceListVersionActivated (pricing.v1)
  K->>C: New promotion: kind, stacking class, priority, total and per-customer limits (R2), codes (single-use or shared)
  C->>P: create the promotion, a draft version and its codes [Idempotency-Key]
  K->>C: Preview the cost (R2)
  C->>P: preview the draft version
  P->>AN: historical carts or orders
  AN-->>P: sample
  P-->>C: estimated discount cost, labelled an estimate (P-2)
  C->>P: publish the promotion version
  P-)AN: PromotionActivated (pricing.v1)
  K->>C: New tax-rule version: region, tax class, rate, source (rounding level and mode belong to the region)
  C->>P: create and publish the version
  P-)AN: TaxRuleVersionActivated (pricing.v1)
  CK->>P: Quote for a checkout (WF-23)
  P-->>CK: quote citing the versions in force, frozen with its hash
  CK->>P: reserve a code, usage counted at reservation (INV-P-4, INV-P-5)
```

- **Alternative flows:** A1 a wrong price on a published version → a new version, never an edit; the merchant publishes it and the superseded version is retired in the same transaction, because a published version's window cannot change (Part 05 §5.14.3); A2 a promotion ends early → its version is retired and `PromotionDeactivated` is published; checkouts that already hold a quote keep it, since the amount charged is the frozen quote (INV-P-1) and the versions it cites cannot change (INV-P-6); A3 a batch of single-use codes for a campaign **[OPEN: bulk code generation and export are not specified]**; A4 shipping rates → a new rate row, the old one retired, never edited, because quotes cite rate IDs; A5 an external tax service replaces the built-in rules for a region through the `TaxProvider` port (R2); A6 customer-group prices (R3).
- **Failure scenarios:** publishing a version that overlaps another published version of the same list → refused, with the clashing window shown; changing a price, adding a price or moving the window of a published version → refused (INV-P-6); a negative price → refused; a code that already exists for the merchant in any letter case → refused; a promotion's total or per-customer limit is reached → the next quote lists the code as not applied and the shopper decides (WF-23); a single-use code already held by another checkout → not applied; a checkout fails or expires → its code reservation is released and the usage count goes back down, and a released redemption is never revived; `pricing.v1` delayed → search shows the old price range, and checkout quotes the current version (CAT-1, INV-P-1); a tax rate outside [0, 1) → refused **[TO VERIFY: tax rates are merchant-supplied per jurisdiction]**.
- **Expected outcome:** at every instant at most one published version of each price list and promotion, and of each tax region's rules, is in force; every quote can be re-priced later from the versions it cites and gives the same hash (INV-P-2); no promotion is used beyond its limits.
- **Acceptance criteria:**
  - a published price-list version is frozen: no price changes, no price is added, its window cannot move, and it can only be retired (validated [✓ db/tests/pricing_test.sql: "INV-P-6 a price in a published version cannot change"] [✓ db/tests/pricing_test.sql: "INV-P-6 no price can be added to a published version"] [✓ db/tests/pricing_test.sql: "INV-P-6 a published version's window cannot change"] [✓ db/tests/pricing_test.sql: "a published version can be retired"]);
  - two published versions of one list never overlap in time, and no price is negative (validated [✓ db/tests/pricing_test.sql: "two published versions of one list cannot overlap in time"] [✓ db/tests/pricing_test.sql: "prices are never negative"]);
  - promotion and tax-rule versions follow the same freezing and no-overlap rules: the schema applies the same trigger and exclusion constraint (Part 08 §8.24.4) **[TO VERIFY: no test yet, see TEST GAPS]**;
  - a promotion's total and per-customer limits hold, also when 40 checkouts race for a 5-use promotion, and usage moves only through redemptions (validated [✓ db/tests/pricing_test.sql: "INV-P-5 total usage limit"] [✓ db/tests/pricing_test.sql: "INV-P-5 per-customer limit"] [✓ db/concurrency.sh: "INV-P-5 $WORKERS checkouts race for a 5-use promotion: exactly 5 succeed"] [✓ db/tests/pricing_test.sql: "promotion usage moves only through redemptions"]);
  - a released reservation frees the code and the usage count, and is never revived (validated [✓ db/tests/pricing_test.sql: "a released reservation frees the code and the usage count"] [✓ db/tests/pricing_test.sql: "a released redemption cannot be revived"]);
  - a single-use code is held by at most one checkout, also under 40 at once, and a redemption cannot pretend it is multi-use (validated [✓ db/tests/pricing_test.sql: "INV-P-4 a single-use code is held once"] [✓ db/concurrency.sh: "INV-P-4 $WORKERS checkouts race for one single-use code: exactly 1 holds it"] [✓ db/tests/pricing_test.sql: "a redemption cannot claim a single-use code is multi-use"]);
  - codes are unique per merchant in any letter case (validated [✓ db/tests/pricing_test.sql: "codes are unique per merchant, case-insensitive"]);
  - a stored quote cannot change, cannot go below zero and its header equals its lines (validated [✓ db/tests/pricing_test.sql: "quotes are immutable for the app role (INV-P-1)"] [✓ db/tests/pricing_test.sql: "TV-9.5 a line can never go below zero (INV-P-3)"] [✓ db/tests/pricing_test.sql: "quote header must match its lines (deferred)"]);
  - one tenant never sees another's prices or quotes (validated [✓ db/tests/pricing_test.sql: "tenant B sees no prices, quotes or gift cards"]);
  - equal quote inputs give equal hash and totals (INV-P-2) — golden vectors in [money-and-rounding](money-and-rounding.md), all three languages;
  - a preview is shown as an estimate and changes no data — e2e (Part 15);
  - a published price is reflected in search **p95 ≤ 10 s** **[TARGET]**.

## WF-30 Receiving, adjusting and transferring stock

- **Actors:** Store manager (P7) or inventory staff holding `inventory_manager`; system (`inventory`; `checkout` and `orders` as reservation owners; the expiry sweeper).
- **Preconditions:** a stock location (warehouse or store); the variant exists (WF-28); a stock item per *(variant, location)* **[TO VERIFY: created on first receipt or explicitly]**.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor K as Store manager
  participant C as console
  participant I as inventory
  participant IDX as catalog-indexer
  participant AN as analytics
  K->>C: Receive 50 of a SKU at a location, reference PO-1
  C->>I: receive movement (stock item, 50, reference) [Idempotency-Key]
  I->>I: the movement derives its delta and updates on_hand under the stock item's row lock (INV-STK-2)
  I-)IDX: StockAvailabilityChanged when availability crosses zero (inventory.stock.v1)
  K->>C: Cycle count found 2 fewer than recorded
  C->>I: adjust movement of -2 with a reason [Idempotency-Key]
  I->>I: refused if on_hand would fall below zero, or below reserved minus the backorder limit (INV-STK-1)
  I-)AN: StockAdjusted (inventory.stock.v1)
  I-)C: StockLow below the item's threshold, shown to the merchant in the console (R2) [OPEN: no service sends merchant alerts yet]
  K->>C: View reservations on the item
  C->>I: list holds: checkout holds with expiry, confirmed order holds
  Note over I: Reservations move only through inventory's functions,<br/>owned by checkout (held) and orders (confirmed), never by hand
```

- **Alternative flows:** A1 a return is restocked → a `return_restock` movement from saga S6 (WF-26); A2 a backorder limit lets an item be reserved beyond `on_hand` (R2), and it cannot be lowered below what is already reserved; A3 transfer between locations (R3) → a `transfer_out` at the source and a `transfer_in` at the destination, each through the same CHECK **[OPEN: stock in transit between the two, and whether both movements are written at dispatch]**; A4 a checkout hold expires → the sweeper releases exactly its quantities (`expire` movement), while confirmed order holds never expire; A5 movement history for an item (R2) → the ledger explains every `on_hand` change with kind, reason, reference and actor.
- **Failure scenarios:**

| Point | Failure | What happens |
|---|---|---|
| Receive | The same receipt is submitted twice | The `Idempotency-Key` replays the first response, so `on_hand` rises once — e2e (Part 15) |
| Adjust | No reason, or a reason shorter than five characters | Refused |
| Adjust | It would take `on_hand` below reserved minus the backorder limit | Refused by the stock item's CHECK, and the console shows which holds keep the stock |
| Adjust | A shopper reserves the same item at that moment | Both take the stock item's row lock; the CHECK decides, so neither oversells |
| Transfer | The source has less than the quantity | `transfer_out` is refused, and nothing arrives at the destination |
| Backorder | The limit is lowered below what is reserved | Refused |
| Reservation | Staff try to free a stuck hold by hand | Refused: holds and their movements are written only by `inventory`'s functions. A checkout hold ends by expiry, an order hold by the order's saga (S5) |
| Sweeper | Not running | Checkout holds stay reserved past expiry until it runs, and checkout's own sweeper reports holds older than 5 min after expiry (INV-CK-3, WF-23) |
| Hot SKU | One item takes most of a flash sale | STK-2: allotment buckets or a Redis gate in front of the authoritative row (Part 10); the invariant does not change |

- **Expected outcome:** `on_hand` always equals the sum of the item's movements, nothing is reserved beyond `on_hand + backorder_limit`, and every change names who made it and why.
- **Acceptance criteria:**
  - stock is received only through the ledger, and on_hand always equals the sum of the movements (validated [✓ db/tests/inventory_test.sql: "receiving raises on_hand through the ledger"] [✓ db/tests/inventory_test.sql: "the app role receives stock through the ledger"] [✓ db/tests/inventory_test.sql: "INV-STK-2 on_hand equals the sum of ledger deltas for every item"]);
  - no role, including any member of `app_rw`, can set quantities directly, and movements are append-only (validated [✓ db/tests/inventory_test.sql: "INV-STK-2 the app role cannot set quantities directly"] [✓ db/tests/inventory_test.sql: "a member of app_rw cannot set quantities directly either"] [✓ db/tests/inventory_test.sql: "movements are append-only for the app role"]);
  - an adjustment needs a reason and cannot remove stock that is not there (validated [✓ db/tests/inventory_test.sql: "an adjustment needs a reason"] [✓ db/tests/inventory_test.sql: "an adjustment cannot remove stock that is not there"]);
  - nothing oversells, also with 40 shoppers racing for 10 units, and every loser gets `OUT_OF_STOCK` (validated [✓ db/tests/inventory_test.sql: "INV-STK-1 no oversell (item 201 has 2 left)"] [✓ db/concurrency.sh: "INV-STK-1 $WORKERS shoppers race for 10 units: exactly 10 reservations succeed"] [✓ db/concurrency.sh: "INV-STK-1 every other shopper got OUT_OF_STOCK, not another error"]);
  - a multi-line reservation is all or nothing and leaves no trace when it fails, and opposite lock orders never deadlock (validated [✓ db/tests/inventory_test.sql: "all or nothing: one short line rejects the whole reservation"] [✓ db/tests/inventory_test.sql: "the failed reservation left no trace"] [✓ db/concurrency.sh: "STK-1 $WORKERS two-line reservations in opposite orders: all succeed"] [✓ db/concurrency.sh: "STK-1 deadlocks"]);
  - a reservation applies once per owner, a checkout hold must expire, expiry returns exactly its quantities once, and a confirmed hold is never expired (validated [✓ db/tests/inventory_test.sql: "INV-STK-3 re-reserving the same owner is a no-op returning the same reservation"] [✓ db/tests/inventory_test.sql: "a checkout hold must expire"] [✓ db/tests/inventory_test.sql: "INV-STK-4 expiry returns exactly the reserved quantities, once"] [✓ db/tests/inventory_test.sql: "a confirmed reservation is not released by the expiry sweeper"]);
  - staff cannot edit reservations or write release movements by hand (validated [✓ db/tests/inventory_test.sql: "the app role cannot edit reservations directly"] [✓ db/tests/inventory_test.sql: "the app role cannot write a release movement directly"] [✓ db/tests/inventory_test.sql: "a member of app_rw cannot write a release movement either"]);
  - a backorder limit extends what can be reserved and cannot be lowered below what is reserved (validated [✓ db/tests/inventory_test.sql: "backorder limit extends what can be reserved"] [✓ db/tests/inventory_test.sql: "lowering the backorder limit below what is reserved is rejected"]);
  - one tenant never sees or changes another's stock, even through the reservation functions (validated [✓ db/tests/inventory_test.sql: "tenant B sees no stock, reservations or movements"] [✓ db/tests/inventory_test.sql: "a reservation function refuses another tenant's ID (RLS applies inside SECURITY DEFINER)"] [✓ db/tests/inventory_test.sql: "release of an invisible reservation changes nothing"]);
  - a transfer moves exactly its quantity out of one location and into the other **[TO VERIFY: no test yet, see TEST GAPS]**;
  - an availability change reaches search **p95 ≤ 10 s** **[TARGET]**.

## WF-31 Picking, packing and shipping, with capture on shipment

- **Actors:** Store staff holding `fulfilment_operator`; system (`fulfilment`, `inventory`, `orders`, `payments`); the carrier.
- **Saga:** S7 (capture on shipment, choreography), when the merchant's capture policy is `on_shipment`; the unknown-outcome rules of S3 apply to every capture.
- **Preconditions:** a placed order (WF-23) whose stock reservation is confirmed for it; a carrier account whose credentials and webhook secret are secret-store references; for S7, the card tender's intent is `authorised` with manual capture.
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor ST as Store staff
  participant O as orders
  participant F as fulfilment
  participant I as inventory
  participant CR as carrier
  participant Y as payments
  participant PSP as provider
  participant D as dispatcher
  O-)F: OrderPlaced (orders.v1)
  F->>F: one fulfilment order per order, location and method, lines assigned
  ST->>F: pick, then pack lines into a parcel [Idempotency-Key]
  F->>F: packed per line ≤ assigned − cancelled (INV-F-1, fulfilment order locked)
  F->>CR: create a label (CarrierAdapter, sandbox first)
  CR-->>F: tracking number, label reference
  ST->>F: parcel handed to the carrier [Idempotency-Key]
  F->>I: ship movement for the parcel's lines, reference shipment:id
  I-->>F: applied once per shipment reference
  F->>F: shipped, with the inventory reference and tracking number (INV-F-2)
  F-)O: ShipmentShipped (fulfilment.v1)
  O->>O: fulfilled quantities rise, refused once cancellation has started (INV-O-4)
  O->>O: capture amount from the frozen lines in the parcel (M9.11)
  O-)Y: Capture(intent, amount), key derived from the shipment (payments.commands.v1)
  Y->>PSP: capture(amount) with the same key on every retry
  PSP-->>Y: captured
  Y->>PSP: retrieve the intent before the state change (PAY-1)
  Y-)O: PaymentCaptured (payments.v1)
  O->>O: tender captured rises, payment status derived
  F-)D: ShipmentShipped → shipping message (WF-24)
  CR-->>F: tracking webhooks, verified and de-duplicated (INV-F-3)
```

- **Alternative flows:** A1 the capture policy is automatic → the payment was captured at placement and S7 does not run; A2 the order ships in several parcels → one capture per parcel, and the intent stays `partially_captured` until the last one **[TO VERIFY per provider: several partial captures on one authorisation]**; A3 the last parcel leaves and the remaining lines were cancelled → the uncaptured remainder is voided and the intent closes (`partially_captured → closed`) **[OPEN: no command cancels single lines yet, `CancelOrder` is refused once anything shipped, and `inventory_cancel` releases only a reservation with nothing shipped, so a partial line cancellation and its stock release are undefined]**; A4 click and collect → the pickup moves `preparing → ready` (hashed collection code and a deadline) `→ collected`, verified by code or ID check and by a named member of staff, and only after inventory has shipped the stock (INV-F-2), as for a parcel **[OPEN: S7 names only `ShipmentShipped`, so capture on collection is undecided]**; A5 a label is voided before handover → the parcel is `voided`, and its lines can be packed again; A6 an order paid partly by gift card → the gift-card tender was settled at placement, so only the card tender is captured **[OPEN: how shipping and order-level discounts are split across partial captures, and whether the gift card covers the first parcels or the last]**; A7 a carrier reports delivery → `ShipmentDelivered`, and the order completes once fulfilled and the return window has closed.
- **Failure scenarios:**

| Point | Failure | What happens |
|---|---|---|
| Pack | More of a line than was assigned to the location, or two packers at once | Refused by the fulfilment order lock (INV-F-1); exactly the assigned quantity is packed |
| Label | Carrier unavailable | No label and no tracking number, so the parcel cannot ship; retried with backoff, then shown to staff |
| Ship | `inventory` refuses: the reservation is not confirmed, or the parcel holds more than was reserved | The parcel stays `label_created`; staff see why |
| Ship | The call to `inventory` times out | Retried with the same shipment reference, which `inventory` applies once |
| Ship | Order cancellation started meanwhile (WF-25) | `orders` refuses the fulfilled quantity (INV-O-4), and the cancellation has already released the order's confirmed stock, so the ship movement fails before handover. If the shipment was first, the cancellation is refused instead: never both (validated [✓ db/tests/inventory_test.sql: "INV-O-4 a cancellation is refused once any of the stock has shipped"] [✓ db/concurrency.sh: "INV-O-4 $WORKERS cancellations and shipments race on one reservation: released or shipped, never both"]). `orders` asks `inventory` before it enters `cancellation_pending` (S5), so a refused cancellation leaves the order `placed` |
| Capture | Outcome unknown (timeout, 5xx) | S3 rules: the same key is retried, or the intent retrieved, never a new key |
| Capture | Declined, or the authorisation expired | WF-32 |
| Capture | `PaymentCaptured` delivered twice | Applied once (the orders inbox) |
| Tracking | A late or out-of-order carrier event | Kept in the history; a delivered parcel never moves back |
| Tracking | A webhook that fails verification | Recorded, never processed |

- **Expected outcome:** each parcel leaves once, stock falls by exactly what shipped, and the shopper is charged for what shipped, never more than was authorised.
- **Acceptance criteria:**
  - `OrderPlaced` creates one fulfilment order per order, location and method, however often it is delivered (validated [✓ db/tests/fulfilment_test.sql: "OrderPlaced is consumed once per order, location and method"]);
  - parcels never hold more of a line than is to be fulfilled, also with 40 packers on a line of 10, a cancellation cannot drop a line below what is packed, and packed lines are never deleted (validated [✓ db/tests/fulfilment_test.sql: "INV-F-1 parcels cannot hold more of a line than is to be fulfilled"] [✓ db/concurrency.sh: "INV-F-1 $WORKERS packers each pack 1 unit of a line of 10: exactly 10 succeed"] [✓ db/tests/fulfilment_test.sql: "INV-F-1 cancelling cannot drop a line below what is already packed"] [✓ db/tests/fulfilment_test.sql: "packed lines are never deleted"]);
  - a parcel ships only after `inventory` confirmed the ship movement, with a tracking number and a fixed inventory reference, and never goes back (validated [✓ db/tests/fulfilment_test.sql: "INV-F-2 a parcel ships only after inventory confirmed the ship movement"] [✓ db/tests/fulfilment_test.sql: "a shipped parcel has a tracking number"] [✓ db/tests/fulfilment_test.sql: "the confirmed inventory reference is fixed"] [✓ db/tests/fulfilment_test.sql: "a shipped parcel cannot go back to label_created"]);
  - stock ships only from a confirmed hold, a shipment applies once, never more than was reserved, and the hold is fulfilled when every line has shipped (validated [✓ db/tests/inventory_test.sql: "stock cannot be shipped while only held"] [✓ db/tests/inventory_test.sql: "a shipment applies once (on_hand 5-1, reserved 4-1)"] [✓ db/tests/inventory_test.sql: "cannot ship more than was reserved"] [✓ db/tests/inventory_test.sql: "shipping every line fulfils the reservation"]);
  - a fulfilment order is fulfilled only when every line has shipped, and cannot be cancelled once a parcel left (validated [✓ db/tests/fulfilment_test.sql: "a fulfilment order is fulfilled only when every line has shipped"] [✓ db/tests/fulfilment_test.sql: "a fulfilment order with shipped parcels cannot be cancelled"]);
  - `orders` never records more fulfilled than ordered, the count never decreases, and nothing ships once cancellation has started, even under a race (validated [✓ db/tests/orders_test.sql: "INV-F-1 cannot fulfil more than was ordered"] [✓ db/tests/orders_test.sql: "fulfilled quantity never decreases"] [✓ db/tests/orders_test.sql: "INV-O-4 nothing ships once cancellation has started"] [✓ db/concurrency.sh: "INV-O-4 cancellation racing $((WORKERS / 2)) shipments: never both cancelled and shipped"]);
  - `payments` never captures more than was authorised, `captured` means the full amount, and a partly captured intent never returns to `authorised` (validated [✓ db/tests/payments_test.sql: "captured cannot exceed authorised for manual capture (INV-PAY-1)"] [✓ db/tests/payments_test.sql: "status captured requires the full amount captured"] [✓ db/tests/payments_test.sql: "partially_captured cannot go back to authorised"]);
  - every capture call carries an idempotency key (validated [✓ db/tests/payments_test.sql: "provider write call without an idempotency key (INV-PAY-2)"]);
  - `orders` applies a capture once, never above the authorisation, never negative, and derives the payment status from it (validated [✓ db/tests/orders_test.sql: "a payment event is applied"] [✓ db/tests/orders_test.sql: "a replayed payment event is ignored"] [✓ db/tests/orders_test.sql: "cannot capture more than was authorised"] [✓ db/tests/orders_test.sql: "a capture event cannot carry a negative amount"] [✓ db/tests/orders_test.sql: "payment status is derived: captured"]);
  - tracking events are recorded once, kept even when late, never edited, and never move a delivered parcel back (validated [✓ db/tests/fulfilment_test.sql: "tracking events are recorded once"] [✓ db/tests/fulfilment_test.sql: "a late tracking event is kept in the history"] [✓ db/tests/fulfilment_test.sql: "tracking history is never edited"] [✓ db/tests/fulfilment_test.sql: "a late tracking event does not move a delivered parcel back"]);
  - carrier webhooks are recorded once and processed only after verification, and carrier credentials are secret-store references, never values (validated [✓ db/tests/fulfilment_test.sql: "INV-F-3 carrier webhooks are recorded once"] [✓ db/tests/fulfilment_test.sql: "INV-F-3 an unverified carrier webhook is never processed"] [✓ db/tests/fulfilment_test.sql: "carrier credentials are a secret-store reference, never the secret"]);
  - a collection records how it was verified (code or ID check) and the member of staff who did it, while matching the code itself is e2e (Part 15) (validated [✓ db/tests/fulfilment_test.sql: "a pickup is ready only with a collection code and a deadline"] [✓ db/tests/fulfilment_test.sql: "INV-F-2 a pickup is collected only once inventory has shipped its stock"] [✓ db/tests/fulfilment_test.sql: "INV-F-2 a pickup's inventory reference never changes once set"] [✓ db/tests/fulfilment_test.sql: "a collection is verified by a member of staff"]);
  - one capture per parcel at the provider, and the sum of captures equals the frozen value of what shipped — e2e (Part 15) **[OPEN: until `payments` enforces one capture per shipment, this rests on the provider's idempotency key (S7)]**;
  - a capture request reaches the provider **p95 ≤ 60 s** after `ShipmentShipped` **[TARGET]**.

## WF-32 Handling payment problems on an order

- **Actors:** Store manager (P7) or staff holding `order_manager`; finance operations lead (P1); support agent (P6), who talks to the shopper; system (`payments`, `ingestion`, `recon`).
- **Sagas:** S7 (the capture that fails); the unknown-outcome rules of S3 apply to every capture.
- **Preconditions:** a placed order with a card tender that is authorised and awaiting capture (failed capture), or captured (dispute); for disputes, a provider connector syncing balance transactions with a read-only key (WF-05, WF-07).
- **Main flow (failed capture):**

```mermaid
sequenceDiagram
  autonumber
  actor K as Store manager
  participant C as console
  participant O as orders
  participant Y as payments
  participant PSP as provider
  O-)Y: Capture(intent, amount) after a shipment (S7)
  Y->>PSP: capture(amount) [idempotency key from the shipment]
  PSP-->>Y: declined, with the provider's reason
  Y-)O: CaptureFailed(reason) (payments.v1)
  alt the provider says the authorisation expired
    Y->>PSP: retrieve the intent (PAY-1)
    Y->>Y: authorised → failed, only once the provider confirms it (INV-PAY-4)
  end
  O->>O: no tender changes: a failed capture moved no money
  K->>C: Orders shipped but not fully captured
  C->>O: the order, its tenders and timeline
  Note over K,O: [OPEN] how the merchant is alerted, and what can follow:<br/>ask the shopper to pay the balance, or record the loss
```

- **Main flow (dispute):**

```mermaid
sequenceDiagram
  autonumber
  actor F as Finance lead
  participant PSP as provider
  participant Y as payments
  participant ING as ingestion
  participant R as recon
  participant X as exceptions
  participant C as console
  PSP-->>Y: dispute webhook, verified and recorded once
  Note over Y: [OPEN] payments has no dispute model, so nothing follows yet
  ING->>PSP: balance-transaction sync with a read-only key (ADR-003)
  PSP-->>ING: dispute debit and dispute fee, a dispute_reversal if the merchant wins
  ING->>ING: canonical provider transactions, dispute ≤ 0, reversal ≥ 0 (M1.5)
  ING-)R: ImportCommitted (ingestion.imports.v1)
  R->>R: payout decomposition with dispute and dispute_reversal components, summing exactly (INV-R-2)
  R-)X: RunCompleted (recon.runs.v1), findings such as payout_residual
  F->>C: open the payout: each dispute debit with its capture and order, where linked
```

- **Alternative flows:** A1 the capture outcome is unknown → S3 rules: `payments` retries with the same key or retrieves the intent, and never re-issues it, and publishes `CaptureOutcomeUnknown` once the retry budget is spent; A2 a later parcel's capture fails after earlier ones succeeded → the intent is `partially_captured`, which has no transition to `failed` → `payments` publishes `CaptureFailed`, the rest of the authorisation is voided or expires (`partially_captured → closed`), and the merchant is alerted (S7); A3 the authorisation nears its provider expiry with nothing shipped → S7 raises an alert for the merchant **[TO VERIFY: authorisation validity windows per provider]** **[OPEN: which service raises it; no exception type exists for it]**; A4 the shopper contacts support → the agent sees payment and refund status in the ticket's evidence panel (SUP-1) and acts only through `orders` (SUP-2); A5 the merchant wins the dispute → a `dispute_reversal` credit appears in a later payout and in its decomposition; A6 a refund is requested for a capture under dispute **[OPEN: a refund on top of a chargeback would return the money twice; provider behaviour TO VERIFY, and `orders` has no guard]**; A7 responding to a dispute with evidence **[OPEN: a provider write, which would belong to `payments` under ADR-003; no command exists]**.
- **Failure scenarios:**

| Point | Failure | What happens |
|---|---|---|
| Capture | Outcome unknown | Same key retried, or the intent retrieved, within the retry budget (S3); the key is never replaced, so a retry cannot capture twice at the provider |
| Capture | Declined | `CaptureFailed` with the provider's reason; the intent stays `authorised` and can be captured again **[OPEN: as for refunds, the shipment's key would replay the decline, so a retry needs an attempt number in the key]**, unless the provider confirms the authorisation expired, which alone makes it `failed` (INV-PAY-4); the order keeps its fulfilment status and its payment status shows what was really captured |
| Capture | Staff try to mark the order paid by hand | Refused: payment status and tender money facts change only through payment events (INV-O-6) |
| Capture | The same failure event is delivered twice | `payments` publishes it once per capture; `orders` records no failure kind today, so a failed capture changes no tender **[OPEN: whether orders shows failed captures on the order timeline]** |
| Dispute | A dispute webhook arrives twice, or unsigned | Recorded once, processed only after verification |
| Dispute | The provider debits the dispute | No money moves inside CommerceOS: the provider debits the merchant's balance, and reconciliation explains the debit in the payout |
| Dispute | The provider's dispute record does not carry `cos_payment_intent_id` | The debit is decomposed but not linked to an order **[TO VERIFY per provider: how a dispute references its charge]** |

- **Expected outcome:** no order looks paid unless the provider confirmed the capture; every dispute debit and reversal appears in a balanced payout decomposition, linked to its capture and order where the provider supplies the link.
- **Acceptance criteria:**
  - nobody can mark an order paid by hand: payment status and tender money facts are written only from payment events (validated [✓ db/tests/orders_test.sql: "INV-O-6 the app role cannot write the derived payment status"] [✓ db/tests/orders_test.sql: "INV-O-6 the app role cannot write tender money facts directly"]);
  - a payment event is applied to the order once (validated [✓ db/tests/orders_test.sql: "a replayed payment event is ignored"]); `orders` applies only authorised, captured, refunded and voided events, so a failed capture changes no tender;
  - every provider write carries an idempotency key, and the provider call log is append-only (validated [✓ db/tests/payments_test.sql: "provider write call without an idempotency key (INV-PAY-2)"] [✓ db/tests/payments_test.sql: "provider call log is append-only for the app role"]);
  - an intent moves only along the transition table, and a partly captured intent never returns to `authorised` (validated [✓ db/tests/payments_test.sql: "created cannot jump to closed (transition table)"] [✓ db/tests/payments_test.sql: "partially_captured cannot go back to authorised"]);
  - provider webhooks, dispute notices included, are recorded once and processed only after verification (validated [✓ db/tests/payments_test.sql: "a provider webhook is recorded once"] [✓ db/tests/payments_test.sql: "unverified webhook cannot be marked processed (PAY-1)"]);
  - imported provider records, disputes included, are never edited, and every payout decomposition balances, whatever its components (validated [✓ db/tests/ingestion_test.sql: "canonical records are append-only"] [✓ db/tests/recon_test.sql: "INV-R-2 components must sum to the declared total"] [✓ db/tests/recon_test.sql: "INV-R-2 decomposition row must balance"]);
  - the merchant learns of a failed or expiring capture, and a dispute debit is linked to its order where the provider links it — e2e (Part 15), once the **[OPEN]** items above are settled;
  - a failed capture is visible to the merchant **p95 ≤ 5 min** after the provider's decline **[TARGET]**.

## WF-33 Managing message templates

- **Actors:** Store manager (P7) or admin **[OPEN: which role edits customer message templates; §5.4 proposes `merchandiser`]**; system (`dispatcher`).
- **Preconditions:** a merchant; the platform's shared templates (merchant scope empty) for each message key, for example `order.confirmation`; the event that drives the key is one `dispatcher` already consumes (WF-24).
- **Main flow:**

```mermaid
sequenceDiagram
  autonumber
  actor K as Store manager
  participant C as console
  participant D as dispatcher
  K->>C: Open order.confirmation, email, en
  C->>D: read the merchant's template, or the shared one
  K->>C: Edit subject and body, using only declared variables
  C->>D: add version n+1 [Idempotency-Key]
  D->>D: numbered n+1 with no gap, subject required for email, at most 1,600 characters for SMS
  D->>D: every placeholder declared, no variable naming card data, passwords, secrets or tokens
  K->>C: Activate version n+1
  C->>D: set the active version [Idempotency-Key]
  D->>D: new messages use n+1, queued messages keep the version they were created with
  Note over K,D: [OPEN] preview with sample data and a test send to the editor
```

- **Alternative flows:** A1 the merchant overrides a shared template → a new template with the merchant's scope for the same key, locale and channel **[OPEN: precedence over the shared template is implied, not stated]**; A2 roll back → activate an earlier version, which still exists because versions are never edited **[TO VERIFY: no test activates an older version]**; A3 retire a template → nothing new is sent from it, and it stays retired; A4 an SMS template (R2) → no subject; A5 a marketing template → its category is fixed at creation, and it is sent only with consent for that channel (WF-24 A4); A6 a template per locale (R3) **[OPEN: locale fallback]**.
- **Failure scenarios:** a placeholder that is not declared → refused; a variable named like card data or a secret → refused; an email version without a subject, or an SMS version with one, or an SMS body over 1,600 characters → refused; an edit to an existing version → refused, a new version instead; changing a template's channel or category → refused, a new template instead; activating a template with no version → refused at commit; two editors add a version at the same moment → numbering is serialised on the template, so one gets n+1 and the other is refused and retries; a draft or retired template → sends nothing; rendering fails at send time **[OPEN: whether the message falls back to the previous version or fails with an exception]**.
- **Expected outcome:** each message key has exactly one active version per merchant scope, locale and channel; every sent message records which version produced it; no template can ask for card data or secrets.
- **Acceptance criteria:**
  - versions are never edited and are numbered without gaps (validated [✓ db/tests/dispatcher_test.sql: "template versions are never edited"] [✓ db/tests/dispatcher_test.sql: "versions are numbered without gaps"]);
  - a template uses only the variables it declares, and cannot declare card data or a secret (validated [✓ db/tests/dispatcher_test.sql: "a template uses only the variables it declares"] [✓ db/tests/dispatcher_test.sql: "a template cannot declare a card-data variable"] [✓ db/tests/dispatcher_test.sql: "a template cannot declare a secret"]);
  - an email template has a subject and an SMS template has none (validated [✓ db/tests/dispatcher_test.sql: "an email template has a subject"] [✓ db/tests/dispatcher_test.sql: "an SMS template has no subject"]);
  - a template and its first version activate together, and an active template points at a version that exists (validated [✓ db/tests/dispatcher_test.sql: "templates and their first versions activate together (deferred)"] [✓ db/tests/dispatcher_test.sql: "an active template points at a version that exists (deferred)"]);
  - a template's channel and category never change, and a retired template stays retired (validated [✓ db/tests/dispatcher_test.sql: "a template's channel and category never change"] [✓ db/tests/dispatcher_test.sql: "a retired template stays retired"]);
  - a draft or retired template sends nothing new (validated [✓ db/tests/dispatcher_test.sql: "a draft template sends nothing"] [✓ db/tests/dispatcher_test.sql: "a retired template sends nothing new"]);
  - a message takes the template's active version, channel and category when it is queued, and the record of what was sent, a hash of the rendered text rather than the text, is final (validated [✓ db/tests/dispatcher_test.sql: "a message starts pending on the template's active version, channel and category"] [✓ db/tests/dispatcher_test.sql: "a sent message carries the provider's ID and the rendered hash"] [✓ db/tests/dispatcher_test.sql: "the record of what was sent is final"]);
  - a merchant's template is never used for another merchant, and there is one shared template per key, locale and channel (validated [✓ db/tests/dispatcher_test.sql: "a merchant's template is not used for another merchant"] [✓ db/tests/dispatcher_test.sql: "one shared template per key, locale and channel"]);
  - one tenant never sees another's templates (validated [✓ db/tests/dispatcher_test.sql: "tenant B sees no tenant A messages, templates or suppressions"]);
  - variable values are escaped for the channel when rendered **[OPEN: escaping rules, Part 13]** — e2e (Part 15);
  - an activated version is used for every message queued after it commits — e2e (Part 15).
