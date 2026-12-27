# support

Tickets, replies, SLA clocks, the evidence panel, the help centre and satisfaction. A customer writes; a
person at the merchant sees the whole story, live from the services that own it, and answers. What support
wants done with money or goods it asks of orders.

Spec: Part 05 §5.14.9 (SUP-1..5, INV-SUP-1..5), workflows WF-34..39, §8.24.9 (schema `db/support/`),
contracts `contracts/proto/commerceos/support/v1/`.

## How it fits together

```
storefront ─/v1/storefront─► help form, own tickets, articles, CSAT ─┐
mail provider ─signed, own port─► inbound email ─────────────────────┤ redact ► seal ► store
integrations ─/v1 (API key)─► tickets (channel api) ─────────────────┘
console ────/v1───► queue, replies, notes, merge, macros, settings
            evidence ──live reads──► orders, payments, fulfilment, exceptions    nothing kept
            assist ──► ai: classify, summarise, draft (optional; sends nothing)
            actions ──orders.commands.v1──► refund, return, cancel      the signed-in person's
orders.v1 ──► order numbers for linking; what became of each action
worker ──► SLA warnings and breaches; solves and closes tickets; delivers replies (MessageProvider)
outbox ──► support.tickets.v1, orders.commands.v1, platform.audit.v1
ai, dispatcher ──/internal/v1──► the masked thread, articles; a ticket's identifiers
```

- **Text goes one way** (`src/redactor.ts`, `src/tickets.ts`). Card numbers and secrets are removed before
  anything is stored, also when the digits are spaced, split over lines, inside HTML or in other scripts.
  Then the text is sealed. Subjects, notes, replies and CSAT comments take the same path.
- **Joining a conversation** (`src/mail/intake.ts`). An email joins a ticket only from the requester's own
  address, and only with the ticket's reply address or, when the sender's domain is verified, as an answer
  to one of its messages. Anything else starts a new ticket: a forwarded link or a forged From shows
  nobody else's messages. A signed-in customer's ticket takes no email at all: its address is only what the
  account typed, so the real owner's answer would be shown to whoever typed it. They answer in the store.
- **SLA clocks** (`src/sla.ts`, `src/hours.ts`). First response, next response, resolution. They count the
  merchant's opening hours in its own time zone, minus holidays, right through clock changes. A paused
  clock keeps the time it had left. Whoever touches a clock that ran out records the breach, so a worker
  that was down makes a breach late, never lost.
- **Evidence** (`src/evidence.ts`). Every step is read when the panel opens and stands alone. One that
  fails says `unavailable`, and never shows an old or guessed value. `not_found` means the owner shows no such
  record, not that nothing happened. A refund whose outcome orders does not know yet says `outcome_unknown`,
  never failed. Exceptions are read as the person who looks, so exceptions applies their own roles.
- **Help from ai** (`src/clients/services.ts`). An agent may ask for a category, a summary or a draft. Support
  passes the answer on with the source of each figure (`citations`), what ai could not read (`missing_evidence`)
  and whether it saw the whole thread (`older_messages_left_out`), and stores and sends nothing. With ai
  off, slow or out of budget the agent gets a clear code and all else works.
- **Actions** (`src/actions.ts`). A refund, return or cancellation is a command to orders with the
  signed-in person's ID. Orders decides, and applies its own approval rules. The ticket shows what
  `orders.v1` says, including refusals. No amount is stored.
- **Replies** (`src/worker.ts`). Written by a person, queued in the same transaction, sent under a lease
  with the message's ID as the key. No answer means asking again with that key.
- **One lock.** Every change locks the ticket row first, so one ticket's changes take turns.

## What protects what

| Rule | Where |
|---|---|
| Only the merchant's own support people see a ticket (INV-SUP-5) | restrictive RLS on live role bindings; everything else is a 404 |
| No card number is stored (INV-SUP-4) | the redactor, before sealing; its version is on every message |
| Messages are never edited (INV-SUP-1) | append-only for the application role; a note is superseded once, by its author |
| A person sends every reply, an AI draft too (INV-SUP-3) | API keys are refused; the database checks the sender is the signed-in user, and that only such a message is delivered |
| A merge is final and shows nobody another's messages (INV-SUP-2) | leads only, same requester only; the database allows a live target of the same merchant. The source's links are added to the target, where they can be acted on or removed |
| Money moves only in orders (SUP-2) | a command that names a user; no table or macro holds an amount |
| No clock breaches early or twice | the database checks the due time, and the worker works under the ticket's lock |
| Personal data | sealed (AES-256-GCM, bound to tenant, row and field); an address is found by a keyed hash; none in events, logs or stored answers; each look at an address is recorded |
| What people and API keys do is on record (WF-15) | an audit entry in the transaction of the change, for tickets, articles and settings, and for each look at an address: IDs and codes, never a word of a message, and where the caller was, as the gateway saw it |

## API

