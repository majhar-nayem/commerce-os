"""The whole service as a process, against a real broker: consume, commit, restart, rebuild, stop."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import date

import pytest
from confluent_kafka import Consumer, Producer, TopicPartition
from confluent_kafka.admin import AdminClient, NewTopic  # type: ignore[attr-defined]
from stack import PASSWORD, Stack
from synthetic import Shop, make_world

from commerceos_analytics.decode import ORDERS, TOPICS, Record
from commerceos_analytics.reports import Period

BROKERS = os.environ.get("ANALYTICS_TEST_KAFKA_BROKERS", "")
pytestmark = pytest.mark.skipif(not BROKERS, reason="no Kafka broker")

HOST = os.environ.get("ANALYTICS_TEST_CLICKHOUSE_HOST", "")
YEAR = Period(date(2026, 12, 1), date(2027, 2, 28), "UTC")


@pytest.fixture(scope="module")
def group() -> str:
    admin = AdminClient({"bootstrap.servers": BROKERS})
    for created in admin.create_topics([NewTopic(t, 3, 1) for t in TOPICS]).values():
        created.result(timeout=30)
    return f"analytics-{uuid.uuid4()}"


def produce(records: list[Record]) -> None:
    producer = Producer({"bootstrap.servers": BROKERS, "enable.idempotence": True})
    for r in records:
        producer.produce(r.topic, value=r.value, key=str(uuid.uuid4()))  # any partition: any order
    assert producer.flush(30) == 0


def _env(group: str, **change: str) -> dict[str, str]:
    return {
        **os.environ,
        "ANALYTICS_MODE": "all",
        "ANALYTICS_KAFKA_BROKERS": BROKERS,
        "ANALYTICS_KAFKA_GROUP": group,
        "ANALYTICS_CLICKHOUSE_URL": f"http://api:{PASSWORD}@{HOST}:8123/default",
        "ANALYTICS_PROJECTOR_CLICKHOUSE_URL": f"http://projector:{PASSWORD}@{HOST}:8123/default",
        "ANALYTICS_GATEWAY_TOKEN": "g" * 32,
        "ANALYTICS_SERVICE_TOKEN": "s" * 32,
        "ANALYTICS_HTTP_PORT": "18080",
        "ANALYTICS_OBJECT_DIR": "/tmp",  # these worlds bring no files
        **change,
    }


@contextmanager
def service(group: str) -> Iterator[subprocess.Popen[str]]:
    process = subprocess.Popen(
        [sys.executable, "-m", "commerceos_analytics"], env=_env(group), stderr=subprocess.PIPE, text=True
    )
    try:
        until(ready, "the service to be ready")
        yield process
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()


def ready() -> bool:
    try:
        with urllib.request.urlopen("http://127.0.0.1:18080/readyz", timeout=2) as r:
            return bool(r.status == 200)
    except (urllib.error.URLError, OSError):
        return False


def until(true: Callable[[], bool], what: str, seconds: float = 45) -> None:
    end = time.monotonic() + seconds
    while not true():
        assert time.monotonic() < end, f"timed out waiting for {what}"
        time.sleep(0.2)


def stop(process: subprocess.Popen[str]) -> str:
    started = time.monotonic()
    process.send_signal(signal.SIGTERM)
    _, log = process.communicate(timeout=30)
    assert process.returncode == 0, log
    assert time.monotonic() - started < 15
    return log


def rebuild(group: str) -> int:
    command = [sys.executable, "-m", "commerceos_analytics", "rebuild"]
    return subprocess.run(command, env=_env(group), capture_output=True, timeout=60, check=False).returncode


def caught_up(stack: Stack, shop: Shop) -> Callable[[], bool]:
    def check() -> bool:
        fresh = stack.reader.freshness(shop.tenant, list(TOPICS))
        ends = stack.admin.query("SELECT count(), countIf(next_offset >= end_offset) FROM projector_progress FINAL")
        return not fresh.lagging and ends.result_rows == [(3 * len(TOPICS), 3 * len(TOPICS))]

    return check


def committed(group: str) -> int:
    consumer = Consumer({"bootstrap.servers": BROKERS, "group.id": group})
    parts = consumer.committed([TopicPartition(t, p) for t in TOPICS for p in range(3)], timeout=20)
    consumer.close()
    return sum(max(p.offset, 0) for p in parts)


def test_consume_restart_and_rebuild(stack: Stack, group: str) -> None:
    world = make_world(42, orders_per_shop=100)
    shop = world.shops[0]
    stack.store.truncate()
    records = world.records
    expected = {k: v for k, v in world.sales.items() if k[0] == shop.merchant}

    def sales() -> dict[tuple[uuid.UUID, date, str], list[int]]:
        zone = stack.reader.timezone(shop.tenant, shop.merchant)
        if zone is None:
            return {}
        _, rows = stack.reader.run("sales", shop.tenant, shop.merchant, YEAR, 3600)
        return {
            (shop.merchant, date.fromisoformat(r["day"]), r["currency"]): [
                r["orders"],
                r["gross_minor"],
                r["discount_minor"],
                r["refunded_minor"],
            ]
            for r in rows
        }

    produce(records[: len(records) // 2])
    with service(group) as running:
        until(caught_up(stack, shop), "the first half")
        assert rebuild(group) == 1  # refused while the projector runs
        log = stop(running)
        assert '"msg": "stopped"' in log
        assert "integration@" not in log  # no password in a log
    assert committed(group) == len(records) // 2

    produce(records[len(records) // 2 :])
    produce(records[: len(records) // 4])  # delivered again
    broken = Record(ORDERS, 0, 0, b"\xff\xff", records[0].timestamp)
    produce([broken])
    with service(group) as running:
        until(lambda: sales() == expected, "every order of both halves", 90)
        # Not the reported progress: until the first report it is still what the last process said. And poison does
        # not hold up its partition.
        until(lambda: committed(group) == len(records) + len(records) // 4 + 1, "the second half")
        stop(running)
    assert len([p for p in stack.reader.projection(shop.tenant)["parked"] if not p["attributed"]]) == 1

    assert rebuild(group) == 0
    assert sales() == {}
    assert len([p for p in stack.reader.projection(shop.tenant)["parked"] if not p["attributed"]]) == 1  # kept
    assert stack.reader.freshness(shop.tenant, list(TOPICS)).as_of is None
    with service(group) as running:
        until(lambda: sales() == expected, "the rebuild", 90)
        stop(running)
