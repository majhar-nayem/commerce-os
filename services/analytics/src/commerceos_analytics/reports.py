"""The reports: named queries over the projections, never SQL from a caller.

Every query runs as the role analytics_api with SQL_tenant_id set, so ClickHouse's row policies admit one tenant
only, and filters on the tenant and the merchant itself: two layers. Amounts are integer minor units, always
grouped by currency and never summed across currencies. Sums are taken in 128 bits, so they cannot wrap around."""

from __future__ import annotations

import csv
import io
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from clickhouse_connect.driver.client import Client

from .decode import CHECKOUT, EXCEPTIONS, NIL, ORDERS, RUNS, STOCK, TENANCY, TICKETS

MAX_DAYS = 366
MAX_ROWS = 10_000
# One caller's expensive question must not take the server away from everybody else.
_LIMITS = {
    "max_execution_time": 10,
    "max_memory_usage": 500_000_000,
    "max_threads": 4,
    "max_concurrent_queries_for_user": 50,
}

Columns = tuple[str, ...]
RowDict = dict[str, Any]


@dataclass(frozen=True)
class Period:
    """Business days, both included, in the merchant's time zone (M7.3)."""

    first: date
    last: date
    timezone: str

    @property
    def start(self) -> datetime:
        return self._midnight(self.first)

    @property
    def end(self) -> datetime:
        """The first instant after the period."""
        return self._midnight(self.last + timedelta(days=1))

    def _midnight(self, day: date) -> datetime:
        return datetime.combine(day, time.min, ZoneInfo(self.timezone)).astimezone(UTC)


@dataclass(frozen=True)
class Freshness:
    as_of: datetime | None  # None: the projector has never caught up with one of the topics
    lagging: bool
    parked: int  # records of this tenant that wait or could not be read: the figures miss them


@dataclass(frozen=True)
class Report:
    topics: tuple[str, ...]  # whose freshness decides the report's
    columns: Columns
    sql: str
    money: frozenset[str] = frozenset()
    missing: str = ""  # what a reader could expect here and the events do not tell


class TooLarge(Exception):
    """The answer has more rows than one report may hold."""


_SALES = """
SELECT toString(placed_date) AS day, currency, count() AS orders, sum(items) AS items_sold,
       sum(toInt128(o.total_minor)) AS gross_minor, sum(toInt128(o.discount_minor)) AS discount_minor,
       sum(toInt128(o.refunded_minor)) AS refunded_minor,
       sum(toInt128(o.total_minor) - toInt128(o.refunded_minor)) AS net_minor
FROM orders_state AS o FINAL
WHERE tenant_id = {tenant:UUID} AND merchant_id = {merchant:UUID} AND o.status != 'cancelled'
  AND placed_date BETWEEN {first:Date} AND {last:Date}
  -- The same days as instants, two days wider on both sides, so that only their partitions are read.
  AND placed_at >= {start:DateTime64(3, 'UTC')} - INTERVAL 2 DAY
  AND placed_at < {end:DateTime64(3, 'UTC')} + INTERVAL 2 DAY
GROUP BY placed_date, currency ORDER BY placed_date, currency
"""

# A session counts when it started a checkout in the period, and in a later step when it got there within the
# window, in order. The last start may be just before the period ends, so steps are read one window further.
_FUNNEL = """
SELECT tupleElement(s, 1) AS step, tupleElement(s, 2) AS sessions
FROM (
  SELECT [('checkout_started', countIf(level >= 1)), ('payment_submitted', countIf(level >= 2)),
          ('order_placed', countIf(level >= 3))] AS steps
  FROM (
    SELECT session_id, windowFunnel({window:UInt32})(toDateTime(occurred_at, 'UTC'),
             step = 'checkout_started' AND occurred_at < {end:DateTime64(3, 'UTC')},
             step = 'payment_submitted', step = 'order_placed') AS level
    FROM funnel_events FINAL
    WHERE tenant_id = {tenant:UUID} AND merchant_id = {merchant:UUID}
      AND occurred_at >= {start:DateTime64(3, 'UTC')}
      AND occurred_at < {end:DateTime64(3, 'UTC')} + toIntervalSecond({window:UInt32})
    GROUP BY session_id
  )
) ARRAY JOIN steps AS s
"""

