# CommerceOS

**The open-source commerce platform that can prove where every unit of money went**, from checkout to
bank deposit: explained, replayable and auditable.

[![ci](https://github.com/majhar-nayem/commerce-os/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/majhar-nayem/commerce-os/actions/workflows/ci.yml)
![Go](https://img.shields.io/badge/Go-00ADD8?logo=go&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white)
![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL_18-4169E1?logo=postgresql&logoColor=white)

A shop's orders, its payment provider and its bank rarely agree to the last cent, and finding out why is
usually somebody's spreadsheet. CommerceOS is a whole store (catalog, checkout, payments, orders,
fulfilment, returns and support) with reconciliation built in, so the answer is part of the system.

Take all of it, or only **CommerceOS Reconcile**, beside the store you already have: a command-line tool
for CSV exports, or a service you host yourself.

| The shop | The console |
|---|---|
| ![A product in the demo shop, with its colours, price and stock](docs/images/shop.webp) | ![A payout that is 250.00 short: its payments and fees, what should have been paid out and what was](docs/images/console.webp) |

> **Status: under construction, not for production yet.** All 18 modules are on `main` and tested, but the
> only payment and carrier connections tried so far are sandboxes. [What is missing](#status) is listed below.

## Try it

With Docker and about 5 GB of memory:

```bash
git clone https://github.com/majhar-nayem/commerce-os.git
cd commerce-os
deploy/compose/up.sh
```

| | |
|---|---|
| **Shop** | http://localhost:3001: the code `WELCOME10` takes 10% off |
| **Console** | http://localhost:3000: sign in as `amina`, the admin; the password is `DEMO_PASSWORD` in `deploy/compose/.env` |
| **Mail** | http://localhost:8025: every letter the shop sends stays here |

Everything in it is synthetic, and no money moves. A tour of a few minutes:

1. Buy something in the shop. The payment form asks how the bank should answer.
2. In the console, open a ticket about the order and ask for a refund. A large one waits for a second person.
3. Open **Exceptions** for the merchant Demo Shop: two weeks of files with mistakes planted in them, each
   with the records that were compared and the check that failed.

The other people of the demo, and what is wrong in its books: [deploy/compose](deploy/compose/README.md).

**Reconciliation alone** needs Go and nothing else:

```bash
cd examples/recon
go run ../../services/recon/cmd/cos reconcile reconcile.json --out report/
go run ../../services/recon/cmd/cos replay report/manifest.json
```

The second command runs the same inputs again and proves that the result is the same. More:
[the `cos` CLI](services/recon/README.md).

## What is different about it

- **Every payout is explained.** Orders, provider transactions, payouts and bank lines are matched, each
  payout is taken apart to its components, and whatever is left over is a finding with a reason.
- **Every run can be repeated.** A run is a pure function of its inputs, rules and engine version, pinned by
  a fingerprint. The same fingerprint gives the same result.
- **Money is never a floating-point number.** Amounts are whole minor units with a currency, and the money
  libraries pass one shared set of [test vectors](contracts/money).
- **The database keeps the rules.** Overselling, overlapping prices, spending a gift card twice and reading
  another tenant's rows are refused by constraints and row-level security, and tested under concurrency.
- **Two people for risky decisions.** Whoever proposes a resolution or a large refund cannot approve it, and
  the audit log is a chain of hashes that can be checked.
- **AI explains and suggests; it does not decide.** Every figure it shows comes from a recorded read of
  another service, and it cannot move money.
- **No card data.** Card details go into the payment provider's own form and never reach these services.

## How it is built

Services own their data, call each other for what must be known now, and announce what happened through
Kafka. Each event is written in the same transaction as the change it reports (a transactional outbox).

```mermaid
flowchart TB
  shopper([Shopper]) --> storefront
  staff([Staff]) --> console
  storefront --> edge
  console --> edge
  edge["<b>edge</b><br/>sign-in and public API"]

  edge --> sell["<b>Selling</b><br/>catalog · pricing · inventory<br/>checkout · orders · payments · fulfilment"]
  edge --> care["<b>Customers</b><br/>support · dispatcher"]
  edge --> books["<b>Books</b><br/>ingestion · recon · exceptions"]
  edge --> platform["<b>platform</b><br/>tenants · roles · audit"]

  sell <--> kafka[["Kafka: domain events"]]
  care <--> kafka
  books <--> kafka
  platform <--> kafka
  kafka --> analytics["<b>analytics</b><br/>reports"]
```

`ai` is not in the picture: it reads from the services it explains, and changes nothing in them.

| Service | What it owns | Built with |
|---|---|---|
| [`edge`](services/edge/README.md) | the one door from outside: sign-in, sessions and known routes | TypeScript, Redis |
| [`platform`](services/platform/README.md) | tenants, merchants, people, roles, API keys, customers' accounts, the audit chain | TypeScript |
| [`tenancy-replica`](services/tenancy-replica/README.md) | each service's own copy of who may do what | Go |
| [`catalog`](services/catalog/README.md) | products, categories, publishing, search | Go, OpenSearch |
| [`pricing`](services/pricing/README.md) | prices, tax, delivery rates, promotions, gift cards, and the quote engine | TypeScript |
| [`inventory`](services/inventory/README.md) | stock, reservations, the movement ledger | Go |
| [`checkout`](services/checkout/README.md) | carts and the purchase saga | TypeScript |
| [`payments`](services/payments/README.md) | charges, captures and refunds; the only service that moves money | Go |
| [`orders`](services/orders/README.md) | orders, cancellations, returns, refunds over several tenders | TypeScript |
| [`fulfilment`](services/fulfilment/README.md) | parcels, labels, tracking, pickups | Go |
| [`support`](services/support/README.md) | tickets, time limits, macros, the evidence beside each ticket | TypeScript |
| [`dispatcher`](services/dispatcher/README.md) | messages to customers, signed webhooks | Go |
| [`ingestion`](services/ingestion/README.md) | files and records from shops, providers and banks | Go |
| [`recon`](services/recon/README.md) | matching, payouts explained, the `cos` CLI | Go |
| [`exceptions`](services/exceptions/README.md) | what a person has to look at, and what they decided | TypeScript |
| [`ai`](services/ai/README.md) | investigations and draft answers, grounded in recorded reads | Python |
| [`analytics`](services/analytics/README.md) | sales, funnel, support and stock reports | Python, ClickHouse |

People use two apps: the [`storefront`](apps/storefront/README.md) (Next.js) and the
[`console`](apps/console/README.md) (React) for the books, orders, tickets, catalog, stock and settings.
Each service that keeps records has a PostgreSQL 18 database of its own; analytics has ClickHouse.

```
apps/        the storefront and the console
services/    one folder per service, each with a README of its guarantees and open points
libs/        shared libraries: money, the matching engine, the outbox
contracts/   event schemas (Protocol Buffers) and the money test vectors
db/          each service's schema, and the tests of its rules
deploy/      the local stack and its demo data
docs/        the specification and the decision records
examples/    files to reconcile with the CLI
```

## Working on it

```bash
pnpm install && pnpm build      # TypeScript, once
pnpm typecheck && pnpm test     # TypeScript, without a database
db/validate.sh                  # every schema and its rules, on a throwaway PostgreSQL
services/pricing/scripts/integration.sh    # one service against real dependencies; every service has this script
apps/console/scripts/e2e.sh     # browser tests, with the stack running on fresh data
```

[CI](.github/workflows/ci.yml) runs these for each pull request, and starts the whole stack.

The [specification](docs/spec/README.md) comes first: where code and specification disagree, one of them is
a bug. Good places to begin:

- [Critical evaluation](docs/spec/00-critical-evaluation.md): why reconciliation, and what already exists
- [User workflows](docs/spec/02-user-workflows.md): 41 workflows, with the tests that prove their rules
- [Domain model](docs/spec/05-domain-model.md) and [database design](docs/spec/08-database-design.md)
- [Money, rounding and time](docs/spec/money-and-rounding.md)
- [Decision records](docs/adr/README.md): why services from the first day, and why one of them moves the money

## Status

Not there yet:

- **Real connections.** The payment provider and the carrier are sandboxes; mail goes to a local catcher.
- **A real model.** In the local stack AI answers from fixed rules. The adapter for Anthropic's API has only met a
  fake of it.
- **Pages for parcels and reports.** Fulfilment and analytics run in the stack and answer through the API, but the
  console does not show them yet.
- **Deployment** beyond Docker Compose, and measured performance. No benchmark is published until it has
  been measured.
- **The specification's** later parts, on architecture, security and operations.

Each service's README ends with its own open points.

## License

[Apache License 2.0](LICENSE). It covers the code, not the CommerceOS name.
