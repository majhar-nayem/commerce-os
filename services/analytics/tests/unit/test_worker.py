"""The worker's promise, against a fake consumer: nothing is committed before it is stored."""

from __future__ import annotations

import logging
import threading
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, cast

import pytest
from clickhouse_connect.driver.exceptions import OperationalError
from synthetic import Shop
from unit.test_service import ENV

from commerceos_analytics import config, projector
from commerceos_analytics.decode import Record
from commerceos_analytics.store import Progress, Store


class Stop(threading.Event):
    """Does not wait between two attempts."""

    def wait(self, timeout: float | None = None) -> bool:
        return self.is_set()


class FakeConsumer:
    def __init__(self, *_: Any, **__: Any) -> None:
        self.batches: list[list[Record]] = []
        self.committed_offsets: list[tuple[str, int, int]] = []

    def consume(self, _: int, timeout: float) -> list[Any]:
        return [
            SimpleNamespace(
                error=lambda: None,
                topic=lambda r=r: r.topic,
                partition=lambda r=r: r.partition,
                offset=lambda r=r: r.offset,
                value=lambda r=r: r.value,
                timestamp=lambda r=r: (1, int(r.timestamp.timestamp() * 1000)),
            )
            for r in (self.batches.pop(0) if self.batches else [])
        ]

    def commit(self, offsets: Sequence[Any], asynchronous: bool) -> None:
        self.committed_offsets += [(o.topic, o.partition, o.offset) for o in offsets]


class FakeProjector:
    def __init__(self, failures: int, stop: Stop | None = None) -> None:
        self.failures, self.stop, self.tries = failures, stop, 0

    def apply(self, _: Sequence[Record]) -> None:
        self.tries += 1
        if self.tries <= self.failures:
            if self.stop is not None:
                self.stop.set()
            raise OperationalError("connection refused")


def _worker(monkeypatch: pytest.MonkeyPatch, fake: FakeProjector, stop: Stop) -> tuple[projector.Worker, FakeConsumer]:
    consumer = FakeConsumer()
    monkeypatch.setattr(projector, "Consumer", lambda *_, **__: consumer)
    monkeypatch.setattr(projector, "AdminClient", lambda *_, **__: None)
    worker = projector.Worker(config.load(ENV), cast(projector.Projector, fake), cast(Store, None), stop)
    return worker, consumer


def test_offsets_are_committed_only_once_clickhouse_took_the_batch(monkeypatch: pytest.MonkeyPatch) -> None:
    shop, stop, fake = Shop(), Stop(), FakeProjector(failures=3)
    shop.order()
    worker, consumer = _worker(monkeypatch, fake, stop)
    consumer.batches = [shop.records]
    assert worker._step() == {"orders.v1"}
    assert fake.tries == 4
    assert consumer.committed_offsets == [("orders.v1", 0, shop.records[0].offset + 1)]


def test_a_stop_during_an_outage_leaves_the_batch_uncommitted(monkeypatch: pytest.MonkeyPatch) -> None:
    shop, stop = Shop(), Stop()
    shop.order()
    worker, consumer = _worker(monkeypatch, FakeProjector(failures=99, stop=stop), stop)
    consumer.batches = [shop.records]
    assert worker._step() == set()
    assert consumer.committed_offsets == []


def test_records_that_expired_unread_are_reported(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    shop = Shop()
    shop.order()
    _skipped, last = shop.order(), shop.order()
    assert last
    worker, consumer = _worker(monkeypatch, FakeProjector(failures=0), Stop())
    consumer.batches = [[shop.records[0]], [shop.records[2]]]
    worker._step()
    with caplog.at_level(logging.ERROR):
        worker._step()
    assert "records expired before they were projected" in caplog.text


def test_a_restart_keeps_the_as_of_that_was_reported_before(monkeypatch: pytest.MonkeyPatch) -> None:
    """Otherwise one unread record would make every role binding look unknown, and lock everybody out."""
    worker, _ = _worker(monkeypatch, FakeProjector(failures=0), Stop())
    before, reported = datetime.now(UTC) - timedelta(minutes=3), list[Progress]()
    store = SimpleNamespace(complete_up_to=lambda: {("a", 0): before}, report_progress=reported.extend)
    at = [("a", 0), ("a", 1)]
    monkeypatch.setattr(worker, "_store", store)
    assigned = [SimpleNamespace(topic=t, partition=p) for t, p in at]
    monkeypatch.setattr(worker, "_consumer", SimpleNamespace(assignment=lambda: assigned))
    monkeypatch.setattr(worker, "_ends", lambda *_: dict.fromkeys(at, 6))
    worker._positions = {p: projector._Position(5, projector.NEVER) for p in at}  # each one record behind
    worker._report_progress()
    assert [p.as_of for p in reported] == [before, projector.NEVER]
