"""Fixtures for the NoSQL contract tests.

db/validate-nosql.sh starts one store at a time and exports its address (DYNAMODB_URL, REDIS_URL, ...).
The edge and cart contracts are parametrised over every key-value backend that is up, so the DynamoDB
and Redis adapters are held to exactly the same behaviour. Every test uses a fresh tenant ID, so tests
never see each other's keys and no clean-up is needed.
"""

from __future__ import annotations

import os
import sys
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

START_MS = 1_797_724_800_000      # 2026-12-20T00:00:00Z: tests run on a fixed, movable clock


class FakeClock:
    def __init__(self, now: int = START_MS):
        self.now = now
        self._lock = threading.Lock()

    def __call__(self) -> int:
        with self._lock:
            return self.now

    def advance(self, ms: int) -> None:
        with self._lock:
            self.now += ms


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def tenant() -> str:
    return str(uuid.uuid4())


def kv_backends() -> list[str]:
    return [b for b, env in (("dynamodb", "DYNAMODB_URL"), ("redis", "REDIS_URL")) if os.environ.get(env)]


@pytest.fixture(scope="session")
def dynamo_client():
    import boto3
    from commerceos_nosql.dynamo import create_tables

    client = boto3.client("dynamodb", endpoint_url=os.environ["DYNAMODB_URL"], region_name="us-east-1",
                          aws_access_key_id="local", aws_secret_access_key="local")   # DynamoDB Local ignores them
    create_tables(client, local=True)
    return client


@pytest.fixture(scope="session")
def redis_client():
    import redis

    client = redis.Redis.from_url(os.environ["REDIS_URL"])
    client.flushall()
    return client


def _make(kind: str, backend: str, request, clock):
    if backend == "dynamodb":
        from commerceos_nosql.dynamo import DynamoCarts, DynamoEdge
        cls = {"edge": DynamoEdge, "carts": DynamoCarts}[kind]
        return cls(request.getfixturevalue("dynamo_client"), clock=clock)
    from commerceos_nosql.redis_store import RedisCarts, RedisEdge
    cls = {"edge": RedisEdge, "carts": RedisCarts}[kind]
    return cls(request.getfixturevalue("redis_client"), clock=clock)


@pytest.fixture(params=kv_backends() or [pytest.param("none", marks=pytest.mark.skip("no key-value store running"))])
def backend(request) -> str:
    return request.param


@pytest.fixture
def edge(backend, request, clock):
    return _make("edge", backend, request, clock)


@pytest.fixture
def carts(backend, request, clock):
    return _make("carts", backend, request, clock)


WORKERS = int(os.environ.get("CONCURRENCY_WORKERS", "40"))


def race(fn, workers: int = WORKERS) -> list:
    """Run fn(i) in `workers` threads released at the same instant; return each result or exception."""
    barrier = threading.Barrier(workers)

    def run(i):
        barrier.wait()
        try:
            return fn(i)
        except Exception as e:      # the outcome is what is checked, failures included
            return e

    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(run, range(workers)))
