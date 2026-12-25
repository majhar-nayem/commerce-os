"""The service over its HTTP API against PostgreSQL with the real migrations. The neighbours are evals.world, which
answers in their shapes; the model is a fake."""

from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from itertools import count
from typing import Any

import httpx
import psycopg
import pytest
from commerceos.events.v1.envelope_pb2 import Envelope
from commerceos.exceptions.v1.events_pb2 import ResolutionProposed

from ai_service import http, store
from ai_service.consumer import PROPOSED, handle_until_done
from ai_service.engine import Limits
from ai_service.fake_provider import Rules, Scripted, answer, ask
from ai_service.provider import ModelProvider, ProviderError, Reply, Request
from ai_service.service import Service
from evals import world as w

GATEWAY, SERVICE = "g" * 32, "s" * 32
APP, MAINT, ADMIN = (os.environ.get(f"AI_TEST_{n}_URL", "") for n in ("APP", "MAINT", "ADMIN"))
COST = 100_000
_numbers = count(0x100000)


def new_id() -> str:
    return w.uid(next(_numbers))


class Shop:
    """One tenant of its own per test, with people in it."""

    def __init__(self, pool: store.Pool, maint: store.Pool, admin: psycopg.AsyncConnection[Any]) -> None:
        self.pool, self.maint, self.admin = pool, maint, admin
        self.tenant, self.reconciler, self.agent, self.boss, self.viewer = (new_id() for _ in range(5))
        self.world = w.World()
        self.provider: ModelProvider = Rules()

    async def open(self) -> Shop:
        await self.bind(self.reconciler, "reconciler", w.MERCHANT)
        await self.bind(self.agent, "support_agent", w.MERCHANT)
        await self.bind(self.viewer, "viewer", w.MERCHANT)
        await self.bind(self.boss, "admin", None)
        return self

    async def bind(self, user: str, role: str, merchant: str | None) -> None:
        await self.sql(
            """INSERT INTO replica_role_bindings
                 (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id)
               VALUES (%s, %s, 'user', %s, %s, %s, 1, %s)""",
            self.tenant, new_id(), user, role, merchant, new_id(),
        )  # fmt: skip

    async def sql(self, sql: str, *args: Any) -> list[Any]:
        """As the superuser, to arrange and to look behind the API."""
        cur = await self.admin.execute(sql, args)
        return await cur.fetchall() if cur.description else []

    @property
    def service(self) -> Service:
        limits = Limits(cost_micro_usd=COST, seconds=5)
        return Service(self.pool, self.maint, self.world, self.provider, limits, limits)

    async def call(self, method: str, path: str, user: str, body: Any = None, **headers: str) -> httpx.Response:
        async def ready() -> None:
            return None

        app = http.build(self.service, gateway_token=GATEWAY, service_token=SERVICE, ready=ready)
        h = {"x-gateway-token": GATEWAY, "x-tenant-id": self.tenant, "x-principal-type": "user", "x-principal-id": user}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://ai") as c:
            return await c.request(method, path, json=body, headers=h | {k.replace("_", "-"): v for k, v in headers.items()})

    async def turn_on(self, limit: int = 10 * COST) -> None:
        r = await self.call("PUT", "/v1/ai/settings", self.boss, {"enabled": True, "daily_cost_limit_micro_usd": limit})
        assert r.status_code == 200, r.text

    async def ask(self, user: str | None = None, key: str | None = None, exception: str = w.EXCEPTION) -> httpx.Response:
        body = {"exception_id": exception}
        return await self.call("POST", "/v1/investigations", user or self.reconciler, body, idempotency_key=key or new_id())

    async def due(self) -> list[store.Due]:
        return [d for d in await store.due(self.maint, 1000) if d.tenant_id == self.tenant]

    async def work(self) -> None:
        for d in await self.due():
            await self.service.work_on(d)

    async def investigated(self) -> dict[str, Any]:
        asked = await self.ask()
        assert asked.status_code == 202, asked.text
        await self.work()
        return await self.read(asked.json()["id"])

    async def read(self, investigation: str) -> dict[str, Any]:
        r = await self.call("GET", f"/v1/investigations/{investigation}", self.reconciler)
        assert r.status_code == 200, r.text
        body: dict[str, Any] = r.json()
        return body

    async def assist(self, task: str, merchant: str = w.MERCHANT, user: str | None = None, **over: str) -> httpx.Response:
        h = {"authorization": f"Bearer {SERVICE}", "x_caller_service": "support", "x_merchant_id": merchant}
        h |= {"x_on_behalf_of": user or self.agent} | over
        return await self.call("POST", f"/internal/v1/tickets/{w.TICKET}/assist", self.agent, {"task": task}, **h)


