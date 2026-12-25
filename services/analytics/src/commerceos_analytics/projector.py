"""The projector: Kafka records in, ClickHouse rows out.

Offsets are committed only after a batch is stored, so a crash repeats records and never loses one, and every
write may be repeated. A record that cannot be projected is parked with its bytes and a reason. ClickHouse being
away is not the record's fault: the batch waits and is tried again."""

from __future__ import annotations

import itertools
import logging
import threading
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

from clickhouse_connect.driver.exceptions import ClickHouseError
from confluent_kafka import Consumer, KafkaError, KafkaException, Message, TopicPartition
from confluent_kafka.admin import AdminClient, OffsetSpec  # type: ignore[attr-defined]

from .config import Config
from .decode import NIL, TENANCY, TOPICS, Event, Facts, Poison, Record, Row, decode
from .facts import FactsError, FactsStore
from .store import Merchant, Parked, Progress, Store, Zone, is_data_error

log = logging.getLogger("analytics.projector")

NEVER = datetime(1970, 1, 1, tzinfo=UTC)
_FOREVER = datetime(2200, 1, 1, tzinfo=UTC)
_RETRY_CHUNK = 100  # a parked record may be a megabyte
_RESTAMP_CHUNK = 5_000
_FACTS_CHUNK = 5_000
_TENANCY_TABLES = ("merchant_zones", "role_bindings", "provider_accounts")


def zone_at(zones: Sequence[Zone], at: datetime) -> str | None:
    """The time zone in force at an instant: the latest version by then, else the first one known."""
    if not zones:
        return None
    by_then = [z for z in zones if z.effective_at <= at]
    return (max(by_then, key=lambda z: z.version) if by_then else min(zones, key=lambda z: z.version)).timezone


def _stamp(row: Row, timezone: str) -> Row:
    day = row.values["placed_at"].astimezone(ZoneInfo(timezone)).date()
    return Row(row.table, {**row.values, "merchant_tz": timezone, "placed_date": day})


def _parked(record: Record, reason: str, event: Event | None = None, poison: Poison | None = None) -> Parked:
    if event is not None:
        return Parked(record, reason, event.tenant, event.merchant, str(event.id), event.type)
    e = poison.envelope if poison is not None else None

    def readable(value: str) -> uuid.UUID:
        try:
            return uuid.UUID(value)
        except ValueError:
            return NIL

    if e is None:
        return Parked(record, reason, NIL, NIL, "", "")
    return Parked(record, reason, readable(e.tenant_id), readable(e.merchant_id), e.id[:64], e.type[:200])


