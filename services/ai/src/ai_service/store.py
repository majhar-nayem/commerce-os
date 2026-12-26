"""The database. Tenant work runs as app_rw with app.tenant_id set, under forced row-level security; only the listing of
due work reads across tenants, as svc_maintenance."""

from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from psycopg import AsyncConnection
from psycopg.rows import DictRow, dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from . import audit
from .answers import Task
from .engine import Finished
from .evidence import KINDS, Ledger
from .tools import Outcome

type Conn = AsyncConnection[DictRow]
type Pool = AsyncConnectionPool[Conn]


def _session(role: str) -> dict[str, Any]:
    options = "-c lock_timeout=5000 -c statement_timeout=15000 -c idle_in_transaction_session_timeout=30000"
    if role:
        options += f" -c role={role}"
    return {"row_factory": dict_row, "options": options}


def new_pool(url: str, size: int, role: str = "") -> Pool:
    # Checked when taken: after a database restart, a dead connection must not cost an answer that is already paid for.
    check = AsyncConnectionPool.check_connection
    return AsyncConnectionPool(url, min_size=1, max_size=size, open=False, timeout=5, check=check, kwargs=_session(role))


async def connect(url: str, role: str) -> Conn:
    """A session of its own, outside any transaction."""
    return await AsyncConnection.connect(url, autocommit=True, connect_timeout=5, **_session(role))


@asynccontextmanager
async def in_tenant(pool: Pool, tenant_id: str) -> AsyncIterator[Conn]:
    async with pool.connection() as c, c.transaction():
        await c.execute("SELECT set_config('app.tenant_id', %s, true)", [tenant_id])
        yield c


async def one(c: Conn, sql: str, args: Sequence[object] = ()) -> DictRow | None:
    return await (await c.execute(sql, args)).fetchone()


async def rows(c: Conn, sql: str, args: Sequence[object] = ()) -> list[DictRow]:
    return await (await c.execute(sql, args)).fetchall()


async def roles_over(c: Conn, user_id: str, merchant_id: str) -> frozenset[str]:
    """The person's roles for the merchant. A binding without a merchant covers the whole tenant."""
    found = await rows(
        c,
        """SELECT DISTINCT role FROM replica_role_bindings
            WHERE principal_type = 'user' AND principal_id = %s AND NOT revoked AND (merchant_id IS NULL OR merchant_id = %s)""",
        [user_id, merchant_id],
    )
    return frozenset(r["role"] for r in found)


async def is_tenant_admin(c: Conn, user_id: str) -> bool:
    return (
        await one(
            c,
            """SELECT 1 FROM replica_role_bindings
                WHERE principal_type = 'user' AND principal_id = %s AND NOT revoked AND merchant_id IS NULL AND role = 'admin' LIMIT 1""",
            [user_id],
        )
        is not None
    )


# ------------------------------------------------------------------------------------------ settings and budget


@dataclass(frozen=True, slots=True)
class Settings:
    enabled: bool
    daily_cost_limit_micro_usd: int


async def settings(c: Conn, *, lock: bool = False) -> Settings:
    sql = "SELECT enabled, daily_cost_limit_micro_usd FROM tenant_ai_settings WHERE tenant_id = app_current_tenant()"
    r = await one(c, sql + (" FOR UPDATE" if lock else ""))
    return Settings(r["enabled"], r["daily_cost_limit_micro_usd"]) if r else Settings(False, 0)


async def save_settings(c: Conn, s: Settings, user_id: str) -> Settings:
    """Returns what was there before."""
    r = await one(
        c,
        """INSERT INTO tenant_ai_settings (tenant_id, enabled, daily_cost_limit_micro_usd, updated_by)
           VALUES (app_current_tenant(), %s, %s, %s)
           ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now(),
             daily_cost_limit_micro_usd = EXCLUDED.daily_cost_limit_micro_usd
           RETURNING old.enabled, old.daily_cost_limit_micro_usd""",
        [s.enabled, s.daily_cost_limit_micro_usd, user_id],
    )
    return Settings(r["enabled"], r["daily_cost_limit_micro_usd"]) if r and r["enabled"] is not None else Settings(False, 0)