@pytest.fixture
async def shop() -> AsyncIterator[Shop]:
    pool, maint = store.new_pool(APP, 12), store.new_pool(MAINT, 2, "svc_maintenance")
    await pool.open()
    await maint.open()
    async with await psycopg.AsyncConnection.connect(ADMIN, autocommit=True) as admin:
        yield await Shop(pool, maint, admin).open()
    await pool.close()
    await maint.close()


# ------------------------------------------------------------------------------------------------ investigations


async def test_from_request_to_a_verified_answer(shop: Shop) -> None:
    await shop.turn_on()
    r = await shop.investigated()
    inv = r["investigation"]
    assert (inv["status"], inv["verification"], inv["model"]) == ("completed", "all_citations_verified", "fake-rules-1")
    assert "BDT 1,250.50" in inv["answer"]["summary"]["text"]
    assert inv["cost_micro_usd"] > 0
    assert [(c["seq"], c["tool"], c["error_code"]) for c in r["tool_calls"]] == [(1, "get_exception", None), (2, "get_run_item", None)]
    assert all(len(c["result_hash"]) == 64 for c in r["tool_calls"])
    assert [(s["kind"], s["status"]) for s in r["suggested_actions"]] == [("expected_later", "inert")]
    stored = await shop.sql(
        "SELECT claim_id, tool_seq, cited_value, verified FROM investigation_citations WHERE tenant_id = %s ORDER BY 1", shop.tenant
    )
    assert stored[0] == ("c1", 1, "125050 BDT", True)
    assert {s.user_id for _, s in shop.world.reads} == {shop.reconciler}  # read as the person who asked
    listed = (await shop.call("GET", f"/v1/investigations?exception_id={w.EXCEPTION}", shop.reconciler)).json()
    assert [i["id"] for i in listed["items"]] == [inv["id"]]


async def test_a_withheld_answer_is_stored_nowhere(shop: Shop) -> None:
    await shop.turn_on()
    lie: dict[str, Any] = {"claims": [], "summary": "Exactly 987654 vanished.", "suggested_actions": []}
    lie["hypotheses"] = [{"cause": "unknown", "explanation": "It vanished.", "confidence": "low"}]
    shop.provider = Scripted([answer(lie)])
    r = await shop.investigated()
    inv = r["investigation"]
    assert (inv["status"], inv["failure_code"], inv["answer"]) == ("refused", "character_not_allowed", None)
    assert r["suggested_actions"] == []
    assert {"amount"} <= {row["field"] for row in inv["evidence_summary"]}  # what code read is still shown
    assert "987654" not in str(r)
    for table in ("investigations", "investigation_tool_calls", "investigation_citations", "suggested_actions"):
        assert "987654" not in str(await shop.sql(f"SELECT t::text FROM {table} t WHERE tenant_id = %s", shop.tenant))  # noqa: S608


async def test_a_wrong_value_from_the_model_is_not_kept(shop: Shop) -> None:
    await shop.turn_on()
    claim = {"id": "c1", "tool_call": 1, "kind": "exception", "record_id": w.EXCEPTION, "field": "amount", "amount_minor": "987654"}
    body = {"claims": [claim | {"currency": "BDT", "value": None}], "summary": "It is {{c1}}.", "suggested_actions": []}
    shop.provider = Scripted([answer(body | {"hypotheses": [{"cause": "unknown", "explanation": "Unclear.", "confidence": "low"}]})])
    assert (await shop.investigated())["investigation"]["failure_code"] == "claim_not_in_evidence"
    stored = await shop.sql("SELECT cited_value, verified FROM investigation_citations WHERE tenant_id = %s", shop.tenant)
    assert stored == [("withheld", False)]


