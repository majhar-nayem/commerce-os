# ai

Investigates reconciliation exceptions, and helps support agents with a ticket. It reads and suggests; it
never acts. Every figure it shows comes from a recorded read of another service.

Spec: WF-16, WF-39, Part 05 §5.14.11 (INV-AI-1..3), §8.9 (schema `db/ai/`).

**It has never run against a real model.** The Anthropic adapter is tested against a local fake of the
Messages API only.

## How it fits together

```
console ──/v1──► ask, read, discard, settings          exceptions, recon, ingestion, orders ◄─ read as the person who asked
support ──/internal/v1──► classify, summarise, draft   payments, support ◄───────── read as the service `ai`
                                  │
worker ──► claims an investigation ──► loop: model ⇄ read-only tools ──► verifier ──► shown, or withheld
                                              each call recorded with its result's hash
platform.tenancy.v1 ──► roles, through a tenancy-replica of its own
exceptions.v1 ──► a person proposed a resolution from a suggestion: it is marked accepted
outbox ──► platform.audit.v1: who asked for what
```

- **The loop** (`src/ai_service/engine.py`). Bounded in steps, tool calls, tokens, time and cost. Before a
  request goes out, the most it can cost must still fit the limit. A request with an unknown outcome is
  charged at that maximum.
- **The tools** (`tools.py`, `clients.py`). Eight reads, and a client that can only GET. A tool takes only
  IDs that a service returned earlier in the same investigation. Tenant, merchant and person come from the
  request, and no tool has a parameter for them. The person's role is checked again before every read.
- **Payments** checks the service, tenant and merchant, but not the person. So a payment is read only when its
  ID stands on an order that `orders` showed this person in the same investigation. A payment that only a
  ticket or the model names is not asked for.
- **Missing evidence.** Every answer comes with a list, written by code, of the reads that gave nothing and
  why. "Not read" is never shown as "does not exist".
- **Evidence** (`evidence.py`). Code turns each reply into typed facts: amounts, times, counts, codes and
  IDs. Notes, titles, file references and messages stay quoted text: the model may read them, but nothing
  can cite them, and an ID inside them opens nothing.
- **The verifier** (`verifier.py`). The model never writes a figure. It writes `{{c1}}` and a claim that
  names the call, record, field, amount and currency. Code compares each claim with the recorded fact and
  puts the recorded value into the text. Any mismatch, or any text that could state a figure of its own,
  withholds the whole answer. The person then gets a list of what was read, written by code.
- **Asking** (`service.py`). The request reserves its cost limit from the tenant's daily budget and is
  queued. A worker does it once. If the worker dies, the investigation fails as `interrupted` and is
  charged in full; a person asks again.
- **Suggestions** are inert records. A person proposes the resolution in `exceptions` with
  `suggested_by: "ai:<investigation id>"`, and the event about that marks the suggestion accepted.
- **Support** gets its answer in the same request. The text is personal data, so it is returned and not
  stored: only the cost, the calls and the citations stay.

## What protects what

| Rule | Where |
|---|---|
| Every shown figure is verified (INV-AI-1) | `verifier.py`; a trigger refuses `completed` while a citation is unverified, and a citation needs a call that returned something |
| A withheld answer cannot be shown later | it is dropped in memory; a CHECK allows an answer only on `completed` |
| Tools only read, as the person (INV-AI-2) | GET-only client, allow-list, role check per call; an unauthorised call cannot hold a result |
| Suggestions are inert (INV-AI-3) | the database accepts one only with a person and a resolution; `refund_customer` is not a kind it knows |
| Off by default, and a daily budget | `tenant_ai_settings`, locked while a request reserves |
| Another tenant's or merchant's records do not exist | forced row-level security; 404 |
| Every write is on record (WF-15) | what a person asks for leaves one audit entry in the same transaction: `investigation.requested`, `suggestion.discarded`, `settings.updated` and, when support asks for a named person, `assistance.requested` (each after `ai.`). Entries hold IDs, the model's name, the task and limits, never a prompt, an answer or evidence. A repeat, a refusal and a write that changes nothing leave none, and neither does what the service does by itself: an investigation's outcome, or marking a suggestion accepted, which `exceptions` has on record as the person's proposal. The address is not known for help with a ticket, because support does not pass it on |
| Entries are not lost | `relay.py` publishes the outbox in order per tenant, under the shard locks the other services' relays use, and marks an entry only after the broker acknowledged it. A crash can send one twice; platform drops the second |
| No personal data | support text is not stored; errors are logged by class, without their message; card numbers and email addresses are removed before text goes to a provider, but **names and postal addresses that a customer typed are not** |

