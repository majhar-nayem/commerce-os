# exceptions

Where reconciliation meets people. Every problem a live recon run finds becomes one exception,
kept in step with the latest run; a person investigates it and proposes a resolution; a second
person approves the risky ones; and a resolution that changes what the engine does (a manual match,
an unmatch, an accepted variance) is applied as a recon directive and only counts as done when a
later run shows the problem gone. If the run does not bear it out, the directive is revoked.

Spec: Part 05 §5.7 (design E1–E6, INV-E-1..6), WF-11 (finding sync), WF-12 (workflow), WF-13
(resolution saga S2), schema `db/exceptions/`. TypeScript (Node ≥ 24, Fastify, pg,
`@platformatic/kafka`); money through [`@commerceos/money`](../../libs/ts/money), events through the
generated [contracts](../../contracts/gen/ts).

## How it works

```
recon.runs.v1 ──RunCompleted (live)──▶ read findings file (claim check: tenant key + SHA-256)
                                      ──▶ one tx: inbox, scope lock, watermark, stage, then
                                          occur · suppress · reopen · open · auto-resolve · settle sagas
                                          ──▶ outbox: Opened / Occurred / Reopened / Resolved / FindingsSynced …
API ──propose (Idempotency-Key)──▶ pending_approval ──approve (another person)──▶ applying
saga sweeper ──POST /v1/scopes/{id}/directives (as the approver)──▶ recon   (deadline 30 min)
next live run with as_of ≥ directive ──problem gone──▶ applied, exception resolved
                                     ──still there──▶ failed, exception back to investigating,
                                                      sweeper revokes the directive (compensation)
```

## What it guarantees