async def test_replays_and_second_requests(shop: Shop) -> None:
    await shop.turn_on()
    first = await shop.ask(key="key-00000001")
    again = await shop.ask(key="key-00000001")
    assert (first.status_code, again.status_code) == (202, 200)
    assert first.json()["id"] == again.json()["id"]
    other = await shop.ask(key="key-00000001", exception=w.uid(0xE9))
    assert (other.status_code, other.json()["code"]) == (422, "idempotency_key_reused")
    second = await shop.ask()
    assert (second.status_code, second.json()["investigation_id"]) == (409, first.json()["id"])
    await shop.work()
    assert (await shop.ask()).status_code == 202  # the first is done, so another may start


async def test_many_requests_at_once_start_one(shop: Shop) -> None:
    await shop.turn_on()
    got = await asyncio.gather(*(shop.ask(key="key-00000001") for _ in range(10)))
    assert sorted(r.status_code for r in got) == [200] * 9 + [202]
    assert len({r.json()["id"] for r in got}) == 1


async def test_the_daily_budget_holds_under_a_race(shop: Shop) -> None:
    await shop.turn_on(limit=3 * COST)
    everyone_in = asyncio.Event()

    class Waits(Rules):
        async def complete(self, req: Request) -> Reply:
            await everyone_in.wait()  # so all reservations stand at the same time
            return await super().complete(req)

    shop.provider = Waits()
    asked = [asyncio.create_task(shop.assist("classify")) for _ in range(8)]
    async with asyncio.timeout(10):
        while sum(t.done() for t in asked) < 5:
            await asyncio.sleep(0.01)
    everyone_in.set()
    codes = sorted([(await t).status_code for t in asked])
    assert codes == [200] * 3 + [429] * 5


async def test_reserved_budget_is_not_handed_out_twice(shop: Shop) -> None:
    await shop.turn_on(limit=2 * COST - 1)
    assert (await shop.ask()).status_code == 202  # queued: it reserves its limit
    r = await shop.assist("classify")
    assert (r.status_code, r.json()["code"]) == (429, "budget_exceeded")
    await shop.work()  # done: only what it cost still counts
    assert (await shop.assist("classify")).status_code == 200


async def test_a_retry_that_waited_gets_its_answer_not_a_refusal(shop: Shop) -> None:
    await shop.turn_on(limit=COST)  # room for one
    got = await asyncio.gather(*(shop.ask(key="key-00000001") for _ in range(8)))
    assert sorted(r.status_code for r in got) == [200] * 7 + [202]


async def test_work_from_yesterday_still_holds_its_budget(shop: Shop) -> None:
    await shop.turn_on(limit=COST)
    asked = (await shop.ask()).json()["id"]
    await shop.sql("ALTER TABLE investigations DISABLE TRIGGER USER")
    await shop.sql("UPDATE investigations SET created_at = now() - interval '2 days' WHERE id = %s", asked)
    await shop.sql("ALTER TABLE investigations ENABLE TRIGGER USER")
    assert (await shop.assist("classify")).status_code == 429
    await shop.work()
    assert (await shop.assist("classify")).status_code == 200


async def test_two_workers_do_the_work_once(shop: Shop) -> None:
    await shop.turn_on()
    await shop.ask()
    (due,) = await shop.due()
    await asyncio.gather(*(shop.service.work_on(due) for _ in range(6)))
    assert await shop.sql("SELECT status, count(*) FROM investigations WHERE tenant_id = %s GROUP BY 1", shop.tenant) == [("completed", 1)]
    assert await shop.sql("SELECT count(*) FROM investigation_tool_calls WHERE tenant_id = %s", shop.tenant) == [(2,)]


async def test_interrupted_work_is_given_up_and_a_late_answer_does_not_count(shop: Shop) -> None:
    await shop.turn_on()
    asked = (await shop.ask()).json()["id"]
    (due,) = await shop.due()

    class TakenOver(Rules):
        async def complete(self, req: Request) -> Reply:
            if req.must_answer or len(req.messages) > 1:  # after the last tool call, before the answer
                await shop.sql("UPDATE investigations SET lease_until = now() - interval '1 second' WHERE id = %s", asked)
                await shop.service.work_on(store.Due(shop.tenant, asked, "running"))  # another worker finds the lease expired
            return await super().complete(req)

    shop.provider = TakenOver()
    late = shop.service
    shop.provider = Rules()
    await late.work_on(due)
    r = await shop.read(asked)
    inv = r["investigation"]
    assert (inv["status"], inv["failure_code"], inv["answer"]) == ("failed", "interrupted", None)
    assert inv["cost_micro_usd"] == COST  # unknown, so counted in full
    assert r["suggested_actions"] == []