# Merged tickets are counted, and shown apart, because whether they belong in the volume is open (WF-41).
_SUPPORT = """
SELECT if(grouping(channel) = 1, 'all', toString(channel)) AS channel_,
       if(grouping(priority) = 1, 'all', toString(priority)) AS priority_,
       count() AS tickets, countIf(status = 'merged') AS merged, countIf(status IN ('solved', 'closed')) AS solved,
       -- Tickets without an answer are NULL, which the median leaves out.
       quantileExact(0.5)(first_response_seconds) AS first_response_median,
       quantileExact(0.5)(resolution_seconds) AS resolution_median,
       countIf(sla_breached = 1) AS sla_breached_tickets,
       count(csat) AS csat_responses, sum(ifNull(csat, 0)) AS csat_sum
FROM support_ticket_state FINAL
WHERE tenant_id = {tenant:UUID} AND merchant_id = {merchant:UUID}
  AND created_at >= {start:DateTime64(3, 'UTC')} AND created_at < {end:DateTime64(3, 'UTC')}
GROUP BY GROUPING SETS ((), (channel, priority))
HAVING tickets > 0
ORDER BY channel_ = 'all' DESC, channel_, priority_
"""

_STOCK = """
SELECT toString(variant_id) AS variant, toString(location_id) AS location, kind, count() AS movements,
       sum(toInt64(quantity)) AS units
FROM stock_movement_fact FINAL
WHERE tenant_id = {tenant:UUID} AND merchant_id = {merchant:UUID}
  AND occurred_at >= {start:DateTime64(3, 'UTC')} AND occurred_at < {end:DateTime64(3, 'UTC')}
GROUP BY variant_id, location_id, kind ORDER BY variant, location, kind
"""

# One row per run. Runs are not added up: open items are carried from one run to the next.
_RECONCILIATION = """
SELECT toString(run_id), toString(scope_id), as_of, completed_at,
       items, matched, matched_with_variance, proposed, unmatched, duplicate, excluded, findings
FROM recon_run_state FINAL
WHERE tenant_id = {tenant:UUID} AND merchant_id = {merchant:UUID}
  AND completed_at >= {start:DateTime64(3, 'UTC')} AND completed_at < {end:DateTime64(3, 'UTC')}
ORDER BY completed_at DESC, run_id
"""

# The latest verdict on each record of the period. A bank line has a date and no time; everything else happened
# at an instant, which belongs to a day in the merchant's time zone.
_MATCHING = """
SELECT toString(scope_id) AS scope, kind, currency, outcome, count() AS records,
       sum(toInt128(r.amount_minor)) AS amount_minor,
       sum(toInt128(r.variance_minor)) AS variance_minor, toString(argMax(run_id, run_seq)) AS last_run
FROM reconciliation_records AS r FINAL
WHERE tenant_id = {tenant:UUID} AND merchant_id = {merchant:UUID}
  AND (occurred_at >= {start:DateTime64(3, 'UTC')} AND occurred_at < {end:DateTime64(3, 'UTC')}
       OR booked_on BETWEEN {first:Date32} AND {last:Date32})
GROUP BY scope, kind, currency, outcome ORDER BY scope, kind, currency, outcome
"""

_PROVIDERS = """
LEFT ANY JOIN (SELECT account_id, toString(provider) AS name FROM provider_accounts FINAL
               WHERE tenant_id = {tenant:UUID} AND merchant_id = {merchant:UUID}) AS a USING (account_id)
"""

