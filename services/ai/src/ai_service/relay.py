"""Publishes the outbox, the twin of libs/go/outbox/relay.go: the same shard locks, so no two relays of any language
publish one shard at once; the same headers; each shard in id order; an event is marked published after the broker
acknowledged it. A crash between the two sends it again: consumers de-duplicate on the envelope's id.

This service writes a few entries for each question a person asks, so one session holds all the shards it can get, and
events go out one by one.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from typing import Any

from .store import Conn, connect, one, rows

log = logging.getLogger(__name__)

SHARDS = 16
LOCK_BASE = 0x636F732D6F620000  # "cos-ob" << 16
BATCH = 100
IDLE_S = 0.2
RETRY_S = 2.0
RELOCK_S = 5.0
"""How often to look for shards that another relay held."""
STUCK_S = 30.0
"""How long one event may be on its way before the log says so, and how often it says it again."""


async def _send(producer: Any, e: dict[str, Any]) -> None:
    """Waits for the broker's answer. The producer retries without end, so a wait without one must show in the log.
    It is never cut short: that would not take the event back, and the next one could overtake it."""
    headers = [("ce_type", e["event_type"].encode()), ("content-type", b"application/protobuf")]
    sending = asyncio.ensure_future(
        producer.send_and_wait(e["topic"], bytes(e["payload"]), key=e["partition_key"].encode(), headers=headers)
    )
    try:
        while not (await asyncio.wait([sending], timeout=STUCK_S))[0]:
            log.error("outbox event %s has no answer from the broker; every event behind it waits", e["id"])
        await sending
    finally:
        sending.cancel()


async def _lock(c: Conn, held: list[int]) -> None:
    for shard in set(range(SHARDS)) - set(held):
        r = await one(c, "SELECT pg_try_advisory_lock(%s::bigint) AS got", [LOCK_BASE + shard])
        if r and r["got"]:
            held.append(shard)


async def publish(c: Conn, producer: Any, shards: list[int]) -> int:
    """One batch of each shard with something to send; how many went out. The first refusal ends it."""
    # A blocked shard comes last: the others get a batch out before each new try of it.
    waiting = await rows(
        c,
        """SELECT shard FROM outbox_events WHERE published_at IS NULL AND shard = ANY(%s)
            GROUP BY shard ORDER BY max(publish_attempts), shard""",
        [shards],
    )
    sent = 0
    for w in waiting:
        batch = await rows(
            c,
            """SELECT id::text, topic, partition_key, event_type, payload, publish_attempts FROM outbox_events
                WHERE shard = %s AND published_at IS NULL ORDER BY id LIMIT %s""",
            [w["shard"], BATCH],
        )
        for e in batch:
            try:
                await _send(producer, e)
            except Exception as err:
                await c.execute("UPDATE outbox_events SET publish_attempts = publish_attempts + 1 WHERE id = %s", [e["id"]])
                # The events behind it wait, or their order would be lost [OPEN: dead-letter parking with an alert].
                if e["publish_attempts"] + 1 >= 5:
                    log.error("outbox event %s keeps failing; shard %d is blocked: %s", e["id"], w["shard"], type(err).__name__)
                raise
            await c.execute("UPDATE outbox_events SET published_at = now() WHERE id = %s", [e["id"]])
            sent += 1
    return sent


async def _session(url: str, brokers: tuple[str, ...]) -> None:
    """Until something fails. Ending the database session gives up its shards."""
    from aiokafka import AIOKafkaProducer

    loop = asyncio.get_running_loop()
    async with await connect(url, "svc_maintenance") as c:
        producer: Any = AIOKafkaProducer(bootstrap_servers=list(brokers), client_id="ai.outbox", acks="all", enable_idempotence=True)
        try:
            await producer.start()
            held: list[int] = []
            look_again = loop.time()
            while True:
                if len(held) < SHARDS and loop.time() >= look_again:
                    await _lock(c, held)
                    look_again = loop.time() + RELOCK_S
                if not await publish(c, producer, held):
                    await asyncio.sleep(IDLE_S)
        finally:
            # Stopping waits for what is still on its way, and without a broker that is for ever.
            with suppress(TimeoutError):
                await asyncio.wait_for(producer.stop(), 5)


async def _forever(url: str, brokers: tuple[str, ...]) -> None:
    while True:
        try:
            await _session(url, brokers)
        except Exception as err:  # A new producer too: after a refusal, an idempotent one can be out of sequence for good.
            log.warning("outbox relay starts again: %s", type(err).__name__)
        await asyncio.sleep(RETRY_S)


async def run(url: str, brokers: tuple[str, ...], stop: asyncio.Event) -> None:
    """Until stopped. While the broker is away, the producer itself keeps trying."""
    work = asyncio.create_task(_forever(url, brokers))
    try:
        await stop.wait()
    finally:
        work.cancel()
        with suppress(asyncio.CancelledError):
            await work
