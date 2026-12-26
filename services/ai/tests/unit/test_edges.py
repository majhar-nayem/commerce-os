"""Configuration, the consumed event, and what the logs may hold."""

from __future__ import annotations

import asyncio
import json
import logging
import sys
from typing import Any

import pytest
from commerceos.events.v1.envelope_pb2 import Envelope
from commerceos.exceptions.v1.events_pb2 import ResolutionProposed

from ai_service import config, consumer
from ai_service.answers import MODELS, SCHEMAS
from ai_service.consumer import PROPOSED, Poison, decode
from ai_service.main import JsonLines
from evals import world as w

TOKENS = {
    f"AI_{n}_TOKEN": f"{n.lower()}-" + "x" * 32
    for n in ("GATEWAY", "SERVICE", "EXCEPTIONS", "RECON", "INGESTION", "ORDERS", "PAYMENTS", "SUPPORT")
}
URLS = {f"AI_{n}_URL": f"http://{n.lower()}:8080/" for n in ("EXCEPTIONS", "RECON", "INGESTION", "ORDERS", "PAYMENTS", "SUPPORT")}
DATABASES = {"AI_DATABASE_URL": "postgres://a", "AI_MAINT_DATABASE_URL": "postgres://b"}
ENV = TOKENS | URLS | DATABASES | {"AI_PROVIDER": "anthropic", "AI_ANTHROPIC_API_KEY": "secret-value"}


def test_defaults() -> None:
    c = config.load(ENV)
    assert (c.model, c.effort, c.mode, c.http_host) == ("claude-opus-5-6", "medium", "all", "0.0.0.0")  # noqa: S104
    assert c.orders.url == "http://orders:8080"
    assert "secret-value" not in repr(c)
    assert "xxxx" not in repr(c)


@pytest.mark.parametrize(
    "over",
    [
        {"AI_PROVIDER": ""},
        {"AI_PROVIDER": "fake"},
        {"AI_PROVIDER": "fake", "AI_ENV": "prod"},
        {"AI_ANTHROPIC_API_KEY": ""},
        {"AI_MODEL": "claude-next"},
        {"AI_GATEWAY_TOKEN": "short"},
        {"AI_GATEWAY_TOKEN": TOKENS["AI_SERVICE_TOKEN"]},
        {"AI_INSECURE_NO_GATEWAY_TOKEN": "true"},
        {"AI_ORDERS_URL": "http://user:pass@orders"},
        {"AI_ORDERS_URL": "ftp://orders"},
        {"AI_INVESTIGATION_TIMEOUT": "forever"},
        {"AI_INVESTIGATION_MAX_STEPS": "1000"},
        {"AI_INVESTIGATION_MAX_COST_MICRO_USD": "\u0661"},
    ],
)
def test_refuses(over: dict[str, str]) -> None:
    with pytest.raises(config.ConfigError) as err:
        config.load(ENV | over)
    assert not [v for v in over.values() if len(v) > 6 and v in str(err.value)]  # the value is never echoed


def test_the_fake_is_for_local_use() -> None:
    assert config.load(ENV | {"AI_PROVIDER": "fake", "AI_ENV": "test"}).provider == "fake"


def event(type_: str = PROPOSED, envelope: dict[str, Any] | None = None, **over: str) -> bytes:
    p: dict[str, Any] = {"resolution_id": w.uid(1), "exception_id": w.EXCEPTION, "merchant_id": w.MERCHANT, "kind": "manual_match"}
    p |= {"proposed_by": w.USER, "suggested_by": f"ai:{w.uid(2)}"} | over
    env: dict[str, Any] = {"id": w.uid(3), "type": type_, "source": "exceptions", "tenant_id": w.TENANT, "merchant_id": w.MERCHANT} | (
        envelope or {}
    )
    return Envelope(**env, data=ResolutionProposed(**p).SerializeToString()).SerializeToString()


