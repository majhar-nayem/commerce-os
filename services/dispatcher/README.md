# dispatcher

Tells the outside world what happened: signed webhooks to merchants' own servers, and messages to
customers about their orders and accounts. It decides nothing about orders or money. It listens to the other services'
events and passes them on.

Spec: Part 05 §5.14.10 (INV-N-1..4), workflows WF-24 and WF-33, §8.8 and §8.24.10 (schema
`db/dispatcher/`).

## How it fits together

```
orders.v1  payments.v1  fulfilment.v1  support.tickets.v1  platform.customers.v1
exceptions.v1  recon.runs.v1  ingestion.imports.v1  inventory.stock.v1
        │
        ▼  one transaction: inbox, deliveries, message
    consumer ──► webhook_deliveries ──► webhook worker ──signed POST──► merchant's server
        │
        └──────► customer_messages ───► message worker ──► MessageProvider (sandbox, SMTP)
                                             │
                                             ├── order and contact, read at the send ◄── orders /internal/v1
                                             └── address and account link, likewise ◄── platform /internal/v1
console ──/v1──► endpoints, secrets, deliveries, templates, messages
outbox ──► platform.audit.v1
```

- **From an event to work** (`internal/events`). An event is written to the inbox together with everything
  it calls for, so a replay adds nothing. An event older than `DISPATCHER_MAX_EVENT_AGE` is announced to
  nobody: a consumer that was down for a week does not send last week's confirmations.
- **Webhooks** (`internal/webhooks`) are delivered **at least once**. The `webhook-id` is the event's ID and
  stays the same on every attempt, so a receiver can drop a repeat. A failed attempt is repeated with
  growing, jittered pauses, up to 12 attempts over about 28 hours. `Retry-After` is respected.
- **Signatures.** `webhook-signature` holds `v1,<base64 HMAC-SHA256>` over `id.timestamp.body` (the Standard
  Webhooks form). During a rotation the old and the new secret both sign, for 24 hours unless asked
  otherwise; `0` drops every old one at once.
- **One slow endpoint holds nobody up.** An endpoint has at most 4 requests open from one instance.
  Endpoints that failed last time or answer slowly get slots of their own, one request at a time. One
  tenant gets at most a third of the slots, and the one with the fewest open comes first.
- **Dead endpoints.** `410 Gone` disables an endpoint at once. Otherwise it takes at least 10 failures in a
  row over `DISPATCHER_WEBHOOK_DISABLE_AFTER`. A paused endpoint's events wait for it; a disabled one gets
  no new ones.
- **Messages** (`internal/messages`) are sent **at most once**, because a person cannot drop a repeat. A
  definite refusal is retried. When nobody can say whether a message left, it becomes `outcome_unknown`,
  and only a person may send it again. A provider that recognises a repeat is the exception.
- **Reading the recipient.** Only orders' `erased` means "write to nobody". A 404, an error or no answer means
  "not known yet": the message waits and is given up after 72 hours.
- **Account links** are read from platform at the send as well: the event has only the link's id, and neither
  the link nor the address is stored or offered to a webhook. A link that is over by then is not sent.
- **Templates** are text with `{{ variable }}` placeholders and nothing else. A merchant's own active
  template is used instead of the shared one. What is active when the event arrives is what is sent.

## What protects what

| Rule | Where |
|---|---|
| One delivery per endpoint and event (INV-N-1) | unique key and inbox, one transaction |
| One message per event, template key and channel (INV-N-4) | unique keys; swapping templates between an event and its replay changes nothing |
| A delivery or a send belongs to one worker | claims are leases, checked by triggers and fenced by the attempt number |
| No webhook into our own network | the address is checked **when the socket connects**, after DNS: only public addresses, no proxy, no redirects, HTTPS only, limits on time and size |
| Secrets | shown once; sealed with AES-256-GCM, bound to tenant and endpoint; not in replayed answers |
| Personal data | name and address are read from orders at the send and kept in memory only; the row has an HMAC of the address and a hash of the text |
| Nobody erased is written to | orders' `erased` answer, the erasure replica and the suppression list, all checked at the send |
| No code in a template | placeholders only; values are escaped for where they stand (`html/template`); scripts and other active content are refused |
| An account link reaches its reader only | its template takes simple formatting without styles, and links to `{{ link }}` itself: no image, no other link or address, nothing that could carry it elsewhere |
| No advertising through a name | a customer "name" that is more than a name (a link, an amount, a phone number) is replaced by "Customer" |
| Tenants and merchants | forced row-level security; what is not yours answers 404 |
| A person changes things | API keys only read |
| Every write is on record (WF-15) | each write leaves one audit entry in its own transaction: `webhook_endpoint.created`, `.updated`, `.secret_rotated`, `.test_requested`, `webhook_delivery.redelivery_requested`, `message_template.created`, `.version_added`, `.activated`, `.retired`, `.defaults_installed` (one for all it added), `message.retry_requested`. An entry says which fields changed, never a URL, a secret, a template's text or a recipient. A preview, a refused or repeated request and one that changed nothing leave none, nor does what the consumer and the workers do, such as disabling a dead endpoint |

## API

Console (`/v1`, gateway token and asserted identity). Without a merchant in the path, an endpoint or
template belongs to the whole tenant and needs a tenant-wide role.

