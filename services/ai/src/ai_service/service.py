"""The use cases: ask for an investigation, do it, read it, and help with a ticket.

Who may do what is decided here from the role replica, and again by each service that is read as the person.
No role for the merchant answers 404, like a record that does not exist; the wrong role answers 403.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Collection
from dataclasses import dataclass
from typing import Any

from psycopg.errors import UniqueViolation
from psycopg.rows import DictRow

from . import audit, engine, prompts, store
from .answers import Task
from .clients import Denied, NotFound, Reader, ReadError, Scope
from .engine import Finished, Limits, Spent, Work
from .evidence import UUID_RE, EvidenceError, Ledger, ToolResult, uuid
from .provider import ModelProvider
from .store import New, Pool, Settings, in_tenant
from .tools import INVESTIGATION_TOOLS, SUPPORT_TOOLS, Outcome, Toolbox, exception_result, missing, scrub

log = logging.getLogger(__name__)

INVESTIGATORS = frozenset({"reconciler", "approver", "admin"})
SUPPORTERS = frozenset({"support_agent", "support_lead", "admin"})
# Beyond the time limit of the work itself: the first read, a last tool call that overruns, and the writes.
LEASE_SLACK_S = 60.0
MAX_MESSAGES = 50
# Of all quoted messages together, as sent. More would not fit the cost limit, which counts every byte as a token.
MAX_QUOTED_BYTES = 40_000


class Problem(Exception):
    """An answer to the caller other than success."""

    def __init__(self, status: int, code: str, detail: str, **extra: object) -> None:
        super().__init__(detail)
        self.status, self.code, self.detail, self.extra = status, code, detail, extra


@dataclass(frozen=True, slots=True)
class Person:
    tenant_id: str
    user_id: str
    correlation_id: str
    client_ip: str = ""
    """Empty when not known."""


async def _audit(
    c: store.Conn, p: Person, merchant_id: str, action: str, subject: str, subject_id: str, details: dict[str, object]
) -> None:
    """Records what a person did, in the transaction that does it (WF-15)."""
    entry = audit.row(
        tenant_id=p.tenant_id, merchant_id=merchant_id, user_id=p.user_id, ip=p.client_ip, correlation_id=p.correlation_id,
        action=action, subject=subject, subject_id=subject_id, details=details,
    )  # fmt: skip
    await store.append_outbox(c, entry)


def _missing(what: str) -> Problem:
    return Problem(404, "not_found", f"no such {what}")


def _need(held: Collection[str], needed: frozenset[str], what: str) -> None:
    if not held:
        raise _missing(what)
    if needed.isdisjoint(held):
        raise Problem(403, "forbidden", f"this needs one of {', '.join(sorted(needed))} for this merchant")


@dataclass(slots=True)
class Service:
    pool: Pool
    maint: Pool
    reader: Reader
    provider: ModelProvider
    investigation: Limits
    support: Limits
    lease_slack_s: float = LEASE_SLACK_S

    # ------------------------------------------------------------------------------------------------- settings

    async def get_settings(self, p: Person) -> dict[str, object]:
        async with in_tenant(self.pool, p.tenant_id) as c:
            if not await store.is_tenant_admin(c, p.user_id):
                raise Problem(403, "forbidden", "this needs the admin role for the whole tenant")
            s, used = await store.settings(c), await store.committed_today(c)
        return {
            "enabled": s.enabled,
            "daily_cost_limit_micro_usd": s.daily_cost_limit_micro_usd,
            "committed_today_micro_usd": used,
            "model": self.provider.model,
        }

    async def put_settings(self, p: Person, s: Settings) -> dict[str, object]:
        async with in_tenant(self.pool, p.tenant_id) as c:
            if not await store.is_tenant_admin(c, p.user_id):
                raise Problem(403, "forbidden", "this needs the admin role for the whole tenant")
            before = await store.save_settings(c, s, p.user_id)
            if s != before:
                changed: dict[str, object] = {
                    "enabled": s.enabled, "previous_enabled": before.enabled, "daily_cost_limit_micro_usd": s.daily_cost_limit_micro_usd,
                    "previous_daily_cost_limit_micro_usd": before.daily_cost_limit_micro_usd,
                }  # fmt: skip
                await _audit(c, p, "", "settings.updated", "settings", p.tenant_id, changed)
        log.info("AI settings of tenant %s changed by user %s: enabled=%s", p.tenant_id, p.user_id, s.enabled)
        return await self.get_settings(p)

    @staticmethod
    async def _reserve(c: store.Conn, limit: int) -> None:
        """Locks the tenant's settings, so that requests at the same moment cannot pass the daily limit together."""
        s = await store.settings(c, lock=True)
        if not s.enabled:
            raise Problem(403, "ai_disabled", "AI is turned off for this tenant; an admin can turn it on")
        if await store.committed_today(c) + limit > s.daily_cost_limit_micro_usd:
            raise Problem(429, "budget_exceeded", "the tenant's daily AI budget is used up or reserved; it starts again at 00:00 UTC")

    # ------------------------------------------------------------------------------------------- investigations

    async def request(self, p: Person, exception_id: str, key: str) -> tuple[int, dict[str, object]]:
        async with in_tenant(self.pool, p.tenant_id) as c:
            if (seen := await self._replay(c, p, exception_id, key)) is not None:
                return seen
            if not (await store.settings(c)).enabled:
                raise Problem(403, "ai_disabled", "AI is turned off for this tenant; an admin can turn it on")
        try:  # As the person: exceptions decides whether they may see it.
            body = await self.reader.exception(Scope(p.tenant_id, "", p.user_id, p.correlation_id), exception_id)
            _, merchant_id, _ = exception_result(body, exception_id)
        except (NotFound, Denied):
            raise _missing("exception") from None
        except (ReadError, EvidenceError) as err:
            log.warning("exception %s could not be read: %s", exception_id, err)
            raise Problem(503, "exceptions_unavailable", "the exception could not be read; try again") from None
        limit = self.investigation.cost_micro_usd
        new = New("exception", merchant_id, exception_id, p.user_id, self.provider.model, prompts.VERSION, p.correlation_id, limit, key)
        try:
            async with in_tenant(self.pool, p.tenant_id) as c:
                _need(await store.roles_over(c, p.user_id, merchant_id), INVESTIGATORS, "exception")
                # Under the lock: whoever held it before may have been this same request, whose reservation used the budget.
                await store.settings(c, lock=True)
                if (seen := await self._replay(c, p, exception_id, key)) is not None:
                    return seen
                if (running := await store.active(c, exception_id)) is not None:
                    raise Problem(409, "already_running", "this exception is being investigated", investigation_id=running)
                await self._reserve(c, limit)
                asked = await store.insert(c, new)
                about: dict[str, object] = {"exception_id": exception_id, "model": new.model, "cost_limit_micro_usd": limit}
                await _audit(c, p, merchant_id, "investigation.requested", "investigation", asked, about)
                return 202, {"id": asked, "status": "queued"}
        except UniqueViolation:
            raise Problem(409, "conflict", "a concurrent request got there first: reload and retry") from None

    @staticmethod
    async def _replay(c: store.Conn, p: Person, exception_id: str, key: str) -> tuple[int, dict[str, object]] | None:
        row = await store.by_key(c, p.user_id, key)
        if row is None:
            return None
        if row["exception_id"] != exception_id:
            raise Problem(422, "idempotency_key_reused", "this Idempotency-Key was used for another request")
        _need(await store.roles_over(c, p.user_id, row["merchant_id"]), INVESTIGATORS, "exception")
        return 200, {"id": row["id"], "status": row["status"]}

    async def _visible(self, c: store.Conn, p: Person, investigation_id: str) -> DictRow:
        row = await store.get(c, investigation_id)
        if row is None:
            raise _missing("investigation")
        _need(await store.roles_over(c, p.user_id, row["merchant_id"]), INVESTIGATORS, "investigation")
        return row

    async def read(self, p: Person, investigation_id: str) -> dict[str, Any]:
        async with in_tenant(self.pool, p.tenant_id) as c:
            row = await self._visible(c, p, investigation_id)
            calls, suggested = await store.tool_calls(c, investigation_id), await store.suggestions(c, investigation_id)
        return {
            "investigation": store.public(row),
            "tool_calls": [store.public(r) for r in calls],
            "missing_evidence": [m for r in calls if (m := missing(r["seq"], r["tool"], r["error_code"])) is not None],
            "suggested_actions": [store.public(r) for r in suggested],
        }

    async def list_for(self, p: Person, exception_id: str) -> dict[str, Any]:
        async with in_tenant(self.pool, p.tenant_id) as c:
            found = await store.of_exception(c, exception_id)
            # One exception belongs to one merchant, so the first row decides. No access looks like none at all.
            if found:
                held = await store.roles_over(c, p.user_id, found[0]["merchant_id"])
                if not held:
                    return {"items": []}
                _need(held, INVESTIGATORS, "exception")
        return {"items": [store.public(r) for r in found]}

    async def discard(self, p: Person, investigation_id: str, suggestion_id: str) -> dict[str, Any]:
        async with in_tenant(self.pool, p.tenant_id) as c:
            row = await self._visible(c, p, investigation_id)
            before = await store.discard(c, investigation_id, suggestion_id, p.user_id)
            if before is None:
                raise _missing("suggestion")
            if before == "accepted":
                raise Problem(409, "already_accepted", "a resolution was already proposed from this suggestion")
            if before == "inert":
                about: dict[str, object] = {"investigation_id": investigation_id, "exception_id": row["exception_id"]}
                await _audit(c, p, row["merchant_id"], "suggestion.discarded", "suggestion", suggestion_id, about)
        return {"id": suggestion_id, "status": "discarded"}

    # --------------------------------------------------------------------------------------------- doing the work

    def _toolbox(self, scope: Scope, ledger: Ledger, task: Task, recon_scope_id: str = "") -> Toolbox:
        needed = INVESTIGATORS if task == "exception" else SUPPORTERS

        async def authorized() -> bool:
            async with in_tenant(self.pool, scope.tenant_id) as c:
                return not needed.isdisjoint(await store.roles_over(c, scope.user_id, scope.merchant_id))

        specs = INVESTIGATION_TOOLS if task == "exception" else SUPPORT_TOOLS
        return Toolbox(self.reader, scope, ledger, specs, authorized, recon_scope_id)

    async def _record(self, tenant_id: str, investigation_id: str, seq: int, o: Outcome) -> None:
        async with in_tenant(self.pool, tenant_id) as c:
            await store.record_call(c, investigation_id, seq, o)

    async def _finish(self, tenant_id: str, investigation_id: str, f: Finished, ledger: Ledger, *, keep: bool) -> bool:
        summary = engine.evidence_summary(ledger) if keep and f.status != "completed" else None
        async with in_tenant(self.pool, tenant_id) as c:
            stored = await store.finish(c, investigation_id, f, ledger, summary, keep=keep)
        log.info(
            "investigation %s %s code=%s cost_micro_usd=%d%s",
            investigation_id, f.status, f.failure_code, f.spent.cost_micro_usd, "" if stored else " (too late: already given up)",
        )  # fmt: skip
        return stored

    async def work_on(self, due: store.Due) -> None:
        """Does one investigation. Safe to call twice or from two workers: only one gets it."""
        if due.status == "running":
            async with in_tenant(self.pool, due.tenant_id) as c:
                if await store.interrupted(c, due.id):
                    log.warning("investigation %s was interrupted and is given up", due.id)
            return
        async with in_tenant(self.pool, due.tenant_id) as c:
            if not (await store.settings(c)).enabled:
                await store.fail_queued(c, due.id, "ai_disabled")
                return
            row = await store.claim(c, due.id, self.investigation.seconds + self.lease_slack_s)
        if row is None:
            return
        ledger = Ledger()
        scope = Scope(due.tenant_id, row["merchant_id"], row["requested_by"], row["correlation_id"] or due.id)
        limits = _capped(self.investigation, row["cost_limit_micro_usd"])
        try:
            finished = await self._investigate(due.id, row["exception_id"], scope, ledger, limits)
        except Exception:
            # What was spent is not known here, so it counts as the most it could be.
            log.exception("investigation %s failed", due.id)
            finished = Finished("failed", Spent(cost_micro_usd=limits.cost_micro_usd), "internal")
        await self._finish(due.tenant_id, due.id, finished, ledger, keep=True)

    async def _investigate(self, investigation_id: str, exception_id: str, scope: Scope, ledger: Ledger, limits: Limits) -> Finished:
        async def record(seq: int, o: Outcome) -> None:
            await self._record(scope.tenant_id, investigation_id, seq, o)

        # The first read is not the model's choice: it fixes the merchant and the reconciliation scope.
        first: ToolResult | None = None
        recon_scope, error, allowed = "", "", await self._toolbox(scope, ledger, "exception").allowed()
        if not allowed:
            error = "forbidden"
        else:
            try:
                first, merchant_id, recon_scope = exception_result(await self.reader.exception(scope, exception_id), exception_id)
                if merchant_id != scope.merchant_id:
                    first, error = None, "not_found"
            except ReadError as err:
                error, allowed = err.code, err.authorized
            except EvidenceError as err:
                log.warning("exception %s: malformed answer: %s", exception_id, err)
                error = "malformed_answer"
        await record(1, Outcome("get_exception", {"exception_id": exception_id}, first, error or None, allowed, 0))
        if first is None:
            return Finished("failed", Spent(), f"exception_{error}")
        ledger.record(1, first)
        work = Work(
            task="exception",
            opening=prompts.exception_opening(first.view()),
            ledger=ledger,
            toolbox=self._toolbox(scope, ledger, "exception", recon_scope),
            record=record,
            subject_ids=frozenset(f.record_id for f in first.facts if f.kind != "exception"),
            seq=1,
            limits=limits,
        )
        return await engine.run(work, self.provider)

    async def run_worker(self, stop: asyncio.Event, interval_s: float, concurrency: int) -> None:
        """Until stopped: finds due work and does up to `concurrency` pieces at once."""
        running: dict[str, asyncio.Task[None]] = {}
        failures = 0
        try:
            while not stop.is_set():
                try:
                    if free := concurrency - len(running):
                        for d in await store.due(self.maint, concurrency * 2):
                            if free > 0 and d.id not in running:
                                running[d.id] = asyncio.create_task(self._guarded(d))
                                running[d.id].add_done_callback(lambda _, i=d.id: running.pop(i, None))  # type: ignore[misc]
                                free -= 1
                    failures = 0
                except Exception:
                    failures += 1
                    log.exception("looking for due work failed")
                pause = interval_s * 2 ** min(failures, 5)
                try:
                    await asyncio.wait_for(stop.wait(), pause)
                except TimeoutError:
                    continue
        finally:
            # Let what is under way finish: its spending is otherwise charged in full.
            await asyncio.gather(*running.values(), return_exceptions=True)

    async def _guarded(self, d: store.Due) -> None:
        try:
            await self.work_on(d)
        except Exception:
            log.exception("work on investigation %s failed; its lease will run out", d.id)

    # ------------------------------------------------------------------------------------------- support assistance

    async def assist(self, p: Person, merchant_id: str, ticket_id: str, task: Task) -> dict[str, Any]:
        """Classifies, summarises or drafts. The text goes back to support and is not stored here (S8)."""
        async with in_tenant(self.pool, p.tenant_id) as c:
            _need(await store.roles_over(c, p.user_id, merchant_id), SUPPORTERS, "ticket")
        scope = Scope(p.tenant_id, merchant_id, p.user_id, p.correlation_id)
        try:
            opening, links, cut = thread_opening(await self.reader.thread(scope, ticket_id), ticket_id, merchant_id)
        except (NotFound, Denied):
            raise _missing("ticket") from None
        except (ReadError, EvidenceError) as err:
            log.warning("ticket %s could not be read: %s", ticket_id, err)
            raise Problem(503, "support_unavailable", "the ticket could not be read; try again") from None
        limits = self.support
        new = New(task, merchant_id, ticket_id, p.user_id, self.provider.model, prompts.VERSION, p.correlation_id, limits.cost_micro_usd)
        async with in_tenant(self.pool, p.tenant_id) as c:
            await self._reserve(c, limits.cost_micro_usd)
            run_id = await store.insert(c, new, lease_s=limits.seconds + self.lease_slack_s)
            about: dict[str, object] = {
                "ticket_id": ticket_id, "task": task.removeprefix("support_"), "model": new.model,
                "cost_limit_micro_usd": limits.cost_micro_usd,
            }  # fmt: skip
            await _audit(c, p, merchant_id, "assistance.requested", "assistance", run_id, about)
        ledger = Ledger()
        ledger.allow(links)

        async def record(seq: int, o: Outcome) -> None:
            await self._record(p.tenant_id, run_id, seq, o)

        toolbox = None if task == "support_classify" else self._toolbox(scope, ledger, task)
        work = Work(task, opening, ledger, toolbox, record, limits=limits)
        try:
            finished = await engine.run(work, self.provider)
        except Exception:
            log.exception("assistance %s failed", run_id)
            finished = Finished("failed", Spent(cost_micro_usd=limits.cost_micro_usd), "internal")
        stored = await self._finish(p.tenant_id, run_id, finished, ledger, keep=False)
        out: dict[str, Any] = {
            "id": run_id, "task": task.removeprefix("support_"), "drafted_by": f"ai:{run_id}",
            "status": finished.status if stored else "failed", "missing_evidence": work.missing, "older_messages_left_out": cut,
        }  # fmt: skip
        if finished.status == "completed" and stored:
            return out | {"result": finished.answer}
        # Withheld or failed: what was read is still useful, and code wrote it.
        return out | {"failure_code": finished.failure_code or "interrupted", "evidence_summary": engine.evidence_summary(ledger)}