async def committed_today(c: Conn) -> int:
    """Micro-USD spent by today's finished work, plus the most that work under way may still cost, whenever it was
    asked for. Days are UTC."""
    r = await one(
        c,
        """SELECT coalesce(sum(CASE WHEN status IN ('queued', 'running') THEN cost_limit_micro_usd ELSE cost_micro_usd END), 0)::bigint AS n
             FROM investigations
            WHERE tenant_id = app_current_tenant()
              AND (status IN ('queued', 'running') OR created_at >= date_trunc('day', now(), 'UTC'))""",
    )
    return int(r["n"]) if r else 0


# ------------------------------------------------------------------------------------------------ investigations


@dataclass(frozen=True, slots=True)
class New:
    task: Task
    merchant_id: str
    subject_id: str
    """The exception, or the ticket."""
    user_id: str
    model: str
    prompt_version: str
    correlation_id: str
    cost_limit_micro_usd: int
    idempotency_key: str | None = None


async def insert(c: Conn, n: New, lease_s: float | None = None) -> str:
    """Queued; or already running when the caller does the work itself and gives a lease."""
    exception = n.task == "exception"
    r = await one(
        c,
        """INSERT INTO investigations (tenant_id, merchant_id, kind, exception_id, ticket_id, requested_by, model, prompt_version,
                                       correlation_id, cost_limit_micro_usd, idempotency_key, status, started_at, lease_until)
           VALUES (app_current_tenant(), %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                   CASE WHEN %s::float8 IS NOT NULL THEN now() END, now() + make_interval(secs => %s::float8))
           RETURNING id::text""",
        [
            n.merchant_id, n.task, n.subject_id if exception else None, None if exception else n.subject_id, n.user_id, n.model,
            n.prompt_version, n.correlation_id, n.cost_limit_micro_usd, n.idempotency_key, "queued" if lease_s is None else "running",
            lease_s, lease_s,
        ],
    )  # fmt: skip
    assert r is not None  # noqa: S101 - INSERT ... RETURNING returns its row
    return str(r["id"])


async def by_key(c: Conn, user_id: str, key: str) -> DictRow | None:
    return await one(
        c,
        """SELECT id::text, exception_id::text, merchant_id::text, status FROM investigations
            WHERE tenant_id = app_current_tenant() AND requested_by = %s AND idempotency_key = %s""",
        [user_id, key],
    )


async def active(c: Conn, exception_id: str) -> str | None:
    r = await one(
        c,
        """SELECT id::text FROM investigations
            WHERE tenant_id = app_current_tenant() AND exception_id = %s AND kind = 'exception' AND status IN ('queued', 'running')""",
        [exception_id],
    )
    return r["id"] if r else None


_GET = """SELECT id::text, exception_id::text, merchant_id::text, requested_by::text, status, model, prompt_version, answer,
         verification, evidence_summary, input_tokens, output_tokens, cost_micro_usd, latency_ms, failure_code, created_at,
         started_at, completed_at
    FROM investigations WHERE tenant_id = app_current_tenant() AND id = %s AND kind = 'exception'"""


async def get(c: Conn, investigation_id: str) -> DictRow | None:
    return await one(c, _GET, [investigation_id])


async def of_exception(c: Conn, exception_id: str) -> list[DictRow]:
    return await rows(
        c,
        """SELECT id::text, merchant_id::text, status, failure_code, requested_by::text, created_at, completed_at FROM investigations
            WHERE tenant_id = app_current_tenant() AND exception_id = %s AND kind = 'exception'
            ORDER BY created_at DESC, id DESC LIMIT 20""",
        [exception_id],
    )


async def tool_calls(c: Conn, investigation_id: str) -> list[DictRow]:
    return await rows(
        c,
        """SELECT seq, tool, arguments, authorized, result_ref, encode(result_hash, 'hex') AS result_hash, error_code, duration_ms, read_at
             FROM investigation_tool_calls WHERE tenant_id = app_current_tenant() AND investigation_id = %s ORDER BY seq""",
        [investigation_id],
    )


async def suggestions(c: Conn, investigation_id: str) -> list[DictRow]:
    return await rows(
        c,
        """SELECT id::text, resolution_kind AS kind, parameters, rationale, status, accepted_by::text, resolution_id::text,
                  discarded_by::text, decided_at
             FROM suggested_actions WHERE tenant_id = app_current_tenant() AND investigation_id = %s ORDER BY position""",
        [investigation_id],
    )


