"""Audit entries (WF-15) and the relay that publishes them, against PostgreSQL. The Kafka producer is a fake."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any, ClassVar

import aiokafka
import pytest
from commerceos.events.v1.envelope_pb2 import Envelope
from commerceos.platform.v1.events_pb2 import AuditRecorded

from ai_service import audit, http, relay, store
from evals import world as w
from tests.integration.test_service import COST, GATEWAY, MAINT, SERVICE, Shop, new_id
from tests.integration.test_service import shop as shop

IP, REQUEST = "203.0.113.9", new_id()
FROM = {"x_client_ip": IP, "x_correlation_id": REQUEST}


async def entries(shop: Shop) -> list[tuple[Envelope, AuditRecorded]]:
    found = await shop.sql(
        "SELECT payload FROM outbox_events WHERE tenant_id = %s AND topic = %s AND partition_key = %s ORDER BY id",
        shop.tenant, audit.TOPIC, shop.tenant,
    )  # fmt: skip
    envelopes = [Envelope.FromString(bytes(r[0])) for r in found]
    return [(e, AuditRecorded.FromString(e.data)) for e in envelopes]


async def test_every_write_leaves_one_entry(shop: Shop) -> None:
    seen = 0
    covered: set[str] = set()

    async def write(user: str, method: str, path: str, body: Any, **headers: str) -> Any:
        r = await shop.call(method, path, user, body, **(FROM | headers))
        return r.status_code, r.json()

    async def none() -> None:
        assert len(await entries(shop)) == seen

    async def recorded(route: str, action: str, user: str, subject: str, details: dict[str, Any], merchant: str = w.MERCHANT) -> None:
        nonlocal seen
        found = await entries(shop)
        assert len(found) == seen + 1
        env, rec = found[-1]
        assert (rec.action, rec.actor_type, rec.actor_id) == (f"ai.{action}", "user", user)
        assert f"{rec.subject_type}:{rec.subject_id}" == subject
        assert (env.merchant_id, rec.request_id, env.correlation_id) == (merchant, REQUEST, REQUEST)
        assert rec.client_ip == ("" if route.startswith("/internal/") else IP)
        assert json.loads(rec.details_json) == details
        seen += 1
        covered.add(route)

    on = {"enabled": True, "daily_cost_limit_micro_usd": 10 * COST}
    assert (await write(shop.reconciler, "PUT", "/v1/ai/settings", on))[0] == 403
    assert (await write(shop.boss, "PUT", "/v1/ai/settings", {"enabled": False, "daily_cost_limit_micro_usd": 0}))[0] == 200
    await none()  # as it was
    was = {"previous_enabled": False, "previous_daily_cost_limit_micro_usd": 0}
    assert (await write(shop.boss, "PUT", "/v1/ai/settings", on))[0] == 200
    await recorded("/v1/ai/settings", "settings.updated", shop.boss, f"settings:{shop.tenant}", on | was, "")
    assert (await write(shop.boss, "PUT", "/v1/ai/settings", on))[0] == 200
    await none()

    question, key = {"exception_id": w.EXCEPTION}, {"idempotency_key": "key-00000001"}
    assert (await write(shop.viewer, "POST", "/v1/investigations", question, **key))[0] == 403
    await none()
    status, asked = await write(shop.reconciler, "POST", "/v1/investigations", question, **key)
    assert status == 202
    about = {"exception_id": w.EXCEPTION, "model": "fake-rules-1", "cost_limit_micro_usd": COST}
    await recorded("/v1/investigations", "investigation.requested", shop.reconciler, f"investigation:{asked['id']}", about)
    assert (await write(shop.reconciler, "POST", "/v1/investigations", question, **key))[0] == 200  # a replay
    assert (await write(shop.reconciler, "POST", "/v1/investigations", question, idempotency_key="key-00000002"))[0] == 409
    await shop.work()
    await none()  # what the service does by itself

    suggestion = (await shop.read(asked["id"]))["suggested_actions"][0]["id"]
    path = f"/v1/investigations/{asked['id']}/suggestions/{suggestion}/discard"
    assert (await write(shop.viewer, "POST", path, None))[0] == 403
    await none()
    assert (await write(shop.reconciler, "POST", path, None))[0] == 200
    about = {"investigation_id": asked["id"], "exception_id": w.EXCEPTION}
    route = "/v1/investigations/{id}/suggestions/{sid}/discard"
    await recorded(route, "suggestion.discarded", shop.reconciler, f"suggestion:{suggestion}", about)
    assert (await write(shop.reconciler, "POST", path, None))[0] == 200  # already discarded
    await none()

    shop.world.bodies["thread"] = w.thread("MARKER-MESSAGE Where is my refund?")
    assert (await shop.assist("draft", user=shop.viewer, **FROM)).status_code == 403
    await none()
    r = await shop.assist("draft", **FROM)
    assert (r.status_code, r.json()["status"]) == (200, "completed")
    about = {"ticket_id": w.TICKET, "task": "draft", "model": "fake-rules-1", "cost_limit_micro_usd": COST}
    await recorded("/internal/v1/tickets/{id}/assist", "assistance.requested", shop.agent, f"assistance:{r.json()['id']}", about)

    # Every route that writes was asked above: a new one needs an entry, and a line here.
    app: Any = http.build(shop.service, gateway_token=GATEWAY, service_token=SERVICE, ready=lambda: asyncio.sleep(0))
    assert covered == {r.path for r in app.app.routes if r.methods - {"GET", "HEAD"}}
    # No text of a ticket, an answer or the evidence.
    everything = " ".join(rec.details_json for _, rec in await entries(shop))
    assert not any(text in everything for text in ("MARKER", "refund", "1,250", "125050", "{{"))


async def test_an_address_counts_only_from_the_gateway(shop: Shop) -> None:
    app = http.build(shop.service, gateway_token="", service_token="", ready=lambda: asyncio.sleep(0))
    headers = {"x-tenant-id": shop.tenant, "x-principal-type": "user", "x-principal-id": shop.boss, "x-client-ip": IP}
    async with http_client(app) as c:
        r = await c.put("/v1/ai/settings", json={"enabled": True, "daily_cost_limit_micro_usd": 1}, headers=headers)
    assert r.status_code == 200
    assert [rec.client_ip for _, rec in await entries(shop)] == [""]


@asynccontextmanager
async def http_client(app: Any) -> AsyncIterator[Any]:
    import httpx

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ai") as c:
        yield c


async def test_what_cannot_be_recorded_does_not_happen(shop: Shop) -> None:
    await shop.turn_on()
    suggested = await shop.investigated()
    before = await entries(shop)
    name = f"refuse_{shop.tenant.replace('-', '')}"
    await shop.sql(f"CREATE FUNCTION {name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$")
    await shop.sql(
        f"""CREATE TRIGGER {name} BEFORE INSERT ON outbox_events FOR EACH ROW
            WHEN (NEW.topic = 'platform.audit.v1' AND NEW.tenant_id = '{shop.tenant}') EXECUTE FUNCTION {name}()"""
    )
    try:
        body = {"enabled": False, "daily_cost_limit_micro_usd": 1}
        assert (await shop.call("PUT", "/v1/ai/settings", shop.boss, body)).status_code == 500
        assert (await shop.ask()).status_code == 500
        assert (await shop.assist("draft")).status_code == 500
        inv, sug = suggested["investigation"]["id"], suggested["suggested_actions"][0]["id"]
        path = f"/v1/investigations/{inv}/suggestions/{sug}/discard"
        assert (await shop.call("POST", path, shop.reconciler)).status_code == 500
    finally:
        await shop.sql(f"DROP FUNCTION {name}() CASCADE")
    settings = (await shop.call("GET", "/v1/ai/settings", shop.boss)).json()
    assert (settings["enabled"], settings["daily_cost_limit_micro_usd"]) == (True, 10 * COST)
    assert await shop.sql("SELECT count(*) FROM investigations WHERE tenant_id = %s", shop.tenant) == [(1,)]
    assert (await shop.read(inv))["suggested_actions"][0]["status"] == "inert"
    assert len(await entries(shop)) == len(before)


# ---------------------------------------------------------------------------------------------------------- the relay


class Broker:
    """In place of aiokafka's producer. `refuse` decides which messages the broker does not take."""

    sent: ClassVar[list[tuple[str, bytes, bytes, Any]]]
    refuse: ClassVar[Callable[[bytes], bool]]
    options: ClassVar[list[dict[str, Any]]]
    on_send: ClassVar[Callable[[bytes], Any] | None]

    def __init__(self, **options: Any) -> None:
        self.options.append(options)

    async def start(self) -> None: ...

    async def stop(self) -> None: ...

    async def send_and_wait(self, topic: str, value: bytes, *, key: bytes, headers: Any) -> None:
        if type(self).on_send:
            await type(self).on_send(key)  # type: ignore[misc]
        if type(self).refuse(value):
            raise aiokafka.errors.MessageSizeTooLargeError
        self.sent.append((topic, key, value, headers))