def test_decode() -> None:
    p = decode(event())
    assert p is not None
    assert (p.investigation_id, p.kind, p.proposed_by) == (w.uid(2), "manual_match", w.USER)
    assert decode(event("commerceos.exceptions.resolution.approved.v1")) is None
    assert decode(event(suggested_by="")) is None


@pytest.mark.parametrize(
    "value",
    [
        b"\xff\xff",
        event(suggested_by="ai:latest"),
        event(suggested_by=w.uid(2)),
        event(proposed_by="someone"),
        event(kind="Refund!"),
        event(envelope={"merchant_id": w.OTHER_MERCHANT}),
        event(envelope={"tenant_id": ""}),
    ],
)
def test_poison(value: bytes) -> None:
    with pytest.raises(Poison):
        decode(value)


def test_a_logged_error_does_not_quote_data() -> None:
    try:
        raise ValueError("customer@example.com paid 5000")
    except ValueError:
        line = JsonLines().format(logging.LogRecord("x", logging.ERROR, "f", 1, "it failed", None, sys.exc_info()))
    out = json.loads(line)
    assert out["error"] == "ValueError"
    assert "example.com" not in line


def test_schemas_and_models_describe_the_same_answers() -> None:
    def compare(schema: Any, model: Any) -> None:
        assert set(schema["properties"]) == set(schema["required"]) == set(model.model_fields)
        assert schema["additionalProperties"] is False

    for task, model in MODELS.items():
        compare(SCHEMAS[task], model)
    exc: Any = SCHEMAS["exception"]["properties"]
    fields: Any = MODELS["exception"].model_fields
    for name in ("claims", "hypotheses", "suggested_actions"):
        compare(exc[name]["items"], fields[name].annotation.__args__[0])


async def test_an_offset_is_committed_after_the_work_and_a_rebalance_does_not_stop_the_service(monkeypatch: pytest.MonkeyPatch) -> None:
    import aiokafka
    from aiokafka.errors import CommitFailedError

    done: list[str] = []
    stop = asyncio.Event()

    class Record:
        topic, partition, value = "exceptions.v1", 0, b""

        def __init__(self, offset: int) -> None:
            self.offset = offset

    class Broker:
        def __init__(self, *_: Any, **options: Any) -> None:
            assert options["enable_auto_commit"] is False

        async def start(self) -> None: ...

        async def stop(self) -> None:
            done.append("stopped")

        async def getmany(self, **_: Any) -> dict[Any, list[Record]]:
            return {aiokafka.TopicPartition("exceptions.v1", 0): [Record(7), Record(8), Record(9)]}

        async def commit(self, offsets: dict[Any, int]) -> None:
            done.append(f"commit {next(iter(offsets.values()))}")
            if done[-1] == "commit 8":
                raise CommitFailedError

    async def work(_: Any, __: Any, where: str, stop: asyncio.Event) -> bool:
        done.append(where[-1])
        if where.endswith("@9"):
            stop.set()
            return False  # stopping in the middle: not done, so not committed
        return True

    monkeypatch.setattr(aiokafka, "AIOKafkaConsumer", Broker)
    monkeypatch.setattr(consumer, "handle_until_done", work)
    await asyncio.wait_for(consumer.run(None, ("b:9092",), stop), 5)  # type: ignore[arg-type]
    assert done == ["7", "commit 8", "8", "commit 9", "9", "stopped"]


def test_an_impossible_time_does_not_block_the_partition() -> None:
    ids = {k: w.uid(i) for i, k in enumerate(("merchant_id", "exception_id", "resolution_id", "proposed_by"), 1)}
    msg = ResolutionProposed(kind="expected_later", suggested_by=f"ai:{w.uid(9)}")
    for k, v in ids.items():
        setattr(msg, k, v)
    data = msg.SerializeToString()
    env = Envelope(id=w.uid(8), type=PROPOSED, tenant_id=w.uid(7), merchant_id=ids["merchant_id"], data=data)
    env.occurred_at.seconds = 10**12
    with pytest.raises(Poison):
        decode(env.SerializeToString())