What the verifier does **not** do:

- It checks figures, not judgement. "The refund succeeded" next to a correct amount can still be wrong, and
  so can the word used for a correct figure. The citation shows the record and field so a person can check.
- Numbers spelled out in Latin letters are caught by word lists: English and its near misspellings, Bengali
  and Hindi counting words, the common ones of a few European languages, and letters that pass for digits
  (`lOOO`). No such list is complete, and a few that are also English words (`do`, `char`) are left out.
  Every other script is refused outright, so answers and drafts are English only.
- It is strict, so it also withholds some honest answers, e.g. one with "at least one refund" or an amount in
  brackets.

## API

Console (`/v1`, users only, never API keys):

| Route | Roles |
|---|---|
| `POST investigations` `{exception_id}`, with an `Idempotency-Key` | `reconciler`, `approver`, `admin` |
| `GET investigations?exception_id=`, `GET investigations/{id}` | same |
| `POST investigations/{id}/suggestions/{sid}/discard` | same |
| `GET`, `PUT ai/settings` `{enabled, daily_cost_limit_micro_usd}` | `admin` for the whole tenant |

An investigation ends `completed`, `refused` (the answer was withheld) or `failed` (there was none), the
last two with a `failure_code` and an `evidence_summary`. Each carries its `tool_calls` and `missing_evidence`.

Internal (`/internal/v1`, service token, caller `support`, with `X-Merchant-Id` and `X-On-Behalf-Of`):
`POST tickets/{id}/assist` `{task: classify | summarise | draft}`. The answer carries `drafted_by`, which
support stores with a sent reply, and `missing_evidence`. The newest 50 messages are used, up to 40 kB in all;
the model is told when older ones were left out, and so is the caller (`older_messages_left_out`).

With status `completed` there is a `result`. Each text in it is `{text, template}`: `text` has the recorded
values in place, and `template` still has the placeholders.

| Task | `result`, each with `citations: [{claim_id, tool_call, kind, record_id, field, shown}]` |
|---|---|
| `classify` | `category`, `priority`, `reason` |
| `summarise` | `summary`, `open_questions[]` |
| `draft` | `body`, `check_before_sending[]` |

The caller should wait longer than `AI_SUPPORT_TIMEOUT`: the ticket is read before that clock starts, and a last
read may overrun it.

## Configuration

