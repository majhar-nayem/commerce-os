# recon

The reconciliation service, the part of CommerceOS no other open-source store has. It matches
orders, PSP transactions, payouts and bank lines from ingestion's committed snapshots, explains
every payout down to its components, carries what is still open into the next run, and makes every
run reproducible from a fingerprint.

Spec: Part 05 §5.6 (design D1–D6, INV-R-1..10), WF-09 (pipeline), WF-17 (CLI), schema `db/recon/`.
Engine: [`libs/go/recon`](../../libs/go/recon) (pure, deterministic, no I/O).

## How a run works

```
ingestion.imports.v1 ──▶ consumer ──▶ input_snapshots + inbox (one tx)
                                       └─▶ request or debounce a run per active scope (60 s, max 10 min)
worker ──claim (SKIP LOCKED, lease 60 s, fencing token)──▶ load + verify every input against the fingerprint
       ──▶ engine ──▶ open items, findings, facts, result → object store (content-addressed)
       ──▶ one tx: fence check, results, head CAS, completed, RunCompleted (outbox), follow-up run
```

## What it guarantees

| Invariant | How |
|---|---|
| A run is a pure function of its fingerprint (D5, INV-R-7) | The fingerprint pins the scope version, the base open items, every input snapshot hash, the rule-set hash, the directive-set hash, `as_of` and the engine version. The worker re-derives it from what it loads and fails the run (`input_mismatch`) if anything changed; every object it reads is checked against its SHA-256. An integration test recomputes a service run with the bare engine and gets the same hashes. |
| Every input is read exactly once | Inputs are chosen by commit sequence above the base run's watermark. Ingestion makes sequence numbers visible in order and the relay publishes a merchant's events in order, so a scope sees them in order; an import that arrives below a watermark already taken is rejected loudly rather than skipped silently. Re-imported rows that ingestion marks `unchanged` are not read again, so an overlapping statement cannot put a matched record back in the pool (WF-09 A1, integration test). |
| Runs chain, never fork (D3, INV-R-8) | Completion is a compare-and-set of the scope head from the run's base. A run whose base is no longer the head is `superseded`, writes nothing and is re-queued from the new head; after three supersedes it fails (`supersede_limit`). |
| A stale worker cannot write (WF-09) | Every claim takes a new fencing token; heartbeats extend the lease; the reaper re-queues expired leases with backoff, and fails a run that has crashed its worker five times (`attempts_exhausted`, with `RunFailed`). Every write after the claim checks the token under the run's row lock (integration test: the stale worker's completion is refused). |
| Results appear all at once | Items, groups, members, traces and payout decompositions are written in the completion transaction; a failed or superseded run leaves nothing visible. |
| Never two active live runs per scope | A partial unique index; inputs that arrive while a run executes set `rerun_requested_at`, and a follow-up is queued when that run ends: completed, failed, cancelled or past its supersede limit. A worker holds its run and takes the scope only for the head compare-and-set; a requester holds the scope and never waits for a run (`SKIP LOCKED`), so they cannot deadlock and a large run does not hold up imports. |
| Payouts explain themselves (INV-R-2) | Components sum exactly (deferred trigger), a residual is a finding, a deposit links the payout to its bank line. |
| Tolerances are bounded (INV-R-5) | Rule sets are validated against the tenant's ceiling when drafted, when activated and again by every run; with no tenancy replica the ceiling is zero. |
| People decide, not automation | Directives (`force_match`, `force_unmatch`, `accept_variance`, `exclude_record`, `revoke`) need a human with the approver role, and only a human activates a rule set: API keys are refused, so an AI agent can propose but never apply either. Directives are append-only and idempotent per `resolution_id` (a revoke, per directive it revokes); they take the scope lock and stamp the clock, so a run's `as_of` never races one. |
| Tenant isolation | Tenant work runs as `app_rw` under forced RLS; the queue claim is the only cross-tenant step (`svc_maintenance`). An import event must name the tenant's own content-addressed snapshot key and an account of its merchant, so an event cannot make recon read another tenant's object; the worker re-checks every key it opens. Callers with no role on the merchant get 404. |
| Every write is on record (WF-15) | Each write of the API leaves one audit entry in its own transaction: `scope.created`, `rule_set_version.drafted`, `.activated`, `run.requested`, `.cancelled`, `directive.recorded`, `.revoked`. A refused request or a replayed directive leaves none, nor does a run that starts by itself. The exceptions service applies and undoes a decision in the name of the person who authorised it, so its directives name that person; the entry names the resolution, and the resolution's own entries say what the system did. |
| Events are never lost | `RunCompleted` / `RunFailed` go through the transactional outbox; findings, and the facts analytics reads (`libs/go/recon/facts.go`), travel by claim check (URI + hash), never in the event (D6). The consumer commits offsets only after the database transaction, and de-duplicates on the envelope id. An event no retry can fix (a foreign key, a reused commit sequence, an out-of-order commit) is rejected and logged instead of blocking its partition; an account the tenancy replica does not know yet is retried. |