# One row per payout and scope, without payouts that failed or were taken out. The parts, the unexplained residual among
# them, add up to the payout, to the minor unit.
_PAYOUTS = f"""
SELECT toString(scope_id) AS scope, toString(payout_date) AS day,
       if(a.name = '', 'unknown', a.name) AS provider, payout_id, currency, status,
       p.amount_minor AS payout_minor,
       arraySum(c -> toInt128(if(c.1 = 'capture', c.2, 0)), components) AS captures_minor,
       arraySum(c -> toInt128(if(c.1 IN ('refund', 'refund_failure'), c.2, 0)), components) AS refunds_minor,
       arraySum(c -> toInt128(if(c.1 = 'fee', c.2, 0)), components) AS fees_minor,
       arraySum(c -> toInt128(if(c.1 IN ('dispute', 'dispute_reversal'), c.2, 0)), components) AS disputes_minor,
       toInt128(p.amount_minor) - p.residual_minor
         - captures_minor - refunds_minor - fees_minor - disputes_minor AS other_minor,
       p.residual_minor AS residual, toString(run_id) AS run
FROM payout_state AS p FINAL {_PROVIDERS}
WHERE tenant_id = {{tenant:UUID}} AND merchant_id = {{merchant:UUID}}
  AND payout_date BETWEEN {{first:Date32}} AND {{last:Date32}}
  AND status NOT IN ('not_paid', 'excluded')
ORDER BY scope, payout_date, provider, payout_id, account_id
"""  # noqa: S608 - _PROVIDERS is the constant above

_PAYOUT_COMPONENTS = f"""
SELECT toString(scope_id) AS scope, if(a.name = '', 'unknown', a.name) AS provider, currency,
       part.1 AS component, count() AS payouts,
       sum(toUInt64(part.3)) AS records, sum(toInt128(part.2)) AS total,
       toString(argMax(run_id, run_seq)) AS last_run
FROM payout_state AS p FINAL
ARRAY JOIN arrayConcat(components, if(residual_minor = 0, [], [('residual', residual_minor, 0)])) AS part
{_PROVIDERS}
WHERE tenant_id = {{tenant:UUID}} AND merchant_id = {{merchant:UUID}}
  AND payout_date BETWEEN {{first:Date32}} AND {{last:Date32}}
  AND status NOT IN ('not_paid', 'excluded')
GROUP BY scope, provider, currency, component ORDER BY scope, provider, currency, component
"""  # noqa: S608 - _PROVIDERS is the constant above

_EXCEPTIONS = """
SELECT kind, status, currency, count() AS exceptions, sum(toInt128(e.amount_minor)) AS amount_minor,
       min(opened_at) AS oldest
FROM exceptions_state AS e FINAL
WHERE tenant_id = {tenant:UUID} AND merchant_id = {merchant:UUID}
  AND opened_at >= {start:DateTime64(3, 'UTC')} AND opened_at < {end:DateTime64(3, 'UTC')}
GROUP BY kind, status, currency ORDER BY kind, status, currency
"""

_OLD_RUNS = "what only runs from before recon published its facts have said is missing"

REPORTS: Mapping[str, Report] = {
    "sales": Report(
        (TENANCY, ORDERS),
        ("day", "currency", "orders", "items", "gross_minor", "discount_minor", "refunded_minor", "net_minor"),
        _SALES,
        frozenset({"gross_minor", "discount_minor", "refunded_minor", "net_minor"}),
    ),
    "funnel": Report(
        (TENANCY, CHECKOUT),
        ("step", "sessions"),
        _FUNNEL,
        missing="checkouts paid in full by gift card or store credit that failed are missing from payment_submitted",
    ),
    "support": Report(
        (TENANCY, TICKETS),
        (
            "channel",
            "priority",
            "tickets",
            "merged",
            "solved",
            "first_response_median_seconds",
            "resolution_median_seconds",
            "sla_breached",
            "csat_responses",
            "csat_sum",
        ),
        _SUPPORT,
    ),
    "stock": Report((TENANCY, STOCK), ("variant_id", "location_id", "kind", "movements", "units"), _STOCK),
    "reconciliation": Report(
        (TENANCY, RUNS),
        (
            "run_id",
            "scope_id",
            "run_as_of",
            "completed_at",
            "items",
            "matched",
            "matched_with_variance",
            "proposed",
            "unmatched",
            "duplicate",
            "excluded",
            "findings",
        ),
        _RECONCILIATION,
    ),
    "matching": Report(
        (TENANCY, RUNS),
        ("scope_id", "kind", "currency", "outcome", "records", "amount_minor", "variance_minor", "last_run_id"),
        _MATCHING,
        frozenset({"amount_minor", "variance_minor"}),
        missing=_OLD_RUNS,
    ),
    "payouts": Report(
        (TENANCY, RUNS),
        (
            "scope_id",
            "payout_date",
            "provider",
            "payout_id",
            "currency",
            "status",
            "payout_minor",
            "captures_minor",
            "refunds_minor",
            "fees_minor",
            "disputes_minor",
            "other_minor",
            "residual_minor",
            "run_id",
        ),
        _PAYOUTS,
        frozenset(
            {
                "payout_minor",
                "captures_minor",
                "refunds_minor",
                "fees_minor",
                "disputes_minor",
                "other_minor",
                "residual_minor",
            }
        ),
        missing=_OLD_RUNS,
    ),
    "payout_components": Report(
        (TENANCY, RUNS),
        ("scope_id", "provider", "currency", "component", "payouts", "records", "amount_minor", "last_run_id"),
        _PAYOUT_COMPONENTS,
        frozenset({"amount_minor"}),
        missing=_OLD_RUNS,
    ),
    "exceptions": Report(
        (TENANCY, EXCEPTIONS),
        ("kind", "status", "currency", "exceptions", "amount_minor", "oldest_opened_at"),
        _EXCEPTIONS,
        frozenset({"amount_minor"}),
        missing="an exception that came back with another amount counts with the amount last announced",
    ),
}


