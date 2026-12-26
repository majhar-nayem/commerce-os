"""The ai service. AI_MODE picks what this process runs:

  api      the console and internal API (support assistance runs inside its request)
  worker   the investigations, the consumer of exceptions.v1 and the outbox relay
  all      both (development, small installations)

SIGTERM stops intake, lets work under way finish and exits.
"""

from __future__ import annotations

import asyncio
import json
import logging
import signal
import sys
import traceback
from datetime import UTC, datetime

import httpx
import uvicorn

from . import config, consumer, http, relay
from .anthropic_provider import AnthropicProvider
from .clients import HttpReader
from .fake_provider import Rules
from .provider import ModelProvider
from .service import Service
from .store import new_pool

log = logging.getLogger("ai_service")


class JsonLines(logging.Formatter):
    """One JSON object per line. A traceback keeps the places and the class, not the message, which can quote data."""

    def format(self, record: logging.LogRecord) -> str:
        out: dict[str, object] = {
            "time": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds"),
            "level": record.levelname.lower(),
            "logger": record.name,
            "msg": record.getMessage(),
        }
        if record.exc_info and record.exc_info[0] is not None:
            out["error"] = record.exc_info[0].__name__
            out["at"] = [f"{f.filename}:{f.lineno} {f.name}" for f in traceback.extract_tb(record.exc_info[2])[-8:]]
        return json.dumps(out)


def set_up_logging(level: str) -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonLines())
    logging.basicConfig(level=level, handlers=[handler], force=True)
    # These log requests, some of them with their content.
    for name in ("httpx", "httpx2", "httpcore", "anthropic", "uvicorn.access", "aiokafka"):
        logging.getLogger(name).setLevel(logging.WARNING)


def provider_for(cfg: config.Config) -> ModelProvider:
    if cfg.provider == "fake":
        log.warning("AI_PROVIDER=fake: answers come from fixed rules, not from a model")
        return Rules()
    return AnthropicProvider(api_key=cfg.api_key, model=cfg.model, effort=cfg.effort)


async def serve(cfg: config.Config) -> None:
    if not cfg.gateway_token or not cfg.service_token:
        log.warning("AI_INSECURE_NO_GATEWAY_TOKEN: any caller can assert any identity; development only")
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    pool = new_pool(cfg.database_url, 20)
    maint = new_pool(cfg.maint_database_url, 2, "svc_maintenance")
    provider = provider_for(cfg)
    client = httpx.AsyncClient(timeout=cfg.call_timeout_s, trust_env=False)
    reader = HttpReader(
        client,
        exceptions=cfg.exceptions,
        recon=cfg.recon,
        ingestion=cfg.ingestion,
        orders=cfg.orders,
        payments=cfg.payments,
        support=cfg.support,
        timeout_s=cfg.call_timeout_s,
    )
    service = Service(pool, maint, reader, provider, cfg.investigation, cfg.support_limits, 60 + 3 * cfg.call_timeout_s)

    async def ready() -> None:
        if stop.is_set():
            raise RuntimeError("shutting down")
        async with pool.connection(timeout=2) as c:
            await c.execute("SELECT 1")

    async def api() -> None:
        app = http.build(service, gateway_token=cfg.gateway_token, service_token=cfg.service_token, ready=ready)
        grace = int(cfg.support_limits.seconds) + 10
        server = _Server(
            uvicorn.Config(
                app, host=cfg.http_host, port=cfg.http_port, log_config=None, access_log=False, server_header=False,
                lifespan="off", timeout_graceful_shutdown=grace,
            )
        )  # fmt: skip

        async def stop_server() -> None:
            await stop.wait()
            server.should_exit = True

        watcher = asyncio.create_task(stop_server())
        try:
            await server.serve()
        finally:
            watcher.cancel()

    async def essential(name: str, work: asyncio.Task[None]) -> None:
        """Without any one of its parts the process is of no use: it exits, and the orchestrator restarts it."""
        try:
            await work
            if not stop.is_set():
                raise RuntimeError(f"{name} stopped")
        finally:
            stop.set()

    parts: list[tuple[str, asyncio.Task[None]]] = []
    try:
        # Without waiting: probes and restarts must not depend on the database being up first.
        await pool.open(wait=False)
        await maint.open(wait=False)
        if cfg.mode != "worker":
            parts.append(("api", asyncio.create_task(api())))
        if cfg.mode != "api":
            parts.append(("worker", asyncio.create_task(service.run_worker(stop, cfg.work_interval_s, cfg.concurrency))))
            if cfg.kafka_brokers:
                parts.append(("consumer", asyncio.create_task(consumer.run(pool, cfg.kafka_brokers, stop))))
                parts.append(("relay", asyncio.create_task(relay.run(cfg.maint_database_url, cfg.kafka_brokers, stop))))
            else:
                log.warning("AI_KAFKA_BROKERS is empty: accepted suggestions are not recorded, and audit entries stay in the outbox")
        log.info("started mode=%s provider=%s model=%s", cfg.mode, cfg.provider, provider.model)
        results = await asyncio.gather(*(essential(n, t) for n, t in parts), return_exceptions=True)
        if failed := [r for r in results if isinstance(r, BaseException)]:
            raise failed[0]
    finally:
        await client.aclose()
        await provider.close()
        await pool.close()
        await maint.close()
        log.info("stopped")


class _Server(uvicorn.Server):
    def install_signal_handlers(self) -> None:  # serve() owns the signals
        return None


def main() -> None:
    try:
        cfg = config.load()
    except config.ConfigError as err:
        sys.exit(f"configuration: {err}")
    set_up_logging(cfg.log_level)
    try:
        asyncio.run(serve(cfg))
    except Exception:
        log.exception("the service stopped")
        sys.exit(1)


if __name__ == "__main__":
    main()