## The store's own orders

A first-party order arrives with its tenders. Each provider tender is a record of its own (`order_tender`), and a
built-in rule matches it before any rule of the scope: by payment intent, exactly, at zero tolerance (Part 05
§5.14.12). The tender, its captures and its refunds form one group.

- **It matches** when the captures add up to the captured part of the tender and the refunds to the refunded part.
  A record beyond that, such as a second capture or a refund the store never made, is a finding on its own and
  leaves the match alone.
- **It is behind** when the provider shows less than the order says. Only the tender is a finding
  (`unmatched_order`, or `unsettled_refund` with the missing amount); what did arrive waits quietly.
- **Nothing captured yet, or never:** no finding, and not counted in the match rate. The same goes for an order
  for nothing.
- **Every finding names the other records on the payment intent** (`related`, at most 49), so a person can decide
  about the tender and its captures together.
- **It is matched again** when the order gets a new revision, or a record appears or is corrected on its payment
  intent. The result does not depend on what arrived first (property test). For this a matched group stays in the
  open items for `tenders.hold_days` after its last activity (1 to 730, default 180). A change after that is
  reported as unmatched. The held records count towards the size of a run
  (2,000,000): with the default, about 11,000 records a day. Beyond that runs fail with `too_large`, and lowering
  `hold_days` then no longer helps, so choose it with the volume in mind.
- **A person's decision covers the amounts they saw.** A `force_match` or `accept_variance` on a tender names its
  revision (`subject_revisions`) and applies to no other (`subject_revised`), however late it is approved. It
  must also name every transaction the provider reported on the payment intent (`transactions_missing`), except
  those a person set apart with `force_unmatch`: otherwise it would settle a difference that was never shown.
  Revoking it takes the group apart; do that first to decide again when a further transaction arrives. After a `force_unmatch` is revoked, a group that matched meanwhile stands, so
  of two equal captures the other one may be the one reported.
- **A capture waits for its order.** With a `tenders` section, a capture or refund that names a payment intent
  stays a finding (`no_tender`) until its order arrives, and is never explained away as part of a payout.
  This covers imported orders in the same scope too: give their captures and refunds a rule, or a scope of their own. The
  section is required for a scope with a `commerceos` account.
- Rules of the scope never see a transaction that was on one of the store's payment intents, even after the
  tender has left.

## API

Gateway-asserted identity (`X-Tenant-Id`, `X-Principal-Type`, `X-Principal-Id`); RFC 9457 errors.

| Method | Path | Role |
|---|---|---|
| `POST` | `/v1/scopes` `{merchant_id, name, account_ids}` | admin |
| `GET` | `/v1/scopes?merchant_id=` | viewer+ |
| `GET` | `/v1/scopes/{id}` | viewer+ |
| `POST` | `/v1/scopes/{id}/rule-sets` `{name, definition}` → draft version | rule_author |
| `POST` | `/v1/rule-set-versions/{id}/activate` → active, requests a run | rule_author |
| `POST` | `/v1/scopes/{id}/runs` → manual run (`created` / `updated` / `deferred`) | reconciler |
| `GET` | `/v1/scopes/{id}/runs?limit=` | viewer+ |
| `GET` | `/v1/runs/{id}` | viewer+ |
| `POST` | `/v1/runs/{id}/cancel` | reconciler |
| `GET` | `/v1/runs/{id}/items?outcome=&after=&limit=` | viewer+ |
| `GET` | `/v1/runs/{id}/items/{record_id}` → why: the item, its match group, its decision trace and the records compared | viewer+ |
| `GET` | `/v1/runs/{id}/payout-decompositions` | viewer+ |
| `POST` | `/v1/scopes/{id}/directives` `{kind, subjects, subject_revisions?, justification, resolution_id?, revokes_directive_id?}` | approver (users only) |

The explanation of an item names the rule-set version and the reason, and either what the record was matched with or
its nearest candidates. A candidate has the check it `failed`, which is missing when it fitted but another record took
it, and `amount_gap_minor`: how far apart the amounts are that the rule compares, missing when it did not compare them.
A tolerance is given only for a match of a rule that has one, and an excluded record has no trace. `compared` holds the
same run's items for the records named, at most 100 counterparts; `counterpart_count` says how many there were.

A rule set (format 1):