class Reader:
    """The query side of ClickHouse. One client serves all request threads."""

    def __init__(self, client: Client, lag_warning: timedelta, now: Callable[[], datetime] | None = None) -> None:
        self._ch = client
        self._lag = lag_warning
        self._now = now or (lambda: datetime.now(UTC))

    def query(self, tenant: uuid.UUID, sql: str, parameters: Mapping[str, Any]) -> Sequence[Sequence[Any]]:
        settings = {"SQL_tenant_id": str(tenant), **_LIMITS}
        params = {"tenant": str(tenant), **parameters}
        return self._ch.query(sql, parameters=params, settings=settings).result_rows

    def ping(self) -> None:
        self._ch.query("SELECT 1")

    def roles(self, tenant: uuid.UUID, principal_type: str, principal: uuid.UUID, merchant: uuid.UUID) -> set[str]:
        """The roles held over the merchant, tenant-wide ones included."""
        rows = self.query(
            tenant,
            "SELECT DISTINCT role FROM role_bindings FINAL WHERE tenant_id = {tenant:UUID} AND revoked = 0 "
            "AND principal_type = {type:String} AND principal_id = {id:UUID} "
            "AND (merchant_id IS NULL OR merchant_id = {merchant:UUID})",
            {"type": principal_type, "id": str(principal), "merchant": str(merchant)},
        )
        return {str(r[0]) for r in rows}

    def timezone(self, tenant: uuid.UUID, merchant: uuid.UUID) -> str | None:
        """The merchant's time zone today; None when the tenant has no such merchant."""
        rows = self.query(
            tenant,
            "SELECT timezone FROM merchant_zones FINAL WHERE tenant_id = {tenant:UUID} "
            "AND merchant_id = {merchant:UUID} ORDER BY version DESC LIMIT 1",
            {"merchant": str(merchant)},
        )
        return str(rows[0][0]) if rows else None

    def freshness(self, tenant: uuid.UUID, topics: Sequence[str]) -> Freshness:
        seen = {
            str(topic): _utc(as_of)
            for topic, as_of in self.query(
                tenant,
                "SELECT topic, min(as_of) FROM projector_progress FINAL "
                "WHERE topic IN {topics:Array(String)} GROUP BY topic",
                {"topics": list(topics)},
            )
        }
        parked = self.query(
            tenant,
            "SELECT count() FROM (SELECT topic, partition_no, record_offset FROM projector_parked "
            "WHERE tenant_id = {tenant:UUID} AND topic IN {topics:Array(String)} "
            "GROUP BY topic, partition_no, record_offset HAVING max(version) = 1)",
            {"topics": list(topics)},
        )[0][0]
        oldest = min(seen.values()) if len(seen) == len(set(topics)) else None
        as_of = oldest if oldest is not None and oldest.year > 1970 else None
        return Freshness(as_of, as_of is None or self._now() - as_of > self._lag, int(parked))

    def run(
        self, name: str, tenant: uuid.UUID, merchant: uuid.UUID, period: Period, window_seconds: int
    ) -> tuple[Freshness, list[RowDict]]:
        report = REPORTS[name]
        # Freshness first: the figures are then at least as fresh as the stamp says.
        fresh = self.freshness(tenant, report.topics)
        parameters: dict[str, Any] = {"merchant": str(merchant), "start": period.start, "end": period.end}
        if name in ("sales", "matching", "payouts", "payout_components"):  # reports over calendar dates
            parameters |= {"first": period.first, "last": period.last}
        if name == "funnel":
            parameters |= {"window": window_seconds}
        rows = self.query(tenant, f"{report.sql} LIMIT {MAX_ROWS + 1}", parameters)
        if len(rows) > MAX_ROWS:
            raise TooLarge
        return fresh, [dict(zip(report.columns, map(_plain, row), strict=True)) for row in rows]

    def projection(self, tenant: uuid.UUID) -> dict[str, Any]:
        """For operators: how far each partition is, and what is parked for this tenant or for none."""
        progress = self.query(
            tenant,
            "SELECT topic, partition_no, next_offset, end_offset, as_of, updated_at FROM projector_progress FINAL "
            "ORDER BY topic, partition_no",
            {},
        )
        parked: list[RowDict] = []
        for owner in (tenant, NIL):  # a record too broken to name its tenant belongs to the nil one
            rows = self.query(
                owner,
                "SELECT topic, partition_no, record_offset, any(event_id), any(event_type), argMax(reason, parked_at), "
                "min(parked_at) FROM projector_parked WHERE tenant_id = {tenant:UUID} "
                "GROUP BY topic, partition_no, record_offset HAVING max(version) = 1 "
                "ORDER BY topic, partition_no, record_offset LIMIT 100",
                {},
            )
            columns = ("topic", "partition", "offset", "event_id", "event_type", "reason", "parked_at")
            found = [dict(zip(columns, map(_plain, r), strict=True), attributed=owner != NIL) for r in rows]
            if owner == NIL:  # it may be another tenant's: say where it is, and nothing it claims about itself
                found = [{**p, "event_id": "", "event_type": ""} for p in found]
            parked += found
        names = ("topic", "partition", "next_offset", "end_offset", "as_of", "updated_at")
        return {"progress": [dict(zip(names, map(_plain, r), strict=True)) for r in progress], "parked": parked}