| Invariant | How |
|---|---|
| One exception per problem (INV-E-1) | Findings are grouped by recon's fingerprint (kind + natural key); a partial unique index allows one non-terminal exception per fingerprint and scope. A recurring problem adds an occurrence row to the same exception (and an event only when its amount or severity changed); a closed one that comes back is reopened with its history, not duplicated. |
| Exceptions follow the latest run exactly (E1) | Each live `RunCompleted` is applied in one transaction under a per-scope lock: anything the run no longer shows is resolved by reconciliation, including snoozed and pending ones (a pending proposal is revoked). A watermark on `(completed_at, run_id)` ignores a run delivered after a newer one; the inbox makes a redelivery a no-op. Integration tests cover open, occur, resolve, reopen, duplicate and stale. |
| A findings file is what recon wrote, for this tenant | The event carries only a claim check. The key must be `recon/<tenant>/findings/<hash>` for the event's own tenant and hash; the file is opened without following links, size-capped, and its SHA-256 checked before anything is written. Amounts are read from the JSON source text, so int64 minor units never pass through a float. |
| Four eyes on risky resolutions (INV-E-3) | Unmatch and refunds always need approval; other kinds need it at or above the merchant's threshold, in another currency than its reporting currency, or when the tenancy replica has not arrived (fail safe). An engine effect proposed by someone who may not record directives (a reconciler) also waits for an approver. The approver must be a different person: checked in the API and by a table constraint. |
| Notes for judgement calls (INV-E-4) | Accepting a variance and dismissing a false positive need a note of at least ten characters; the database enforces it too. |
| People decide; AI only suggests (INV-E-6) | Only users act: API keys (and so AI agents) read and may be cited as `suggested_by: ai:<investigation>`, but cannot propose, approve or apply. Recon itself accepts directives only from users with the approver role, and the saga records each directive as the person who authorised it. |
| An effect counts only when a run shows it (saga S2) | A directive is recorded as the approver (recon is idempotent per resolution, so retries are safe). Only a validation or state refusal (400, 409, 422) fails the resolution; any other answer, or none, is an unknown outcome retried with back-off (5 s → 5 min) for as long as it takes, each attempt logged, because giving up could leave an effect in force that nobody tracks. The 30-minute deadline starts when the directive is recorded. A run whose `as_of` is at or after the directive settles it: problem gone → applied; still there → failed `effect_not_observed`. No reflecting run within the deadline → failed `deadline_passed`. Either failure revokes the directive (idempotent per directive) and sends the exception back to investigating; a refusal from recon fails it with nothing to revoke. Transitions are logged per resolution. |
| Dismissals hide noise, not new facts | A false-positive dismissal suppresses its fingerprint for 1–365 days (default 90) at the dismissed amount; the same problem with a different amount, or after the suppression ends, reopens. Reopening, by hand or by a run, ends the suppression. |
| Every write is on record (WF-15) | Each command leaves one audit entry in its own transaction: `exception.assigned`, `.started`, `.commented`, `.reopened`, `resolution.proposed`, `.approved`, `.rejected`, `.withdrawn`. What happens to a decision later is recorded as `system`: `resolution.applied`, `.failed`, `.compensated`, `.revoked`. Entries hold ids, codes and amounts, never a note, a comment or a reason: the log cannot be erased. Exceptions that a run opens or closes by itself are events, not entries. |
| Exactly-once effects on top of at-least-once delivery | Inbox per consumer, transactional outbox with the relay shared with the Go services (same shard locks and headers), offsets committed after the transaction, `Idempotency-Key` on proposals (same key and body, in any key order → the stored answer, after the caller's role is checked again; another body → 422; keys last 24 hours). A run stamped more than 5 minutes ahead of this clock, or with times outside 2000–2099, is refused as poison rather than allowed to freeze the scope's watermark. |
| Tenant isolation | Tenant work runs as `app_rw` under forced RLS; the saga's due listing and the outbox relay are the only cross-tenant reads (`svc_maintenance`). Callers with no role on the merchant get 404, so ids do not leak. |
| No money from floats | Amounts are `bigint` end to end (pg's int8 parser returns `BigInt`), shown as decimal strings by the money library. Severity bands compare whole units of the amount's own currency, never a converted value. |

## API

Gateway-asserted identity (`X-Gateway-Token`, `X-Tenant-Id`, `X-Principal-Type`, `X-Principal-Id`,
optional `X-Correlation-Id`), checked before the body is read; strict JSON bodies; optimistic `version` (409 with the current state);
RFC 9457 errors.

| | | Roles |
|---|---|---|
| `GET /v1/exceptions?merchant_id=&status=&type=&assignee=&limit=&cursor=` | open work: severity, then age; keyset cursor; `limit` 1–200 | any read role |
| `GET /v1/exceptions/{id}` | the exception, occurrences, comments, resolutions with transitions | any read role |
| `GET /v1/exceptions/{id}/summary` | type, severity, status, amount and dates only, for the ticket view (SUP-1) | any read role, support_agent, support_lead |
| `POST /v1/exceptions/{id}/assign` `{assignee_user_id, version}` | | reconciler, approver, admin |
| `POST /v1/exceptions/{id}/start` `{version}` | open/assigned/reopened → investigating | reconciler, approver, admin |
| `POST /v1/exceptions/{id}/comments` `{body}` | | reconciler, approver, admin |
| `POST /v1/exceptions/{id}/reopen` `{version}` | resolved/dismissed → reopened | reconciler, approver, admin |
| `POST /v1/exceptions/{id}/resolutions` + `Idempotency-Key` | `{version, kind, reason_code, note?, evidence[], parameters?, suggested_by?}` | reconciler, approver, admin |
| `POST /v1/resolutions/{id}/approve` `{version}` | another person | approver, admin |
| `POST /v1/resolutions/{id}/reject` / `withdraw` `{version, reason?}` | an approver rejects; the proposer withdraws | |

Resolution kinds: `confirm_proposed_match` and `manual_match` (`record_ids`, 2–50, including one of
the exception's), `unmatch` (exactly 2; every record must be a subject of an exception in the same scope), `accept_variance` (2–50, note), `mark_resolved_externally`
(`external_reference`), `expected_later` (`until`, within 90 days: snoozes), `dismiss_false_positive`
(`suppress_days`, note). `refund_customer` answers `422 not_available` until the payments service
exists (ADR-003: only payments moves money).

## Running

| Variable | |
|---|---|
| `EXCEPTIONS_DATABASE_URL` | login in `app_rw` |
| `EXCEPTIONS_MAINT_DATABASE_URL` | login in `svc_maintenance` (saga listing, outbox relay) |
| `EXCEPTIONS_OBJECT_DIR` | the object store shared with recon (read only) |
| `EXCEPTIONS_KAFKA_BROKERS` | consumer and relay; empty disables both (API and saga only) |
| `EXCEPTIONS_GATEWAY_TOKEN` | required (`EXCEPTIONS_INSECURE_NO_GATEWAY_TOKEN=true` for local development only; refused with `NODE_ENV=production`) |
| `EXCEPTIONS_RECON_URL`, `EXCEPTIONS_RECON_GATEWAY_TOKEN` | recon's directive API |
| `EXCEPTIONS_SAGA_DEADLINE`, `EXCEPTIONS_SWEEP_INTERVAL` | `30m`, `5s` |
| `EXCEPTIONS_FINDINGS_MAX_BYTES` | 64 MiB (a findings file is read and parsed in memory) |

```bash
pnpm install && pnpm build && pnpm --filter @commerceos/exceptions test   # unit tests
services/exceptions/scripts/integration.sh   # PostgreSQL 18, real migrations, RLS on, fake recon
docker build -f services/exceptions/Dockerfile -t commerceos/exceptions .
```

## Open

- `refund_customer` (needs payments and its provider-action saga); `fx_unexplained` and
  `record_revised` exceptions arrive with the engine kinds that produce them.
- Per-merchant severity bands in the reporting currency; today the bands are fixed per currency.
- A snooze that runs out is lifted by the next run that still shows the problem; a scope with no
  runs keeps it snoozed.
- A dead-letter topic for run events that can never sync (they are logged and skipped). A run whose
  findings file is missing or fails its hash holds its partition and is retried, by design (WF-11:
  abort, alert, retry): skipping it would leave exceptions wrong until the next run.
- A revoke that recon refuses leaves the directive in force: it is logged as an error and retried
  hourly, and needs a person.
- Exception and AI-investigation links (`suggested_by`) are references only until the ai service
  exists; SLA timers and notifications come with dispatcher.
- Run events are trusted as the broker delivers them: Kafka ACLs (only recon may write
  `recon.runs.v1`), signed envelopes, or a check that the run exists in recon come with the platform
  service. The findings file's tenant path and hash bound what a forged event could say.
- `suggested_by` is stored as the proposer gives it; checking that the investigation exists, and
  belongs to this exception, comes with the ai service.
- The relay orders a shard by outbox id (UUIDv7 from the writing process); a skewed clock across
  replicas can reorder two events of one exception. Kafka keys are per exception, and consumers
  compare `version`.
- A due saga row that fails the same way every sweep is logged on each attempt and backs off; it
  is claimed by pushing its next attempt out (2 minutes), not held locked across the recon call. A
  parking state for such rows, and `SKIP LOCKED` listing for many sweepers, come with operations
  tooling.
- A recurring problem updates its open exception on every run (an occurrence row each time); heap
  churn on a hot scope would call for fillfactor tuning, to be measured, not guessed.
- Base images are pinned by tag, not digest, as in the other services.
- The gateway token is a shared secret checked in constant time; mutual TLS or signed principal
  assertions come with the platform service. The object store is the filesystem adapter (S3 later).
