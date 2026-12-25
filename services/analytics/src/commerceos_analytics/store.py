"""The projector's side of ClickHouse: inserts, the two states computed from their events, parked records and
progress. Every write can be repeated: rows collapse on their identity or on the highest version."""

from __future__ import annotations

import itertools
import uuid
from collections import defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import clickhouse_connect
from clickhouse_connect import common
from clickhouse_connect.driver.client import Client
from clickhouse_connect.driver.exceptions import DatabaseError, DataError

from .config import ClickHouse
from .decode import Record, Row

# Custom settings (SQL_tenant_id) are not in system.settings, so the driver would refuse to send them.
common.set_setting("invalid_setting_action", "send")
# One client serves many threads; a session would allow one query at a time.
common.set_setting("autogenerate_session_id", False)

_WRITE = {
    # A replay spans many months at once, and the tables are partitioned by month.
    "max_partitions_per_insert_block": 0,
    # Offsets are committed after an insert returns, and states are computed from what was just inserted: the
    # insert must be done by then, and one that looks like an earlier one must not be skipped.
    "async_insert": 0,
    "insert_deduplicate": 0,
}

Key = tuple[uuid.UUID, uuid.UUID, uuid.UUID]  # tenant, merchant, and the exception or ticket
Merchant = tuple[uuid.UUID, uuid.UUID]  # tenant, merchant

# Everything a rebuild empties; projector_parked is not among them.
# The roll-up sales_daily follows orders_state at its next refresh.
PROJECTIONS = (
    "projector_progress",
    "orders_state",
    "funnel_events",
    "stock_movement_fact",
    "support_ticket_events",
    "support_ticket_state",
    "exception_events",
    "exceptions_state",
    "recon_run_state",
    "reconciliation_records",
    "payout_state",
    "merchant_zones",
    "provider_accounts",
    "role_bindings",
)

# Server error codes that blame the data, not the server: CANNOT_PARSE_TEXT, TYPE_MISMATCH,
# ARGUMENT_OUT_OF_BOUND, VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE, VIOLATED_CONSTRAINT. Trying again cannot help.
_DATA_CODES = frozenset({6, 53, 69, 321, 469})


def connect(c: ClickHouse) -> Client:
    return clickhouse_connect.get_client(
        host=c.host,
        port=c.port,
        username=c.username,
        password=c.password,
        database=c.database,
        secure=c.secure,
        connect_timeout=5,
        send_receive_timeout=60,
    )


def is_data_error(err: Exception) -> bool:
    if isinstance(err, DataError):
        return True
    return isinstance(err, DatabaseError) and getattr(err, "code", None) in _DATA_CODES


@dataclass(frozen=True)
class Zone:
    version: int
    effective_at: datetime
    timezone: str


@dataclass(frozen=True)
class Parked:
    record: Record
    reason: str
    tenant: uuid.UUID
    merchant: uuid.UUID
    event_id: str
    event_type: str


@dataclass(frozen=True)
class Progress:
    topic: str
    partition: int
    next_offset: int
    end_offset: int
    as_of: datetime


_PARKED_COLUMNS = [
    "topic",
    "partition_no",
    "record_offset",
    "tenant_id",
    "merchant_id",
    "event_id",
    "event_type",
    "reason",
    "value",
    "parked_at",
    "version",
]

# The whole state from all of an exception's events. One whose `opened` has not arrived yet has no row.
# uuid order in ClickHouse is not time order, so ties on the instant are broken on the text of the UUIDv7.
_EXCEPTIONS = """
INSERT INTO exceptions_state
  (tenant_id, merchant_id, exception_id, opened_at, kind, status, amount_minor, currency, resolved_at, version)
SELECT tenant_id, merchant_id, exception_id,
       minIf(occurred_at, change = 'opened'),
       argMaxIf(kind, seq, change = 'opened'),
       multiIf(last_change = 'resolved', 'resolved', last_change = 'dismissed', 'dismissed', 'open') AS state,
       argMaxIf(assumeNotNull(amount_minor), seq, amount_minor IS NOT NULL),
       argMaxIf(currency, seq, amount_minor IS NOT NULL),
       if(state = 'open', NULL, argMaxIf(occurred_at, seq, change != 'occurred')),
       uniqExact(event_id)
FROM (
  SELECT *, (occurred_at, toString(event_id)) AS seq,
         argMaxIf(change, (occurred_at, toString(event_id)), change != 'occurred')
           OVER (PARTITION BY tenant_id, merchant_id, exception_id) AS last_change
  FROM exception_events
  WHERE (tenant_id, merchant_id, exception_id) IN {keys:Array(Tuple(UUID, UUID, UUID))}
)
GROUP BY tenant_id, merchant_id, exception_id, last_change
HAVING countIf(change = 'opened') > 0
"""