def _capped(limits: Limits, cost: int) -> Limits:
    """The row's reservation holds, whatever the configuration says by now."""
    return Limits(
        limits.steps, limits.tool_calls, limits.output_tokens, limits.total_tokens, limits.seconds, min(cost, limits.cost_micro_usd)
    )


def thread_opening(body: object, ticket_id: str, merchant_id: str) -> tuple[str, list[str], bool]:
    """The ticket as the model sees it, the IDs it may read, and whether older messages were left out.

    Shape: support's GET /internal/v1/tickets/{id}/thread."""
    if not isinstance(body, dict) or not isinstance(ticket := body.get("ticket"), dict):
        raise EvidenceError("not a thread")
    if uuid(ticket.get("id")) != ticket_id or uuid(ticket.get("merchant_id")) != merchant_id:
        raise NotFound("a ticket of another merchant")
    messages, linked = body.get("messages"), body.get("links")
    if not isinstance(messages, list) or not isinstance(linked, list):
        raise EvidenceError("not a thread")
    subject = {"source": "subject", "text": scrub(str(body.get("subject") or ""), 300)}
    quoted: list[dict[str, str]] = []
    room, cut = MAX_QUOTED_BYTES, body.get("truncated") is True or len(messages) > MAX_MESSAGES
    who = {"inbound": "the customer", "outbound": "a reply by support", "internal_note": "a note by support"}
    for m in reversed(messages[-MAX_MESSAGES:]):  # the newest first, for as long as there is room
        if not isinstance(m, dict) or m.get("direction") not in who:
            raise EvidenceError("not a message")
        text = scrub(str(m.get("body") or ""), 4000)
        room -= prompts.size(text)
        if room < 0:
            cut = True
            break
        quoted.append({"source": who[m["direction"]], "text": text})
    kinds = {"order", "payment_intent"}
    links = [
        {"kind": str(x["kind"]), "ref_id": str(x["ref_id"]).lower()}
        for x in linked
        if isinstance(x, dict) and x.get("kind") in kinds and UUID_RE.fullmatch(str(x.get("ref_id")).lower())
    ]
    facts = {k: str(ticket[k]) for k in ("status", "priority", "channel") if isinstance(ticket.get(k), str)}
    # A linked payment is shown but not opened: it is read through its order, which orders shows only to who may see it.
    return (
        prompts.ticket_opening(facts, links, [subject, *reversed(quoted)], cut=cut),
        [x["ref_id"] for x in links if x["kind"] == "order"],
        cut,
    )