Console (`/v1`, gateway token and asserted identity; `support_agent`, `support_lead` or `admin` of the
merchant). API keys may use the `GET`s (not the requester's address), search, and open tickets.

| Route | |
|---|---|
| `GET merchants/{m}/tickets`, `POST merchants/{m}/tickets/search` | the queue (`?status=unfinished` for what still needs somebody); by email, number, customer or order number |
| `POST merchants/{m}/tickets` | for somebody on the phone, or from an integration |
| `GET tickets/{id}`, `/requester`, `/evidence` | the ticket; the address (recorded); the live panel |
| `PATCH tickets/{id}`, `POST …/status`, `…/assign` | optional `version`: 409 when the ticket has moved on |
| `POST tickets/{id}/messages` | `reply` or `note`; `drafted_by: "ai:<uuid>"` for a draft an agent sends |
| `POST …/links`, `DELETE …/links/{kind}/{id}`, `POST …/macros/{id}` | a macro returns a draft and sends nothing |
| `POST …/assist` `{task}` | `classify`, `summarise`, `draft`; 503 `assist_not_connected` without ai |
| `POST …/actions` (202) | `refund`, `return`, `cancel` on a linked order |
| `POST …/merge` | `support_lead`, `admin` |
| `GET support/settings`, `POST`/`PUT support/{business-hours,sla-policies,routing-rules,macros,mailboxes}`, `PUT support/team-members` | writing: leads; settings shared by every merchant: a tenant-wide lead |
| `support/articles`, `…/versions`, `…/publish`, `…/archive` | writing: leads |

Storefront (`/v1/storefront`): `POST tickets` (guests too, with an address), `GET tickets`,
`GET tickets/{id}`, `POST tickets/{id}/messages`, `POST tickets/{id}/csat` (signed in), `POST csat` (by
the token in a link), `GET articles`, `GET articles/{slug}`.

Internal (`/internal/v1`, service token, `X-Merchant-Id` and `X-Caller-Service`): `GET tickets/{id}/thread`
and `GET articles` for ai, the first with `X-On-Behalf-Of` the agent, whose own scope applies;
`GET tickets/{id}` for dispatcher. The thread holds the newest 50 messages, oldest first, and `truncated` says
when there were more. Email addresses and phone numbers are masked in it; a name or a postal address that a
customer typed is not.

Inbound mail has its own port: `POST /mail/inbound/sandbox`, signed.

Opening a ticket, writing a message, asking for an action and adding a mailbox need an `Idempotency-Key`.

## Configuration

| Variable | Meaning |
|---|---|
| `SUPPORT_MODE` | `api`, `worker` or `all` (default) |
| `SUPPORT_DATABASE_URL` / `SUPPORT_MAINT_DATABASE_URL` | logins in `app_rw` and `svc_maintenance` |
| `SUPPORT_KAFKA_BROKERS` | empty: no relay and no consumer |
| `SUPPORT_HTTP_PORT`, `SUPPORT_MAIL_PORT` | `8080`, `8081` (`0`: no inbound mail) |
| `SUPPORT_GATEWAY_TOKEN` / `SUPPORT_SERVICE_TOKEN` | at least 32 characters, different |
| `SUPPORT_{ORDERS,PAYMENTS}_URL` / `_TOKEN` | what the evidence panel reads |
| `SUPPORT_{FULFILMENT,EXCEPTIONS}_URL` / `_TOKEN` | optional: without one its step says `not_connected`. Exceptions' token is its gateway token |
| `SUPPORT_AI_URL` / `_TOKEN`, `SUPPORT_AI_TIMEOUT` | optional; `50s`, more than ai gives itself, so no paid answer is lost |
| `SUPPORT_PII_KEYS` | `ref=key,…`: 32 random bytes each, the current key first |
| `SUPPORT_LOOKUP_KEY` | 32 random bytes. It cannot be rotated: email lookup, reply addresses and CSAT links hang on it |
| `SUPPORT_MAIL_DOMAIN` | domain of the mailboxes and reply addresses |
| `SUPPORT_MAIL_PROVIDER`, `SUPPORT_SANDBOX_MAIL_SECRET` | only `sandbox`; without the secret inbound mail is refused |
| `SUPPORT_CALL_TIMEOUT`, `SUPPORT_WORK_INTERVAL`, `SUPPORT_RETRY_BASE` | `1500ms`, `1s`, `2s` |

## Tests

```bash
pnpm --filter "@commerceos/support" test
```

```bash
services/support/scripts/integration.sh
```

The integration suite runs against PostgreSQL 18 with the real migrations. Orders, payments, fulfilment,
exceptions, ai and the mail provider are fakes in the shapes the real ones answer, and orders' events are fed to the
consumer directly. It has not run against a Kafka broker, the real neighbours or a real mail provider.

Once, by hand and outside this suite, support's and ai's real images ran together on PostgreSQL 18, with a fake
model and stubbed orders. All three kinds of help reached the agent, a draft with the source of its figure. With ai
switched off the answer was 403 `ai_disabled`, with ai stopped 503 `assist_unavailable`. The
[stack](../../deploy/compose/README.md) runs them together with every other service.

## Open

- **Merchants and roles come from `tenancy-replica`** (a service of its own, not merged yet). It fills
  `replica_merchants` and `replica_role_bindings` from platform's events; support only reads them. Until it runs
  next to support, these tables are empty and staff get a 404 for every merchant and ticket.
- **No email leaves or arrives yet.** Both adapters are sandboxes: a reply ends as `simulated`. That
  support sends replies itself (SUP-5) is provisional, to be confirmed.
- **Verified addresses.** Nothing tells support that an account owns its email address. Until the edge or
  platform does, email never joins a signed-in customer's ticket: it opens one of its own that names the other
  in its timeline.
- **Attachments** are not stored: a message keeps their type and size.
- **Evidence** has no step yet for the payout or the bank deposit. A link to a refund, return, shipment or
  exception is not checked with its owner.
- **Search** in the help centre reads all of a merchant's published articles, without an index; OpenSearch is not connected.
- **Erasure (CU-1).** Keys belong to the service. A key per customer waits for platform; support then
  shows `[erased]` and sends nothing.
- **The redactor errs on the side of removing.** An order number, or a long list of bare prices, that reads like
  a card number loses digits.
- **The periodic redactor scan** of INV-SUP-4 is not built; each message carries the version it needs.
- **Not built:** chat, splitting tickets, the "reship" action, routing by customer group.
- **Rate limits** on the public form and the mail port are the edge's.
- **The internal calls are HTTP, not gRPC** as Part 05 states.
