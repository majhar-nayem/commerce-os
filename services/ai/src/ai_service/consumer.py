"""Consumes exceptions.v1 for one thing: a person proposed a resolution from a suggestion of this service, so that
suggestion is accepted (INV-AI-3). This service never accepts one itself.

The effect and the inbox entry commit together, and the offset only after that. A record that can never work is logged
and skipped; anything else is retried and holds its partition.
"""

from __future__ import annotations

import asyncio
import logging
import re
from datetime import UTC, datetime
from typing import Any

import psycopg
from commerceos.events.v1 import envelope_pb2
from commerceos.exceptions.v1 import events_pb2
from google.protobuf.message import DecodeError

from .evidence import UUID_RE
from .store import Pool, Proposed, accept, first_delivery, in_tenant

log = logging.getLogger(__name__)

TOPIC = "exceptions.v1"
GROUP = "ai.exceptions"
PROPOSED = "commerceos.exceptions.resolution.proposed.v1"


class Poison(ValueError):
    """A record that no retry can fix."""


def decode(value: bytes | None) -> Proposed | None:
    """None for the many events that are not about a suggestion of this service."""
    env = envelope_pb2.Envelope()
    msg = events_pb2.ResolutionProposed()
    try:
        env.ParseFromString(value or b"")
        if env.type != PROPOSED:
            return None
        msg.ParseFromString(env.data)
    except DecodeError:
        raise Poison("undecodable record") from None
    if not msg.suggested_by:
        return None
    investigation = msg.suggested_by.removeprefix("ai:")
    ids = (env.id, env.tenant_id, msg.merchant_id, msg.exception_id, msg.resolution_id, msg.proposed_by, investigation)
    if not msg.suggested_by.startswith("ai:") or not all(UUID_RE.fullmatch(i) for i in ids):
        raise Poison("malformed ResolutionProposed")
    if env.merchant_id != msg.merchant_id or not re.fullmatch(r"[a-z_]{1,64}", msg.kind):
        raise Poison("inconsistent ResolutionProposed")
    try:
        at = env.occurred_at.ToDatetime(UTC) if env.HasField("occurred_at") else datetime.now(UTC)
    except (ValueError, OverflowError):
        raise Poison("impossible time") from None
    return Proposed(
        message_id=env.id,
        tenant_id=env.tenant_id,
        merchant_id=msg.merchant_id,
        exception_id=msg.exception_id,
        investigation_id=investigation,
        resolution_id=msg.resolution_id,
        kind=msg.kind,
        proposed_by=msg.proposed_by,
        at=at,
    )


async def handle(pool: Pool, value: bytes | None) -> None:
    p = decode(value)
    if p is None:
        return
    async with in_tenant(pool, p.tenant_id) as c:
        if await first_delivery(c, GROUP, p.message_id):
            linked = await accept(c, p)
            # Not linked: the person chose another kind than was suggested, or named an investigation that is not there.
            log.info("resolution %s from investigation %s: suggestion accepted=%s", p.resolution_id, p.investigation_id, linked)


async def handle_until_done(pool: Pool, value: bytes | None, where: str, stop: asyncio.Event) -> bool:
    """False when stopping: the record must not be committed."""
    attempt = 0
    while not stop.is_set():
        try:
            await handle(pool, value)
            return True
        except (Poison, psycopg.DataError, psycopg.errors.CheckViolation) as err:
            log.error("record %s skipped, it can never be applied: %s", where, type(err).__name__)
            return True
        except Exception:
            log.exception("record %s failed; retrying", where)
            try:
                await asyncio.wait_for(stop.wait(), min(2**attempt, 30))
            except TimeoutError:
                attempt = min(attempt + 1, 5)
    return False


async def run(pool: Pool, brokers: tuple[str, ...], stop: asyncio.Event) -> None:
    from aiokafka import AIOKafkaConsumer, TopicPartition
    from aiokafka.errors import KafkaError

    consumer: Any = AIOKafkaConsumer(
        TOPIC, bootstrap_servers=list(brokers), group_id=GROUP, client_id=GROUP, enable_auto_commit=False, auto_offset_reset="earliest"
    )
    await consumer.start()
    try:
        while not stop.is_set():
            for tp, batch in (await consumer.getmany(timeout_ms=500, max_records=50)).items():
                for r in batch:
                    if not await handle_until_done(pool, r.value, f"{r.topic}/{r.partition}@{r.offset}", stop):
                        return
                    try:
                        await consumer.commit({TopicPartition(tp.topic, tp.partition): r.offset + 1})
                    except KafkaError as err:
                        # Usually a rebalance. A later commit covers this record, or it comes again and the inbox drops it.
                        log.warning("offset of %s/%s not committed: %s", r.topic, r.partition, type(err).__name__)
    finally:
        await consumer.stop()