class Projector:
    """Applies records to the store. Knows nothing about Kafka."""

    def __init__(self, store: Store, facts: FactsStore, stopping: Callable[[], bool] = lambda: False) -> None:
        self._store = store
        self._facts = facts
        self._stopping = stopping  # long work ends early; what is left is done at the next start

    def apply(self, records: Sequence[Record]) -> None:
        parked = self._project(records)
        self._store.park(parked)
        for p in parked:
            log.error(
                "record parked",
                extra={
                    "topic": p.record.topic,
                    "partition": p.record.partition,
                    "offset": p.record.offset,
                    "reason": p.reason,
                    "event_id": p.event_id,
                },
            )

    def _project(self, records: Sequence[Record]) -> list[Parked]:
        """Stores what the records say and returns the ones that could not be projected."""
        try:
            return self._store_all(records)
        except ClickHouseError as err:
            if not is_data_error(err):
                raise
            if len(records) > 1:  # one bad row refuses the whole insert: find it, and store the others
                half = len(records) // 2
                return self._project(records[:half]) + self._project(records[half:])
            try:
                return [_parked(records[0], "refused_by_store", decode(records[0].topic, records[0].value))]
            except Poison as p:
                return [_parked(records[0], p.reason, poison=p)]

    def _store_all(self, records: Sequence[Record]) -> list[Parked]:
        parked: list[Parked] = []
        rows: list[Row] = []
        orders: list[tuple[Record, Event, Row]] = []
        runs: list[tuple[Record, Event, Facts]] = []
        for record in records:
            try:
                event = decode(record.topic, record.value)
            except Poison as p:
                parked.append(_parked(record, p.reason, poison=p))
                continue
            if event.facts is not None:
                runs.append((record, event, event.facts))
            for row in event.rows:
                if row.table == "orders_state":
                    orders.append((record, event, row))
                else:
                    rows.append(row)

        # Tenancy first: an order in this batch may need the merchant in this batch.
        tenancy = [r for r in rows if r.table in _TENANCY_TABLES]
        self._store.insert(tenancy)
        facts = [r for r in rows if r.table not in _TENANCY_TABLES]
        zones = self._store.zones({(e.tenant, e.merchant) for _, e, _ in orders})
        for record, event, row in orders:
            timezone = zone_at(zones.get((event.tenant, event.merchant), []), row.values["placed_at"])
            if timezone is None:
                # Its business day is not known yet, and a guess would be a wrong figure nobody notices.
                parked.append(_parked(record, "merchant_unknown", event))
            else:
                facts.append(_stamp(row, timezone))
        self._store.insert(facts)

        for record, event, claim in runs:
            try:
                for chunk in itertools.batched(self._facts.rows(claim), _FACTS_CHUNK, strict=False):
                    self._store.insert(chunk)
            except FactsError as err:
                # The run's counts are stored; its verdicts and payouts are missing, and the reports say so.
                parked.append(_parked(record, err.reason, event))

        def keys(table: str, column: str) -> set[tuple[uuid.UUID, uuid.UUID, uuid.UUID]]:
            return {
                (r.values["tenant_id"], r.values["merchant_id"], r.values[column]) for r in facts if r.table == table
            }

        self._store.compute_exceptions(keys("exception_events", "exception_id"))
        self._store.compute_tickets(keys("support_ticket_events", "ticket_id"))
        return parked

    def retry_parked(self, *, waiting_only: bool) -> int:
        """Projects parked records that can be projected by now; returns how many."""
        done = 0
        after = ("", -1, -1)
        while not self._stopping() and (batch := self._store.parked(after, _RETRY_CHUNK, waiting_only=waiting_only)):
            last = batch[-1].record
            after = (last.topic, last.partition, last.offset)
            left = {(p.record.topic, p.record.partition, p.record.offset): p for p in self._project_known(batch)}
            fixed, changed = [], []
            for p in batch:
                now = left.get((p.record.topic, p.record.partition, p.record.offset))
                if now is None:
                    fixed.append(p)
                elif now.reason != p.reason:  # or a facts file that is there and wrong would be waited for forever
                    changed.append(now)
            self._store.park(fixed, resolved=True)
            self._store.park(changed)
            done += len(fixed)
        if done:
            log.info("parked records projected", extra={"records": done})
        return done

    def _project_known(self, batch: Sequence[Parked]) -> list[Parked]:
        known = [p.record for p in batch if p.record.topic in TOPICS]
        return self._project(known) + [p for p in batch if p.record.topic not in TOPICS]

    def restamp(self, since: datetime | None) -> int:
        """Moves orders to the right business day after a time-zone change that arrived later than they did, so
        the tables do not depend on which topic was faster. Returns how many orders moved."""
        moved = 0
        merchants = self._store.merchants_that_moved(since)
        for merchant, zones in self._store.zones(merchants).items():
            moved += self._restamp_merchant(merchant, zones)
        if moved:
            log.info("orders moved to another business day", extra={"orders": moved})
        return moved

    def _restamp_merchant(self, merchant: Merchant, zones: Sequence[Zone]) -> int:
        moved = 0
        edges = [NEVER, *sorted({z.effective_at for z in zones}), _FOREVER]
        for start, end in itertools.pairwise(edges):
            timezone = zone_at(zones, start)
            if timezone is None:
                continue
            while not self._stopping() and (
                rows := self._store.orders_with_another_zone(merchant, start, end, timezone, _RESTAMP_CHUNK)
            ):
                self._store.insert([_stamp(Row("orders_state", r), timezone) for r in rows])
                moved += len(rows)
        return moved


@dataclass
class _Position:
    next_offset: int
    last: datetime  # when the last applied record was written to its topic