# A ticket as of its highest version, plus the breach and the score, which come in events of their own.
# The NULL checks are needed: greatest(0, NULL) is 0, which would call an unanswered ticket answered at once.
_TICKETS = """
INSERT INTO support_ticket_state
  (tenant_id, merchant_id, ticket_id, created_at, channel, priority, status, first_response_seconds,
   resolution_seconds, sla_breached, csat, version)
SELECT tenant_id, merchant_id, ticket_id,
       tupleElement(last, 1), tupleElement(last, 2), tupleElement(last, 3), tupleElement(last, 4),
       if(tupleElement(last, 5) IS NULL, NULL,
          toUInt32(greatest(0, dateDiff('second', tupleElement(last, 1), assumeNotNull(tupleElement(last, 5)))))),
       if(tupleElement(last, 6) IS NULL, NULL,
          toUInt32(greatest(0, dateDiff('second', tupleElement(last, 1), assumeNotNull(tupleElement(last, 6)))))),
       breached_ever, score, events
FROM (
  SELECT tenant_id, merchant_id, ticket_id,
         argMax((created_at, channel, priority, status, first_responded_at, solved_at),
                (ticket_version, toString(event_id))) AS last,
         max(breached) AS breached_ever,
         if(countIf(csat IS NOT NULL) = 0, NULL,
            argMaxIf(assumeNotNull(csat), (ticket_version, toString(event_id)), csat IS NOT NULL)) AS score,
         uniqExact(event_id) AS events
  FROM support_ticket_events
  WHERE (tenant_id, merchant_id, ticket_id) IN {keys:Array(Tuple(UUID, UUID, UUID))}
  GROUP BY tenant_id, merchant_id, ticket_id
)
"""


def _tuples(keys: Iterable[tuple[uuid.UUID, ...]]) -> list[tuple[str, ...]]:
    return [tuple(str(part) for part in key) for key in keys]