async def discard(c: Conn, investigation_id: str, suggestion_id: str, user_id: str) -> str | None:
    """The suggestion's status before this call; None when there is no such suggestion."""
    r = await one(
        c,
        """SELECT status FROM suggested_actions
            WHERE tenant_id = app_current_tenant() AND investigation_id = %s AND id = %s FOR UPDATE""",
        [investigation_id, suggestion_id],
    )
    if r is not None and r["status"] == "inert":
        await c.execute(
            """UPDATE suggested_actions SET status = 'discarded', discarded_by = %s, decided_at = now()
                WHERE tenant_id = app_current_tenant() AND id = %s""",
            [user_id, suggestion_id],
        )
    return r["status"] if r else None


# --------------------------------------------------------------------------------------------------- doing the work


@dataclass(frozen=True, slots=True)
class Due:
    tenant_id: str
    id: str
    status: Literal["queued", "running"]


async def due(maint: Pool, limit: int) -> list[Due]:
    """Queued work, and work whose process went away. Oldest first within a tenant, and tenants take turns."""
    async with maint.connection() as c:
        found = await rows(
            c,
            """SELECT tenant_id::text, id::text, status FROM (
                 SELECT tenant_id, id, status, created_at, row_number() OVER (PARTITION BY tenant_id ORDER BY created_at, id) AS turn
                   FROM investigations WHERE status = 'queued' OR (status = 'running' AND lease_until < now())) d
                ORDER BY turn, created_at LIMIT %s""",
            [limit],
        )
    return [Due(r["tenant_id"], r["id"], r["status"]) for r in found]


async def claim(c: Conn, investigation_id: str, lease_s: float) -> DictRow | None:
    """Starts queued work; None when another worker has it."""
    return await one(
        c,
        """UPDATE investigations SET status = 'running', started_at = now(), lease_until = now() + make_interval(secs => %s)
            WHERE tenant_id = app_current_tenant() AND id = %s AND status = 'queued'
            RETURNING id::text, exception_id::text, merchant_id::text, requested_by::text, correlation_id::text, cost_limit_micro_usd""",
        [lease_s, investigation_id],
    )


async def interrupted(c: Conn, investigation_id: str) -> bool:
    """Gives up on work whose lease ran out. What it spent is unknown, so it counts as all it was allowed to spend."""
    done = await c.execute(
        """UPDATE investigations SET status = 'failed', failure_code = 'interrupted', completed_at = now(),
                                     cost_micro_usd = greatest(cost_micro_usd, cost_limit_micro_usd)
            WHERE tenant_id = app_current_tenant() AND id = %s AND status = 'running' AND lease_until < now()""",
        [investigation_id],
    )
    return done.rowcount == 1