class Worker:
    """Drives a Projector from Kafka until it is told to stop."""

    PROGRESS_EVERY = 5.0
    SWEEP_EVERY = 60.0
    SWEEP_AFTER_TENANCY = 1.0  # orders may be waiting for the merchant that just arrived

    def __init__(self, cfg: Config, projector: Projector, store: Store, stop: threading.Event) -> None:
        self._projector = projector
        self._store = store
        self._stop = stop
        self._batch = cfg.batch_size
        self._positions: dict[tuple[str, int], _Position] = {}
        self._swept = datetime.now(UTC)
        self._consumer = Consumer(
            {
                "bootstrap.servers": cfg.kafka_brokers,
                "group.id": cfg.kafka_group,
                "client.id": "analytics-projector",
                "enable.auto.commit": False,
                "auto.offset.reset": "earliest",
                "allow.auto.create.topics": False,
                "topic.metadata.refresh.interval.ms": 30_000,  # a topic created later is picked up
                "max.poll.interval.ms": 600_000,
            },
            logger=log,
        )
        self._admin = AdminClient({"bootstrap.servers": cfg.kafka_brokers, "client.id": "analytics-projector"})

    def run(self) -> None:
        try:
            self._consumer.subscribe(
                list(TOPICS), on_assign=self._assigned, on_revoke=self._revoked, on_lost=self._revoked
            )
            # A newer version of this service may understand what an older one parked.
            self._until_done("retry of parked records", lambda: self._projector.retry_parked(waiting_only=False))
            self._until_done("restamp", lambda: self._projector.restamp(None))
            progress_due = sweep_due = time.monotonic()
            while not self._stop.is_set():
                topics = self._step()
                now = time.monotonic()
                if TENANCY in topics:
                    sweep_due = min(sweep_due, now + self.SWEEP_AFTER_TENANCY)
                if now >= sweep_due:
                    self._until_done("sweep", self._sweep)
                    sweep_due = now + self.SWEEP_EVERY
                if now >= progress_due:
                    self._until_done("progress", self._report_progress)
                    progress_due = now + self.PROGRESS_EVERY
        finally:
            self._consumer.close()

    def _step(self) -> set[str]:
        """Projects one batch; returns the topics it came from."""
        records: list[Record] = []
        for message in self._consumer.consume(self._batch, timeout=1.0):
            err = message.error()
            if err is None:
                records.append(_record(message))
            elif err.fatal():
                raise KafkaException(err)
            else:
                log.warning("kafka", extra={"code": err.name()})
        if not records or not self._until_done("batch", lambda: self._projector.apply(records)):
            return set()  # nothing to do, or stopping: uncommitted records are delivered again
        for r in records:
            before = self._positions.get((r.topic, r.partition))
            if before is not None and r.offset > before.next_offset:
                _report_gap(r.topic, r.partition, r.offset - before.next_offset)
            self._positions[(r.topic, r.partition)] = _Position(r.offset + 1, r.timestamp)
        done = {(r.topic, r.partition): r.offset + 1 for r in records}
        try:
            self._consumer.commit(
                offsets=[TopicPartition(t, p, offset) for (t, p), offset in done.items()], asynchronous=False
            )
        except KafkaException as e:
            # Usually a partition that moved meanwhile: its new owner repeats the records, which changes nothing.
            log.warning("offset commit failed", extra={"code": _code(e)})
        return {r.topic for r in records}

    def _sweep(self) -> None:
        # Changes since the last sweep that worked, with some overlap; a start looks at everything.
        now = datetime.now(UTC)
        self._projector.retry_parked(waiting_only=True)
        self._projector.restamp(self._swept - timedelta(minutes=10))
        self._swept = now

    def _until_done(self, what: str, work: Callable[[], object]) -> bool:
        """Repeats the work until ClickHouse takes it. False: the process is stopping first."""
        delay = 1.0
        while True:
            try:
                work()
                return True
            except ClickHouseError as err:
                # The message may quote rows, so only its kind and code are logged.
                code = getattr(err, "code", None)
                log.error("%s failed; retrying", what, extra={"error": type(err).__name__, "code": code})
                if self._stop.wait(delay):
                    return False
                delay = min(delay * 2, 30.0)

    def _assigned(self, _consumer: Consumer, partitions: list[TopicPartition]) -> None:
        # Before the first record is read: afterwards nobody could tell that older ones had expired.
        try:
            self._locate([(p.topic, p.partition) for p in partitions])
        except KafkaException as e:
            log.warning("cannot read where the partitions stand", extra={"code": _code(e)})

    def _revoked(self, _consumer: Consumer, partitions: list[TopicPartition]) -> None:
        for p in partitions:
            self._positions.pop((p.topic, p.partition), None)

    def _report_progress(self) -> None:
        # Before asking for the ends: whatever was written up to now is below the answers.
        now = datetime.now(UTC)
        assigned = [(tp.topic, tp.partition) for tp in self._consumer.assignment()]
        try:
            ends = self._ends(assigned, OffsetSpec.latest())  # type: ignore[no-untyped-call]
            self._locate([at for at in assigned if at not in self._positions])
        except KafkaException as e:
            log.warning("cannot read the topics' ends", extra={"code": _code(e)})
            return  # the last reported as_of stays, and grows old
        if any(self._positions[at].last == NEVER for at in ends):
            # Nothing read here yet since the start: what was complete before still is.
            before = self._store.complete_up_to()
            for at in ends:
                if self._positions[at].last == NEVER:
                    self._positions[at].last = before.get(at, NEVER)
        progress = []
        for (topic, partition), end in ends.items():
            position = self._positions[(topic, partition)]
            as_of = now if position.next_offset >= end else position.last
            progress.append(Progress(topic, partition, position.next_offset, end, as_of))
        self._store.report_progress(progress)

    def _ends(self, partitions: Sequence[tuple[str, int]], which: OffsetSpec) -> dict[tuple[str, int], int]:
        """One request for all partitions, on a connection of its own: on the consumer's, each question would wait
        behind a long poll."""
        if not partitions:
            return {}
        asked = self._admin.list_offsets({TopicPartition(t, p): which for t, p in partitions}, request_timeout=5.0)
        return {(tp.topic, tp.partition): found.result(timeout=10).offset for tp, found in asked.items()}

    def _locate(self, partitions: Sequence[tuple[str, int]]) -> None:
        """Where a partition stands from which nothing was read yet."""
        if not partitions:
            return
        starts = self._ends(partitions, OffsetSpec.earliest())  # type: ignore[no-untyped-call]
        for tp in self._consumer.committed([TopicPartition(t, p) for t, p in partitions], timeout=5.0):
            low = starts[(tp.topic, tp.partition)]
            if 0 <= tp.offset < low:
                _report_gap(tp.topic, tp.partition, low - tp.offset)
            self._positions[(tp.topic, tp.partition)] = _Position(max(tp.offset, low), NEVER)


