# 02 — User Workflows

> Status: **Draft v0.1** (batch B) · Depends on: [05 — Domain model](05-domain-model.md), [08 — Database design](08-database-design.md), [Glossary](glossary.md)
> Workflow IDs (`WF-nn`) are referenced by feature IDs in Part 03 and by end-to-end tests in Part 15. Personas P1–P4 are defined in Part 01 §1.4.
> All time and size targets in acceptance criteria are **[TARGET]** values until measured (Part 17).
>
> **Pending (batch B3):** commerce and support workflows.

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