| Route | Who |
|---|---|
| `GET webhook-event-types`, `GET message-keys` | anyone signed in |
| `POST`, `GET merchants/{m}/webhook-endpoints` and `webhook-endpoints` | `admin`, `integrator` |
| `GET`, `PATCH webhook-endpoints/{id}` (a change names the `version` it was made against) | same |
| `POST webhook-endpoints/{id}/rotate-secret`, `test` | same |
| `GET webhook-endpoints/{id}/deliveries`, `GET webhook-deliveries/{id}`, `POST webhook-deliveries/{id}/redeliver` | same |
| `GET merchants/{m}/message-templates`, `message-templates`, `message-templates/{id}`; `POST message-templates/{id}/preview` | any role |
| `POST` a template, `message-templates/{id}/versions`, `activate`, `retire`; `POST message-templates/install-defaults` | `admin`, `merchandiser` |
| `GET merchants/{m}/messages`, `GET messages/{id}`, `POST messages/{id}/retry` | `admin`, `order_manager`, `support_agent`, `support_lead` |

Creating an endpoint and rotating a secret need an `Idempotency-Key`. A repeat gets the same answer
without the secret; if the first answer was lost, rotate again: the older secrets keep signing until their
overlap ends.

A preview uses the catalogue's sample values and never a real customer. `install-defaults` adds an active
shared email template for every kind of message that has none. **After an upgrade that brings new kinds, install
them again**: a kind without an active template is not sent. For account links that is logged as an error.

## Configuration

| Variable | Meaning |
|---|---|
| `DISPATCHER_DATABASE_URL` / `DISPATCHER_MAINT_DATABASE_URL` | logins in `app_rw` and `svc_maintenance` |
| `DISPATCHER_KAFKA_BROKERS` | empty: no consumer and no relay |
| `DISPATCHER_GATEWAY_TOKEN` | at least 32 characters, 10 of them different; the same for the orders token |
| `DISPATCHER_ORDERS_URL` / `DISPATCHER_ORDERS_TOKEN` | orders' internal API |
| `DISPATCHER_PLATFORM_URL` / `DISPATCHER_PLATFORM_TOKEN` | platform's internal API, for account links; its token is another than the two above |
| `DISPATCHER_SECRET_KEYS` | `ref=key,…`: 32 random bytes each in base64, the current key first |
| `DISPATCHER_ADDRESS_KEY` | 32 random bytes in base64, for address HMACs. A new key makes the suppression list forget everybody |
| `DISPATCHER_EMAIL_PROVIDER` | `sandbox` (default, sends nothing) or `smtp` |
| `DISPATCHER_SMTP_ADDR`, `_FROM`, `_USERNAME`, `_PASSWORD` | the mail server; STARTTLS is required |
| `DISPATCHER_LOCALE` | the locale messages are sent in, default `en` |
| `DISPATCHER_WEBHOOK_TIMEOUT`, `DISPATCHER_WEBHOOK_DISABLE_AFTER` | `10s`, `72h` |
| `DISPATCHER_MAX_EVENT_AGE`, `DISPATCHER_WORK_INTERVAL` | `72h` (at most 28 days), `1s` |
| `DISPATCHER_HTTP_ADDR` | default `:8080` |

Only with `DISPATCHER_ENV=development` or `test`: `DISPATCHER_WEBHOOK_ALLOW_PRIVATE`, `DISPATCHER_SMTP_PLAIN` and
`DISPATCHER_INSECURE_NO_TOKENS`.

## Tests

```bash
docker run --rm -v "$PWD":/src -w /src golang:1.27-alpine go test ./services/dispatcher/...
```

```bash
services/dispatcher/scripts/integration.sh
```

The integration suite runs against PostgreSQL 18 with the real migrations, on a Docker network without a
way out. The merchant's server, orders and the mail provider are fakes in the test process, and events are
fed to the consumer directly. The SMTP adapter is tested against a fake server on the same machine. No
test sends an email or calls a real URL. The [stack](../../deploy/compose/README.md) runs it with a broker,
the real neighbours and a mail catcher, where the storefront's browser tests read the account letters.

## Open

- **Staff get no emails.** There is no source for their addresses yet. Support tickets, SLA warnings,
  failed captures and refunds, exceptions, failed imports and low stock reach a merchant by webhook only.
- **The satisfaction request** after a solved ticket is not sent: the event names no order to read a contact
  from, and there is no page to answer on. Ticket replies are support's own.
- **Payments that ended without an order** (S9) get no message: there is no contact to read.
- **Marketing** is not built. `platform.customers.v1` carries neither consent nor erasure yet, so nothing
  fills those replicas. Until then erasure rests on what orders answers.
- **Bounces and complaints** that arrive later are not received. Only an address the mail server refuses
  outright is suppressed.
- **SMS and push** templates can be written, but nothing carries them, so they cannot be activated.
- **One locale and UTC dates** for everybody. A merchant cannot switch one kind of message off. Emails are
  HTML only.
- **Retiring a template is final** (0002): that merchant cannot make another for the same key, locale and
  channel, and gets the shared one.
- **Keys** come from the environment, not a KMS. Secrets are not sealed again when a key changes.
- **Old partitions** are not dropped yet **[TARGET: 90 days]**.
- **The call to orders is HTTP, not gRPC** as Part 05 states.