async def record_call(c: Conn, investigation_id: str, seq: int, o: Outcome) -> None:
    await c.execute(
        """INSERT INTO investigation_tool_calls (tenant_id, investigation_id, seq, tool, arguments, authorized, result_ref, result_hash,
                                                 duration_ms, error_code)
           VALUES (app_current_tenant(), %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
        [
            investigation_id, seq, o.tool, Jsonb(o.arguments), o.authorized, o.result.ref if o.result else None,
            o.result.digest() if o.result else None, o.duration_ms, o.error,
        ],
    )  # fmt: skip


async def finish(
    c: Conn, investigation_id: str, f: Finished, ledger: Ledger, summary: list[dict[str, object]] | None, *, keep: bool
) -> bool:
    """Stores the end of the work. False when it was already given up, in which case nothing of it counts.

    `keep` is false for support: its text is personal data, so only the citations stay.
    """
    if await one(
        c,
        "SELECT 1 FROM investigations WHERE tenant_id = app_current_tenant() AND id = %s AND status = 'running' FOR UPDATE",
        [investigation_id],
    ) is None:  # fmt: skip
        return False
    citations = f.verdict.citations if f.verdict else ()
    for cit in citations:
        fact = ledger.find(cit.claim.tool_call, cit.claim.kind, cit.claim.record_id, cit.claim.field)
        if fact is None or fact.kind not in KINDS:
            continue  # It names nothing that was read. The status says so; the model's own words are not kept.
        await c.execute(
            """INSERT INTO investigation_citations (tenant_id, investigation_id, claim_id, tool_seq, evidence_kind, evidence_id, field,
                                                    cited_value, verified)
               VALUES (app_current_tenant(), %s, %s, %s, %s, %s, %s, %s, %s) ON CONFLICT DO NOTHING""",
            [
                investigation_id, cit.claim.id, cit.claim.tool_call, fact.kind, fact.record_id, fact.field,
                cit.claim.cited if cit.verified else "withheld", cit.verified,
            ],
        )  # fmt: skip
    for position, a in enumerate(f.actions, 1):
        await c.execute(
            """INSERT INTO suggested_actions (tenant_id, investigation_id, position, resolution_kind, parameters, rationale)
               VALUES (app_current_tenant(), %s, %s, %s, %s, %s)""",
            [investigation_id, position, a.kind, Jsonb(a.parameters), a.rationale],
        )
    verification = None
    if f.status == "completed":
        verification = "all_citations_verified" if citations else "no_claims"
    elif f.status == "refused":
        verification = "citations_failed"
    await c.execute(
        """UPDATE investigations SET status = %s, failure_code = %s, verification = %s, answer = %s, evidence_summary = %s,
                  input_tokens = %s, output_tokens = %s, cost_micro_usd = %s, completed_at = clock_timestamp(),
                  latency_ms = (extract(epoch FROM clock_timestamp() - started_at) * 1000)::int
            WHERE tenant_id = app_current_tenant() AND id = %s""",
        [
            f.status, f.failure_code, verification, Jsonb(f.answer) if keep and f.answer else None,
            Jsonb(summary) if keep and summary is not None else None, f.spent.input_tokens, f.spent.output_tokens, f.spent.cost_micro_usd,
            investigation_id,
        ],
    )  # fmt: skip
    return True


async def fail_queued(c: Conn, investigation_id: str, code: str) -> None:
    await c.execute(
        """UPDATE investigations SET status = 'failed', failure_code = %s, completed_at = now()
            WHERE tenant_id = app_current_tenant() AND id = %s AND status = 'queued'""",
        [code, investigation_id],
    )


# ------------------------------------------------------------------------------------------------------ the events


async def append_outbox(c: Conn, e: audit.Row) -> None:
    """In the transaction of the change; the relay publishes it after the commit."""
    await c.execute(
        """INSERT INTO outbox_events (tenant_id, topic, partition_key, event_type, payload)
           VALUES (app_current_tenant(), %s, %s, %s, %s)""",
        [e.topic, e.partition_key, e.event_type, e.payload],
    )


async def first_delivery(c: Conn, consumer: str, message_id: str) -> bool:
    done = await c.execute(
        "INSERT INTO inbox_messages (consumer, message_id) VALUES (%s, %s) ON CONFLICT DO NOTHING", [consumer, message_id]
    )
    return done.rowcount == 1


@dataclass(frozen=True, slots=True)
class Proposed:
    message_id: str
    tenant_id: str
    merchant_id: str
    exception_id: str
    investigation_id: str
    resolution_id: str
    kind: str
    proposed_by: str
    at: datetime


async def accept(c: Conn, p: Proposed) -> bool:
    """Links a suggestion to the resolution a person proposed from it (INV-AI-3)."""
    done = await c.execute(
        """UPDATE suggested_actions SET status = 'accepted', accepted_by = %(by)s, resolution_id = %(res)s, decided_at = %(at)s
            WHERE tenant_id = app_current_tenant()
              AND NOT EXISTS (SELECT 1 FROM suggested_actions x WHERE x.tenant_id = app_current_tenant() AND x.resolution_id = %(res)s)
              AND id = (SELECT s.id FROM suggested_actions s
                          JOIN investigations i ON i.tenant_id = s.tenant_id AND i.id = s.investigation_id
                         WHERE s.tenant_id = app_current_tenant() AND s.investigation_id = %(inv)s AND s.resolution_kind = %(kind)s
                           AND s.status <> 'accepted' AND i.exception_id = %(exc)s AND i.merchant_id = %(mer)s
                         ORDER BY (s.status = 'inert') DESC, s.position LIMIT 1 FOR UPDATE OF s)""",
        {
            "by": p.proposed_by, "res": p.resolution_id, "at": p.at, "inv": p.investigation_id, "kind": p.kind, "exc": p.exception_id,
            "mer": p.merchant_id,
        },
    )  # fmt: skip
    return done.rowcount == 1


def public(row: DictRow) -> dict[str, Any]:
    return {k: v.isoformat() if isinstance(v, datetime) else v for k, v in row.items()}