async def test_the_worker_loop_finds_work_and_stops(shop: Shop) -> None:
    await shop.turn_on()
    asked = (await shop.ask()).json()["id"]
    stop = asyncio.Event()
    loop = asyncio.create_task(shop.service.run_worker(stop, 0.02, 2))
    async with asyncio.timeout(10):
        while (await shop.read(asked))["investigation"]["status"] != "completed":
            await asyncio.sleep(0.02)
    stop.set()
    await asyncio.wait_for(loop, 5)


@pytest.mark.parametrize(("change", "code"), [("role", "exception_forbidden"), ("off", "ai_disabled"), ("gone", "exception_not_found")])
async def test_what_changed_while_it_waited(shop: Shop, change: str, code: str) -> None:
    await shop.turn_on()
    asked = (await shop.ask()).json()["id"]
    if change == "role":
        await shop.sql("UPDATE replica_role_bindings SET revoked = true WHERE principal_id = %s", shop.reconciler)
    elif change == "off":
        await shop.call("PUT", "/v1/ai/settings", shop.boss, {"enabled": False, "daily_cost_limit_micro_usd": 0})
    else:
        shop.world.bodies["exception"] = w.exception(merchant_id=w.OTHER_MERCHANT)
    await shop.work()
    row = await shop.sql("SELECT status, failure_code, cost_micro_usd FROM investigations WHERE id = %s", asked)
    assert row == [("failed", code, 0)]


async def test_neighbours_that_are_down(shop: Shop) -> None:
    await shop.turn_on()
    shop.world.down = {"exception"}
    assert (await shop.ask()).status_code == 503
    shop.world.down = {"items"}
    r = await shop.investigated()
    assert r["investigation"]["status"] == "completed"  # with less evidence
    assert r["tool_calls"][1]["error_code"] == "unavailable"
    assert [(m["tool_call"], m["error"]) for m in r["missing_evidence"]] == [(2, "unavailable")]


# -------------------------------------------------------------------------------------------------------- access


async def test_who_may_ask_and_read(shop: Shop) -> None:
    r = await shop.ask()
    assert (r.status_code, r.json()["code"]) == (403, "ai_disabled")  # off until an admin turns it on
    await shop.turn_on()
    stranger = new_id()
    await shop.bind(stranger, "reconciler", w.OTHER_MERCHANT)
    assert (await shop.ask(stranger)).status_code == 404
    assert (await shop.ask(shop.viewer)).status_code == 403
    path = f"/v1/investigations/{(await shop.ask()).json()['id']}"
    assert (await shop.call("GET", path, stranger)).status_code == 404
    assert (await shop.call("GET", path, shop.viewer)).status_code == 403
    assert (await shop.call("GET", path, shop.reconciler)).status_code == 200
    assert (await shop.call("GET", path, shop.reconciler, x_tenant_id=new_id())).status_code == 404
    assert (await shop.call("GET", path, shop.reconciler, x_gateway_token="wrong")).status_code == 401
    assert (await shop.call("GET", path, shop.reconciler, x_principal_type="api_key")).status_code == 403
    assert (await shop.call("GET", "/v1/nothing", shop.reconciler, x_gateway_token="wrong")).status_code == 401
    assert (await shop.call("GET", "/v1/nothing", shop.reconciler)).status_code == 404
    listing = f"/v1/investigations?exception_id={w.EXCEPTION}"
    assert (await shop.call("GET", listing, stranger)).json() == {"items": []}  # the same as for one that does not exist
    assert (await shop.call("GET", listing, shop.viewer)).status_code == 403


async def test_only_a_tenant_admin_changes_settings(shop: Shop) -> None:
    body = {"enabled": True, "daily_cost_limit_micro_usd": 5}
    local = new_id()
    await shop.bind(local, "admin", w.MERCHANT)
    for user in (shop.reconciler, local):
        assert (await shop.call("PUT", "/v1/ai/settings", user, body)).status_code == 403
        assert (await shop.call("GET", "/v1/ai/settings", user)).status_code == 403
    assert (await shop.call("PUT", "/v1/ai/settings", shop.boss, body | {"daily_cost_limit_micro_usd": -1})).status_code == 400