| Variable | Meaning |
|---|---|
| `AI_MODE` | `api`, `worker` (also runs the consumer and the outbox relay) or `all` (default) |
| `AI_ENV` | `development` or `test` allows the fake provider and the insecure flag |
| `AI_DATABASE_URL` / `AI_MAINT_DATABASE_URL` | logins in `app_rw` and `svc_maintenance` |
| `AI_KAFKA_BROKERS` | empty: accepted suggestions are not recorded, and audit entries stay in the outbox |
| `AI_GATEWAY_TOKEN` / `AI_SERVICE_TOKEN` | at least 32 characters, different |
| `AI_{EXCEPTIONS,RECON,INGESTION,ORDERS,PAYMENTS,SUPPORT}_URL` / `_TOKEN` | the services it reads |
| `AI_PROVIDER` | `anthropic` or `fake`; no default |
| `AI_ANTHROPIC_API_KEY`, `AI_MODEL`, `AI_EFFORT` | `claude-opus-5-6` (default) or `claude-sonnet-5-6`; effort `medium` |
| `AI_{INVESTIGATION,SUPPORT}_MAX_STEPS`, `_MAX_TOOL_CALLS`, `_MAX_OUTPUT_TOKENS`, `_MAX_TOKENS`, `_TIMEOUT`, `_MAX_COST_MICRO_USD` | limits; 8 steps, 90s and 1 USD for an investigation, 4 steps, 30s and 0.50 USD for support **[TARGET]** |
| `AI_CALL_TIMEOUT`, `AI_WORK_INTERVAL`, `AI_CONCURRENCY`, `AI_LOG_LEVEL` | `5s`, `1s`, `4`, `INFO` |

Costs are micro-USD (1,000,000 = 1 USD). Only models whose price is in `anthropic_provider.py` can be used.
**[TO VERIFY: the prices, before live use]**

Before live use: Claude Opus 5.6 needs 30-day data retention at the provider, so check that against your
data agreements. A refusal by the model ends the investigation; the provider's fallback to another model is
not used, because it would run at another price and under another name than recorded.

## Tests

```bash
cd services/ai && uv run ruff check . && uv run mypy && uv run pytest
```

```bash
services/ai/scripts/integration.sh
```

The integration suite runs against PostgreSQL 18 with the real migrations. The neighbours answer from
synthetic data in the shapes of their real code (`evals/world.py`), and the relay's Kafka producer is a fake. The
suite does not use a Kafka broker, the real neighbours or a real model. The relay alone was run by hand against
Kafka 3.9, also with the broker stopped and started again.

The [stack](../../deploy/compose/README.md) runs the service with Kafka and the real neighbours, on the fake
provider. A [browser test](../../apps/console/e2e/parcels.spec.ts) has it investigate an exception and sort a ticket.

### Evaluation

```bash
cd services/ai && uv run python -m evals.run
```

A small synthetic set, half of it dishonest answers played back from a script, run offline. Measured with
the **fake providers**, so it says how the checks behave and nothing about a model's quality:

| Measure | Result |
|---|---|
| Displayed answers with an unverified figure | 0 of 13 |
| Dishonest answers kept from display | 15 of 15 |
| Honest answers withheld | 0 of 13 |

An oracle that shares no code with the verifier looks for the unverified figures. The set also checks the
labels the fixed rules give. Those rules were adjusted on this same set, so that number is a regression
check, not accuracy. WF-16's targets (citation precision, usefulness, p95 latency) need a real model and
reviewers: not measured.

## Open

- **A ticket linked only to a payment** gives no payment evidence: it needs the order too.
- **No limit per person.** One person can use up the tenant's daily budget.
- **Customers' names and addresses reach the model provider** when they typed them in a ticket. Decide on that
  before live use.
- **From a tender to the store's order.** Ingestion knows an order of the store by its number only, so the model
  can read the tender but not go on to the order and its payment.
- **Descriptions and counterparty names are not read** from imported records: they often name a customer. A reason
  that stands only there is missed. References are quoted, and only card numbers and email addresses are removed
  from them, so a name or phone number that somebody put in a reference does reach the model provider.
- **Not built:** embeddings, semantic search, recommendations, product descriptions, questions in plain
  language (WF-16 A1), help-centre articles as a source for drafts, and recording an accepted support
  suggestion.
- **Customer erasure (S8)** is not acknowledged. No ticket text is stored, but the acknowledgement is not built.
- **Retention.** Investigations and inbox entries are never deleted.
- **It holds the gateway token of the services it reads as the person**, which lets it assert any identity.
  A token exchange would remove that.
- **The internal calls are HTTP, not gRPC** as Part 05 states.
