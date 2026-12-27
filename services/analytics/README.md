# analytics

Sales, checkout funnel, support, stock and reconciliation figures, for one merchant at a time. A projector
turns the other services' events into ClickHouse tables, and a query API serves named reports from them. It
is a read model: nothing here is the record of anything, and every table can be thrown away and rebuilt.

Spec: Part 02 WF-41 and WF-14, Part 05 §5.14.11 (INV-AN-1), Part 08 §8.20, DDL `db/nosql/clickhouse/`.

## How it fits together

```
platform.tenancy.v1 ──► time zones, accounts, role bindings ──┐
orders.v1 ────────────► one row per order, highest version    │
checkout.v1 ──────────► one row per funnel step               ├─► ClickHouse ──► /v1 reports, JSON or CSV
inventory.stock.v1 ───► one row per movement                  │     (one tenant per query)
support.tickets.v1 ───► every event, then the ticket's state  │
recon.runs.v1 ────────► one row per live run                  │
  └► its facts file ──► verdict per record, payout breakdowns │
exceptions.v1 ────────► every event, then the state ──────────┘
```

- **Reading events** (`decode.py`). A pure function from one record to rows. Whatever cannot be right (an
  unknown time zone, a currency that is not one, another merchant's order) is refused here with a reason.
- **Projecting** (`projector.py`). A batch is stored first and its offsets are committed after, so a crash
  repeats records and never loses one. Each write can be repeated. If ClickHouse is away the batch waits; it
  is not the records' fault.
- **Parked records.** A record that cannot be projected is kept with its bytes and a reason, and counted on
  every report it could have changed. All of them are tried again when the service starts.
- **The business day.** An order belongs to the day it was in the merchant's time zone when it was placed.
  Events may arrive in any order, so an order whose merchant is not known yet waits instead of getting a
  guessed day, and orders are moved when a time-zone change arrives after them.
- **What a run found** (`facts.py`). A run's event names a file in the object store: the verdict on each record
  and the breakdown of each payout. The file is checked whole, against the hash in the event and line by line,
  before the first row is stored. The latest run of a scope that spoke of a record or payout counts, by the run's
  `as_of`, whatever order the events come in. A file that is not there yet is tried again every minute, and until then the
  event counts as parked. Bank lines have a date and no time, so no time zone ever moves them.
- **States without a version** (`store.py`). An exception's events carry no version, and a ticket's breach and
  score come in events of their own. All their events are kept, and the state is computed from all of them.
- **Reports** (`reports.py`). Fixed SQL with parameters. Amounts are integer minor units, always per currency.
- **As of.** Every report says up to when its figures are complete: the last moment the projector saw the end
  of every partition the report depends on. Older than `ANALYTICS_LAG_WARNING`, it says `lagging`.

## What protects what

| Rule | Where |
|---|---|
| Nothing counted twice, any order of events | `ReplacingMergeTree` on the event's or movement's ID, or the highest version, read with `FINAL` |
| A rebuild gives the same tables (INV-AN-1) | tested: a random history, shuffled and one third delivered twice, compared table by table |
| Figures tie out to the minor unit | tested: every report against totals added up while the history was made |
| One tenant | row policies on `SQL_tenant_id`, then the query's own filter; without a tenant ClickHouse refuses |
| One merchant | the caller's role binding: none for the merchant is 404, the wrong role is 403; bindings too old to trust are 503 |
| The API cannot write, the projector cannot change the schema | roles `analytics_api` and `analytics_projector` |
| No spreadsheet formulas in an export | text cells that start like one get a leading `'` |
| Personal data | none is stored: the customer ID in order events is dropped, tickets carry times and scores only |

## API

`GET /v1/merchants/{m}/reports/{name}?from=2026-12-01&to=2026-12-31` (gateway token and asserted identity;
users and API keys). Days are the merchant's, both included, at most 366. `format=csv` gives a file.

| Report | What a row is | Roles by default |
|---|---|---|
| `sales` | a day and currency: orders, items, gross, discount, refunded, net, without cancelled orders | `admin`, `order_manager`, `merchandiser`, `approver`, `reconciler` |
| `funnel` | a step: checkout sessions that got there within `window_seconds` (default 3600) | `admin`, `order_manager`, `merchandiser` |
| `support` | channel and priority, and all together: tickets, medians, breaches, CSAT count and sum | `admin`, `support_lead` |
| `stock` | variant, location and kind of movement: units, negative when they leave | `admin`, `inventory_manager`, `order_manager`, `merchandiser` |
| `reconciliation` | a completed live run: its ID, scope, as-of time and counts | those who read exceptions |
| `matching` | scope, kind of record, currency and outcome: how many records, their amount, and the variance: accepted in a match, only suggested where the outcome is `proposed`. A match rate is `matched` and `matched_with_variance` over all | those who read exceptions |
| `payouts` | a scope's payout, without failed, canceled and excluded ones: its amount and what it is made of, with the residual nothing explains; the parts add up to it | those who read exceptions |
| `payout_components` | scope, provider, currency and component (`fee`, `capture`, …): payouts, records, amount | those who read exceptions |
| `exceptions` | type, status and currency: how many, their amount, the oldest | those who read exceptions |

Records count in the period they happened in, payouts on the date the provider gave, and each says which run said
so. Matching counts each record: an order and its payment are two. Scopes may share an account and judge it by
different rules, so these three reports answer per scope: do not add scopes up.

A refund counts on the day the order was placed. `discount_minor` is zero or negative, as in orders. Amounts
are strings in JSON, because a JSON number loses digits beyond 2^53. More than 10,000 rows is an error (422),
not a cut answer.

`GET /internal/v1/projection` (service token) shows the progress per partition and what is parked.

## Rebuilding

Stop every projector, empty the tables, start it again:

```bash
python -m commerceos_analytics rebuild
```

The facts files must still be in the object store. It refuses while a projector is still in the consumer
group. Time zones and role bindings are rebuilt too, so
until they are read again the API answers 503 or 404. Records still
parked stay, but whatever else the topics no longer keep cannot come back.

## Configuration

| Variable | Meaning |
|---|---|
| `ANALYTICS_MODE` | `api`, `worker` or `all` (default) |
| `ANALYTICS_CLICKHOUSE_URL` | `http(s)://user:password@host:port/database`, a login with the role `analytics_api` |
| `ANALYTICS_PROJECTOR_CLICKHOUSE_URL` | the same for `analytics_projector` |
| `ANALYTICS_KAFKA_BROKERS` / `ANALYTICS_KAFKA_GROUP` | the group defaults to `analytics.projector` |
| `ANALYTICS_GATEWAY_TOKEN` / `ANALYTICS_SERVICE_TOKEN` | at least 32 characters, different |
| `ANALYTICS_HTTP_HOST` / `ANALYTICS_HTTP_PORT` | `0.0.0.0`, `8080` |
| `ANALYTICS_OBJECT_DIR` | the object store shared with recon, read only (`worker`, `all`) |
| `ANALYTICS_LAG_WARNING` | default `10m` |
| `ANALYTICS_ROLES_MAX_AGE` | default `24h`: when the role bindings are older, every report answers 503 |
| `ANALYTICS_BATCH_SIZE` | records per insert, default `1000` |
| `ANALYTICS_ROLES_<REPORT>` | who may read a report, for example `ANALYTICS_ROLES_SALES=admin,viewer` |

## Tests

This is the repository's first Python service: a `uv` project with `ruff`, strict `mypy` and `pytest`.

```bash
uv run --project services/analytics --directory services/analytics pytest
```

```bash
services/analytics/scripts/integration.sh
```

The integration suite needs only Docker. It runs against ClickHouse with the real DDL and a real Kafka broker,
with synthetic events built from the real contracts in the shapes the producing services publish. The
[stack](../../deploy/compose/README.md) runs it with those services, and a
[browser test](../../apps/console/e2e/parcels.spec.ts) reads the sales report there after a purchase.

## Open

- **Who may read commerce analytics** is not decided in the spec (WF-41). The roles above are those that
  already work with the same facts; they are set in one place (`config.py`) and by environment.
- **Not defined by the spec, so not offered:** average order value (which amount, which rounding), stock
  turnover (needs daily stock and a unit cost), totals across currencies, cohorts.
- **To confirm:** the funnel's window (one hour), first response in calendar time, and merged tickets, which
  count in the volume and are also shown apart.
- **Events from before `covers_total` and the reopened amount** keep the old gaps: a failed checkout that gift
  cards paid in full is missing from the payment step, and a reopened exception keeps the amount last
  announced. Deploy analytics before checkout and exceptions; what it read too early needs a rebuild.
- **The funnel starts at the checkout.** No event says that a cart was opened.
- **Sales by channel** are not possible: every order comes from the storefront today, and `orders.v1` does not
  name a channel, so it is stored as `unknown`.
- **Runs from before recon wrote facts files** have counts only. What they alone said about a record or payout is
  missing from `matching`, `payouts` and `payout_components`, and the answers state it. An installation from
  before these reports needs a rebuild once, or accounts it already read past show the provider as `unknown`.
- **Many very large runs in one batch**, as in a rebuild, are stored before the offsets are committed. More than
  ten minutes of that and Kafka gives the partition away, and the batch starts over: use a smaller
  `ANALYTICS_BATCH_SIZE` then.
- **A balanced payout that the provider sends again, changed,** comes back as unexplained, here as in recon
  itself: its transactions were settled by the earlier run (WF-19, open in recon).
- **WF-14, not built:** unsettled captures by age, the resolution log for auditors, the journal export. `run_stats`
  stays empty: no event carries a run's duration or partitions.
- **Exceptions** are open, resolved or dismissed here. The steps in between are not announced.
- **Refunds given as store credit** for a return are not in `refunded_minor`, which adds up the tenders.
- **No customer IDs** are stored until erasure (S8) can reach these tables. Cohorts need both.
- **Beyond the topics' retention** a rebuild cannot go back; snapshots are not decided.
- **Not built:** XLSX and PDF, scheduled reports.