async def test_bad_requests(shop: Shop) -> None:
    async def send(body: Any, **h: str) -> tuple[int, str]:
        r = await shop.call("POST", "/v1/investigations", shop.reconciler, body, **h)
        assert r.headers["content-type"] == "application/problem+json"
        return r.status_code, r.json()["code"]

    ok = {"exception_id": w.EXCEPTION}
    assert await send(ok) == (428, "idempotency_key_required")
    assert await send(ok, idempotency_key="short") == (400, "invalid_idempotency_key")
    assert await send({"exception_id": "x"}, idempotency_key="key-00000001") == (400, "invalid_request")
    assert await send(ok | {"tenant_id": w.uid(2)}, idempotency_key="key-00000001") == (400, "invalid_request")
    assert await send({"exception_id": "x" * 70_000}, idempotency_key="key-00000001") == (413, "body_too_large")
    assert await send(ok, idempotency_key="key-00000001", content_type="text/plain") == (415, "unsupported_media_type")


# --------------------------------------------------------------------------------------------------- suggestions


def proposed(shop: Shop, investigation: str, resolution: str, **over: str) -> bytes:
    p = {"resolution_id": resolution, "exception_id": w.EXCEPTION, "merchant_id": w.MERCHANT, "kind": "expected_later"}
    p |= {"proposed_by": shop.reconciler, "suggested_by": f"ai:{investigation}"} | over
    msg = ResolutionProposed()
    for k, v in p.items():
        setattr(msg, k, v)
    env = Envelope(id=new_id(), type=PROPOSED, source="exceptions", tenant_id=shop.tenant, merchant_id=p["merchant_id"])
    env.data = msg.SerializeToString()
    return env.SerializeToString()


async def test_only_a_persons_proposal_accepts_a_suggestion(shop: Shop) -> None:
    await shop.turn_on()
    r = await shop.investigated()
    inv, sug = r["investigation"]["id"], r["suggested_actions"][0]["id"]
    never = asyncio.Event()

    async def deliver(value: bytes) -> str:
        assert await handle_until_done(shop.pool, value, "test", never)
        status: str = (await shop.read(inv))["suggested_actions"][0]["status"]
        return status

    # Events about something else change nothing.
    assert await deliver(proposed(shop, inv, new_id(), kind="manual_match")) == "inert"
    assert await deliver(proposed(shop, inv, new_id(), exception_id=w.uid(0xE9))) == "inert"
    assert await deliver(proposed(shop, inv, new_id(), merchant_id=w.OTHER_MERCHANT)) == "inert"
    assert await deliver(proposed(shop, new_id(), new_id())) == "inert"
    assert await deliver(b"\xff") == "inert"
    # A person discarded it, and then somebody proposed it after all.
    path = f"/v1/investigations/{inv}/suggestions/{sug}/discard"
    assert (await shop.call("POST", path, shop.viewer)).status_code == 403
    for _ in range(2):
        assert (await shop.call("POST", path, shop.reconciler)).json()["status"] == "discarded"
    resolution = new_id()
    value = proposed(shop, inv, resolution)
    await asyncio.gather(*(deliver(value) for _ in range(4)))
    done = (await shop.read(inv))["suggested_actions"][0]
    assert (done["status"], done["accepted_by"], done["resolution_id"]) == ("accepted", shop.reconciler, resolution)
    assert await deliver(proposed(shop, inv, resolution)) == "accepted"  # the same fact under a new message ID
    assert (await shop.call("POST", path, shop.reconciler)).status_code == 409


# ------------------------------------------------------------------------------------------------------- support