def _report_gap(topic: str, partition: int, records: int) -> None:
    log.error(
        "records expired before they were projected; the figures miss them",
        extra={"topic": topic, "partition": partition, "records": records},
    )


def _record(m: Message) -> Record:
    topic, partition, offset = m.topic(), m.partition(), m.offset()
    if topic is None or partition is None or offset is None:
        raise RuntimeError("a consumed message has no position")
    value = m.value()
    _, millis = m.timestamp()
    at = datetime.fromtimestamp(max(millis, 0) / 1000, UTC)
    return Record(topic, partition, offset, value if isinstance(value, bytes) else b"", at)


def _code(e: KafkaException) -> str:
    err = e.args[0] if e.args else None
    return str(err.name()) if isinstance(err, KafkaError) else type(e).__name__


class RebuildRefused(Exception):
    """The projector still runs."""


def rebuild(cfg: Config, store: Store) -> None:
    """Empties the projections and makes the projector start from the beginning of the topics. Figures are
    missing until it caught up, and what the topics no longer hold cannot come back."""
    admin = AdminClient({"bootstrap.servers": cfg.kafka_brokers})
    _refuse_while_running(admin, cfg.kafka_group)
    # The offsets go first. A failure after that leaves full tables and a replay, which is harmless; emptied
    # tables with the old offsets would stay empty.
    try:
        admin.delete_consumer_groups([cfg.kafka_group])[cfg.kafka_group].result(timeout=30)
    except KafkaException as e:
        if _code(e) != "GROUP_ID_NOT_FOUND":
            raise
    store.truncate()
    # One that started meanwhile may have committed offsets for rows that were emptied again.
    _refuse_while_running(admin, cfg.kafka_group, "a projector started meanwhile, and the tables are empty")


def _refuse_while_running(admin: AdminClient, group: str, what: str = "a projector is running") -> None:
    if admin.describe_consumer_groups([group])[group].result(timeout=30).members:
        raise RebuildRefused(f"{what}: stop every projector, then run the rebuild again")