class Store:
    def __init__(self, client: Client) -> None:
        self._ch = client

    def insert(self, rows: Sequence[Row]) -> None:
        by_table: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for row in rows:
            by_table[row.table].append(row.values)
        for table, values in by_table.items():
            columns = list(values[0])
            self._insert(table, columns, [[v[c] for c in columns] for v in values])

    def _insert(self, table: str, columns: list[str], data: list[list[Any]]) -> None:
        self._ch.insert(table, data, column_names=columns, settings=_WRITE)

    def compute_exceptions(self, keys: set[Key]) -> None:
        self._compute(_EXCEPTIONS, keys)

    def compute_tickets(self, keys: set[Key]) -> None:
        self._compute(_TICKETS, keys)

    def _compute(self, sql: str, keys: set[Key]) -> None:
        # In chunks: the keys travel in the URL, whose length the server limits.
        for chunk in itertools.batched(sorted(keys), 400, strict=False):
            self._ch.command(sql, parameters={"keys": _tuples(chunk)}, settings=_WRITE)

    # ------------------------------------------------------------------------------------------------ time zones

    def zones(self, merchants: set[Merchant]) -> dict[Merchant, list[Zone]]:
        """Every version of these merchants' time zones, oldest first."""
        found: dict[Merchant, list[Zone]] = defaultdict(list)
        if merchants:
            rows = self._ch.query(
                "SELECT tenant_id, merchant_id, version, effective_at, timezone FROM merchant_zones FINAL "
                "WHERE (tenant_id, merchant_id) IN {m:Array(Tuple(UUID, UUID))} ORDER BY version",
                parameters={"m": _tuples(sorted(merchants))},
            ).result_rows
            for tenant, merchant, version, effective_at, timezone in rows:
                found[(tenant, merchant)].append(Zone(version, _utc(effective_at), timezone))
        return found

    def merchants_that_moved(self, since: datetime | None) -> set[Merchant]:
        """Merchants with more than one time zone in their history, changed since then (None: ever)."""
        rows = self._ch.query(
            "SELECT tenant_id, merchant_id FROM merchant_zones FINAL GROUP BY tenant_id, merchant_id "
            "HAVING uniqExact(timezone) > 1 AND max(recorded_at) >= {since:DateTime64(3, 'UTC')}",
            parameters={"since": since or datetime(1970, 1, 1, tzinfo=UTC)},
        ).result_rows
        return {(tenant, merchant) for tenant, merchant in rows}

    def orders_with_another_zone(
        self, merchant: Merchant, start: datetime, end: datetime, timezone: str, limit: int
    ) -> list[dict[str, Any]]:
        result = self._ch.query(
            "SELECT * FROM orders_state FINAL WHERE tenant_id = {t:UUID} AND merchant_id = {m:UUID} "
            "AND placed_at >= {a:DateTime64(3, 'UTC')} AND placed_at < {b:DateTime64(3, 'UTC')} "
            "AND merchant_tz != {z:String} ORDER BY order_id LIMIT {n:UInt32}",
            parameters={
                "t": str(merchant[0]),
                "m": str(merchant[1]),
                "a": start,
                "b": end,
                "z": timezone,
                "n": limit,
            },
        )
        # The driver returns UTC instants without a zone, which Python would take for the machine's local time.
        return [
            {k: _utc(v) if isinstance(v, datetime) else v for k, v in zip(result.column_names, row, strict=True)}
            for row in result.result_rows
        ]

    # -------------------------------------------------------------------------------------------- parked records

    def park(self, parked: Sequence[Parked], *, resolved: bool = False) -> None:
        if not parked:
            return
        now = datetime.now(UTC)
        self._insert(
            "projector_parked",
            _PARKED_COLUMNS,
            [
                [
                    p.record.topic,
                    p.record.partition,
                    p.record.offset,
                    p.tenant,
                    p.merchant,
                    p.event_id,
                    p.event_type,
                    p.reason,
                    p.record.value,
                    now,
                    2 if resolved else 1,
                ]
                for p in parked
            ],
        )

    def parked(self, after: tuple[str, int, int], limit: int, *, waiting_only: bool) -> list[Parked]:
        """Parked records in order after a position; waiting_only: those whose merchant is known by now, or whose
        facts file was not there."""
        waiting = (
            "AND (reason = 'facts_unavailable' OR reason = 'merchant_unknown' AND (tenant_id, merchant_id) IN "
            "(SELECT tenant_id, merchant_id FROM merchant_zones)) "
            if waiting_only
            else ""
        )
        rows = self._ch.query(
            # The bytes are read as hex: a String column that is not UTF-8 has no faithful text form.
            # `waiting` is one of the two constants above.
            "SELECT topic, partition_no, record_offset, hex(value), parked_at, reason, tenant_id, merchant_id, "  # noqa: S608
            "event_id, event_type FROM projector_parked FINAL "
            f"WHERE version = 1 {waiting}"
            "AND (topic, partition_no, record_offset) > ({t:String}, {p:Int32}, {o:Int64}) "
            "ORDER BY topic, partition_no, record_offset LIMIT {n:UInt32}",
            parameters={"t": after[0], "p": after[1], "o": after[2], "n": limit},
        ).result_rows
        return [Parked(Record(r[0], r[1], r[2], bytes.fromhex(r[3]), _utc(r[4])), *r[5:]) for r in rows]

    # -------------------------------------------------------------------------------------- progress and rebuild

    def report_progress(self, progress: Sequence[Progress]) -> None:
        if progress:
            now = datetime.now(UTC)
            self._insert(
                "projector_progress",
                ["topic", "partition_no", "next_offset", "end_offset", "as_of", "updated_at"],
                [[p.topic, p.partition, p.next_offset, p.end_offset, p.as_of, now] for p in progress],
            )

    def complete_up_to(self) -> dict[tuple[str, int], datetime]:
        """The as_of last reported for each partition."""
        rows = self._ch.query("SELECT topic, partition_no, as_of FROM projector_progress FINAL").result_rows
        return {(topic, partition): _utc(as_of) for topic, partition, as_of in rows}

    def truncate(self) -> None:
        # Records still parked stay where they are: the topics may no longer hold them. Resolved ones go, or they
        # would hide the same record when the replay parks it again.
        # Both rows of such a record go: the parked one may still be there, unmerged.
        self._ch.command(
            "DELETE FROM projector_parked WHERE (topic, partition_no, record_offset) IN "
            "(SELECT topic, partition_no, record_offset FROM projector_parked WHERE version = 2)"
        )
        for table in PROJECTIONS:
            self._ch.command(f"TRUNCATE TABLE {table}")


def _utc(t: datetime) -> datetime:
    return t.replace(tzinfo=UTC) if t.tzinfo is None else t.astimezone(UTC)