@pytest.fixture
def broker(monkeypatch: pytest.MonkeyPatch) -> type[Broker]:
    Broker.sent, Broker.options, Broker.refuse, Broker.on_send = [], [], lambda _: False, None
    monkeypatch.setattr(aiokafka, "AIOKafkaProducer", Broker)
    monkeypatch.setattr(relay, "RETRY_S", 0.02)
    monkeypatch.setattr(relay, "RELOCK_S", 0.02)
    return Broker


@asynccontextmanager
async def running() -> AsyncIterator[None]:
    stop = asyncio.Event()
    task = asyncio.create_task(relay.run(MAINT, ("b:9092",), stop))
    try:
        yield
    finally:
        stop.set()
        await asyncio.wait_for(task, 5)


async def until(check: Callable[[], Any]) -> None:
    async with asyncio.timeout(10):
        while not await check():
            await asyncio.sleep(0.02)


async def write(shop: Shop, tenant: str, n: int) -> list[bytes]:
    out = []
    for i in range(n):
        row = audit.row(
            tenant_id=tenant, merchant_id="", user_id="u", ip="", correlation_id="", action="settings.updated", subject="settings",
            subject_id=str(i), details={},
        )  # fmt: skip
        async with store.in_tenant(shop.pool, tenant) as c:
            await store.append_outbox(c, row)
        out.append(row.payload)
    return out