def _utc(t: datetime) -> datetime:
    return t.replace(tzinfo=UTC) if t.tzinfo is None else t.astimezone(UTC)


def rfc3339(t: datetime) -> str:
    return _utc(t).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _plain(value: Any) -> Any:
    return rfc3339(value) if isinstance(value, datetime) else value


def wire(name: str, rows: Sequence[RowDict]) -> list[RowDict]:
    """Rows for JSON: amounts as decimal strings (M2.3), since a JSON number loses digits beyond 2^53."""
    money = REPORTS[name].money
    return [{k: str(v) if k in money else v for k, v in row.items()} for row in rows]


def _cell(value: Any) -> str:
    """A spreadsheet runs a cell that starts with one of these as a formula. Numbers are written as they are."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    text = str(value)
    return f"'{text}" if text.lstrip(" ").startswith(("=", "+", "-", "@", "\t", "\r", "\n")) else text


def to_csv(name: str, stamp: Mapping[str, Any], rows: Sequence[RowDict]) -> str:
    """The report as RFC 4180 CSV. Every line carries the stamp, so a copied line still says what it is."""
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\r\n")
    writer.writerow([*stamp, *REPORTS[name].columns])
    prefix = [_cell(v) for v in stamp.values()]
    for row in rows:
        writer.writerow(prefix + [_cell(row[c]) for c in REPORTS[name].columns])
    return out.getvalue()