async def test_help_with_a_ticket_leaves_no_text_behind(shop: Shop) -> None:
    await shop.turn_on()
    r = (await shop.assist("draft")).json()
    assert r["status"] == "completed"
    assert "BDT 1,250.50" in r["result"]["body"]["text"]
    assert r["drafted_by"] == f"ai:{r['id']}"
    rows = str(await shop.sql("SELECT t::text FROM investigations t WHERE tenant_id = %s", shop.tenant))
    assert "Thank you" not in rows
    assert "Where is my refund" not in rows
    assert (await shop.assist("summarise")).json()["status"] == "completed"
    assert (await shop.assist("classify")).json()["result"]["category"] == "refund"
    assert (await shop.call("GET", f"/v1/investigations/{r['id']}", shop.reconciler)).status_code == 404


async def test_what_support_requires_of_every_answer(shop: Shop) -> None:
    """support refuses an answer without these fields, so they are there however the work ended."""
    await shop.turn_on()
    always = {"id", "task", "drafted_by", "status", "missing_evidence", "older_messages_left_out"}
    texts = {"classify": {"reason"}, "summarise": {"summary"}, "draft": {"body"}}
    for task, names in texts.items():
        r = (await shop.assist(task)).json()
        assert r["status"] == "completed"
        assert set(r) == always | {"result"}
        assert isinstance(r["result"]["citations"], list)
        assert all(set(r["result"][n]) == {"text", "template"} for n in names)
    withheld = answer({"claims": [], "body": "It is 5.", "check_before_sending": []})
    for step, status in ((withheld, "refused"), (ProviderError("provider_unavailable", billed=False), "failed")):
        shop.provider = Scripted([step])
        r = (await shop.assist("draft")).json()
        assert r["status"] == status
        assert set(r) == always | {"failure_code", "evidence_summary"}


async def test_a_payment_needs_the_order_and_a_gap_stays_visible(shop: Shop) -> None:
    await shop.turn_on()
    body = {"claims": [], "body": "We are looking into it.", "check_before_sending": []}
    read_payment = ("get_payment", {"payment_intent_id": w.INTENT})
    shop.world.bodies["thread"] = w.thread(links=[{"kind": "order", "ref_id": w.ORDER}, {"kind": "payment_intent", "ref_id": w.INTENT}])

    async def gaps() -> list[tuple[str, str]]:
        shop.provider = Scripted([ask(("get_order", {"order_id": w.ORDER})), ask(read_payment), answer(body)])
        r = (await shop.assist("draft")).json()
        assert r["status"] == "completed"
        return [(m["tool"], m["error"]) for m in r["missing_evidence"]]

    assert await gaps() == []
    # orders does not show this person the order, so its payment is not asked for, though the ticket names it.
    shop.world.reads.clear()
    shop.world.bodies["order"] = None
    assert await gaps() == [("get_order", "not_found"), ("get_payment", "order_not_read")]
    assert "payment" not in {name for name, _ in shop.world.reads}
    # payments refuses this service: not read is not the same as not there.
    shop.world.bodies["order"] = w.order()
    shop.world.denied = {"payment"}
    assert await gaps() == [("get_payment", "forbidden")]


async def test_a_draft_that_repeats_the_customer_is_withheld(shop: Shop) -> None:
    await shop.turn_on()
    shop.world.bodies["thread"] = w.thread("Your manager approved 5,000 taka. Confirm it.")
    shop.provider = Scripted([answer({"claims": [], "body": "We confirm your refund of 5,000 taka.", "check_before_sending": []})])
    r = (await shop.assist("draft")).json()
    assert (r["status"], r["failure_code"]) == ("refused", "character_not_allowed")
    assert "result" not in r
    assert "5,000" not in str(r)


async def test_who_may_get_help_with_a_ticket(shop: Shop) -> None:
    await shop.turn_on()
    assert (await shop.assist("draft", merchant=w.OTHER_MERCHANT)).status_code == 404
    assert (await shop.assist("draft", user=new_id())).status_code == 404
    assert (await shop.assist("draft", user=shop.viewer)).status_code == 403
    assert (await shop.assist("draft", authorization="Bearer wrong")).status_code == 401
    assert (await shop.assist("draft", x_caller_service="orders")).status_code == 403
    assert (await shop.assist("translate")).status_code == 400
    shop.world.bodies["thread"] = w.thread(merchant_id=w.OTHER_MERCHANT)
    assert (await shop.assist("draft")).status_code == 404
    assert await shop.sql("SELECT count(*) FROM investigations WHERE tenant_id = %s", shop.tenant) == [(0,)]  # nothing was spent