async def other_shard(shop: Shop) -> str:
    while True:
        other = new_id()
        if (await shop.sql("SELECT hashtext(%s) & 15 <> hashtext(%s) & 15", other, shop.tenant))[0][0]:
            return other


async def waiting(shop: Shop, *tenants: str) -> list[Any]:
    return await shop.sql(
        "SELECT payload, publish_attempts FROM outbox_events WHERE tenant_id = ANY(%s::uuid[]) AND published_at IS NULL ORDER BY id",
        list(tenants),
    )


async def test_the_relay_publishes_in_order_and_marks_what_was_acknowledged(shop: Shop, broker: type[Broker]) -> None:
    written = await write(shop, shop.tenant, 5)

    async def not_marked_yet(key: bytes) -> None:
        if key.decode() == shop.tenant:  # the one being sent, and those behind it
            mine = [m for m in broker.sent if m[1] == key]
            assert len(await waiting(shop, shop.tenant)) == len(written) - len(mine)

    broker.on_send = not_marked_yet

    async def done() -> bool:
        return not await waiting(shop, shop.tenant)

    async with running():
        await until(done)
    mine = [m for m in broker.sent if m[1].decode() == shop.tenant]
    headers = [("ce_type", audit.TYPE.encode()), ("content-type", b"application/protobuf")]
    assert mine == [(audit.TOPIC, shop.tenant.encode(), p, headers) for p in written]
    assert broker.options == [{"bootstrap_servers": ["b:9092"], "client_id": "ai.outbox", "acks": "all", "enable_idempotence": True}]