```json
{"format": 1,
 "rules": [{"key": "capture_to_order", "priority": 10, "kind": "one_to_one",
   "left": {"record": "provider_transaction", "txn_kinds": ["capture"]}, "right": {"record": "order"},
   "block": {"left": "order_reference", "right": "external_id"},
   "amount": {"left": "amount", "right": "amount", "abs_minor": 100, "bps": 0},
   "date_window_days": 3, "confidence": "auto"}],
 "payouts": {"enabled": true, "bank_window_days": 5},
 "tenders": {"hold_days": 180}}
```

`tenders` is required for a scope with a `commerceos` account, and optional otherwise.

## `cos`: the same engine on a laptop

```bash
cd examples/recon
go run ../../services/recon/cmd/cos reconcile reconcile.json --out report/
go run ../../services/recon/cmd/cos replay report/manifest.json
```

`reconcile` parses the CSVs with the ingestion profiles, runs the engine and writes `items.csv`,
`findings.csv`, `payouts.csv`, `refused-rows.csv`, `open-items.ndjson`, `result.json` and a
`manifest.json` that pins every input file by SHA-256. The report is self-contained: the inputs are
copied into `report/inputs/<sha256>`, so the directory alone is the evidence. `replay` re-checks
those files and re-runs; it exits 1 if any hash differs. Paths must stay inside the config's (or
the manifest's) directory: `..`, absolute paths, symlinks out and non-regular files are refused.
Spreadsheet formula cells are neutralised in every CSV. No network, no database. Point `base_open_items` at a previous
report's `open-items.ndjson` to carry a period forward. All example data is synthetic.

## Running

| Variable | |
|---|---|
| `RECON_DATABASE_URL` | login in `app_rw` |
| `RECON_MAINT_DATABASE_URL` | login in `svc_maintenance` (run queue, outbox relay) |
| `RECON_OBJECT_DIR` | the object store shared with ingestion |
| `RECON_KAFKA_BROKERS` | consumer and relay; empty disables both |
| `RECON_GATEWAY_TOKEN` | required (`RECON_INSECURE_NO_GATEWAY_TOKEN=true` for local development only) |
| `RECON_RUN_LEASE`, `RECON_DEBOUNCE`, `RECON_MAX_WAIT` | `60s`, `60s`, `10m` |
| `RECON_WORKERS` | concurrent runs per process, `2` |

A worker holds a run in memory: a snapshot over 256 MiB, or a run over two million records, fails
with `too_large` instead of exhausting the process. Every later run of that scope fails the same way
until the limit is raised or the scope is split: the failure says so rather than skipping the input.

**Upgrading across engine versions.** The engine's version is part of every fingerprint. A worker requests a run
that was queued for an earlier version again, and leaves one of a newer version in the queue. Version 1 workers
do neither: stop every version 1 process, the API and the consumer included, before version 2 starts.
Upgrade the exceptions service first, since it opens a finding kind it does not know as `data_quality`.
`cos replay` needs the engine that made the report.

A scope that already has a `commerceos` account needs two more steps. Activate a rule set with a `tenders`
section: the section is checked on activation, not when a run starts. And if version 1 already carried store
orders forward, they stay unmatched orders: reconcile the accounts in a new scope and set the old one's `status`
to `archived` in the database (there is no API for that yet).

```bash
services/recon/scripts/integration.sh      # PostgreSQL 18, real migrations, RLS on
docker build -f services/recon/Dockerfile -t commerceos/recon .
```

## Open

- Store orders: gift-card and store-credit tenders are not checked against pricing's ledger (no record kind for
  redemptions yet), and a capture settled in another currency than the order never matches (no FX evidence rule).
- A tender whose capture was settled inside a paid payout before the scope had a `tenders` section stays
  unmatched: settled records are not carried forward.
- There is no grace period: a capture that the provider has not reported yet is a finding until it arrives.
- One-to-many, many-to-one and aggregate rules; partitioned execution of very large scopes
  (`run_partitions` exists in the schema, the worker runs a scope in one piece).
- What-if runs and diffs (WF-18); tenant-required approval before rule activation (WF-02).
- Revisions of records that an earlier run already matched are not reopened (WF-19).
- Duplicate detection for records with synthetic identities.
- A dead-letter topic for malformed and rejected events (they are logged and skipped), and a
  recompute path for an import rejected as out of order. The order check relies on the relay
  publishing a merchant's events in commit order (one shard per merchant).
- An import for an account the tenancy replica does not know yet is retried, which holds up its
  partition until the replica catches up; parking such imports would unblock the partition.
- Per-tenant run quotas and fair queueing (the queue is first-due, first-served across tenants).
- The gateway token is a shared secret checked in constant time; mutual TLS or signed principal
  assertions from the gateway come with the platform service.
- Snapshots are NDJSON; Parquet is a later choice.
- The CLI's hashes match the service's only for the same snapshots (record ids and scope id): from
  CSVs it derives its own stable ids, one per external id, so a CSV that repeats an external id
  with different content keeps the first row where the service would make the later one
  revision 2.