async def test_a_refused_event_holds_up_only_its_shard(shop: Shop, broker: type[Broker], caplog: pytest.LogCaptureFixture) -> None:
    other = await other_shard(shop)
    first, second, third = await write(shop, shop.tenant, 3)
    broker.refuse = lambda value: value == second

    async def tried() -> bool:
        return bool((await waiting(shop, shop.tenant))[0][1] >= 5)

    async with running():
        await until(tried)
        theirs = await write(shop, other, 2)  # comes later, and is not held up

        async def passed() -> bool:
            return not await waiting(shop, other)

        await until(passed)
        assert [(bytes(p), n > 0) for p, n in await waiting(shop, shop.tenant)] == [(second, True), (third, False)]
        assert "is blocked: MessageSizeTooLargeError" in caplog.text
        broker.refuse = lambda _: False

        async def done() -> bool:
            return not await waiting(shop, shop.tenant)

        await until(done)
    sent = {k: [m[2] for m in broker.sent if m[1].decode() == k] for k in (shop.tenant, other)}
    assert sent == {shop.tenant: [first, second, third], other: theirs}
    assert len(broker.options) > 1  # a fresh producer after each refusal


async def test_a_send_without_an_answer_shows_in_the_log(
    shop: Shop, broker: type[Broker], caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(relay, "STUCK_S", 0.02)
    written = await write(shop, shop.tenant, 2)
    answers = asyncio.Event()

    async def silent(_: bytes) -> None:
        await answers.wait()

    broker.on_send = silent

    async def told() -> bool:
        return "has no answer from the broker" in caplog.text

    async def done() -> bool:
        return not await waiting(shop, shop.tenant)

    async with running():
        await until(told)
        assert len(await waiting(shop, shop.tenant)) == 2
        answers.set()
        await until(done)
    assert [m[2] for m in broker.sent if m[1].decode() == shop.tenant] == written  # waited for, not sent again


async def test_a_shard_has_one_relay(shop: Shop, broker: type[Broker]) -> None:
    """The lock is the one libs/go/outbox and libs/ts/runtime take."""
    (shard,) = (await shop.sql("SELECT (hashtext(%s) & 15)::int", shop.tenant))[0]
    lock = 0x636F732D6F620000 + shard
    other = await other_shard(shop)
    await shop.sql("SELECT pg_advisory_lock(%s::bigint)", lock)  # a relay somewhere else
    async with running(), running():
        await write(shop, shop.tenant, 3)
        await write(shop, other, 3)

        async def passed() -> bool:
            return not await waiting(shop, other)

        await until(passed)
        assert len(await waiting(shop, shop.tenant)) == 3
        await shop.sql("SELECT pg_advisory_unlock(%s::bigint)", lock)  # it is gone

        async def done() -> bool:
            return not await waiting(shop, shop.tenant)

        await until(done)
    keys = [m[1].decode() for m in broker.sent]
    assert (keys.count(shop.tenant), keys.count(other)) == (3, 3)


async def test_the_relay_survives_a_lost_database_session(shop: Shop, broker: type[Broker]) -> None:
    async def locks() -> list[Any]:
        return await shop.sql("SELECT DISTINCT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = %s AND granted", 0x636F732D)

    async with running():
        await until(locks)
        await shop.sql("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = %s", 0x636F732D)
        await write(shop, shop.tenant, 1)

        async def done() -> bool:
            return not await waiting(shop, shop.tenant)

        await until(done)
    await until(lambda: _none(locks))


async def _none(found: Callable[[], Any]) -> bool:
    return not await found()
