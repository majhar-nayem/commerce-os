"""The analytics service. ANALYTICS_MODE picks what this process runs:

    api      the reports
    worker   the projector
    all      both (development, small installations)

`python -m commerceos_analytics rebuild` empties the projections and replays the topics from their beginning.
SIGTERM stops intake, lets in-flight work finish and exits."""

from __future__ import annotations

import json
import logging
import os
import signal
import sys
import threading
from datetime import UTC, datetime
from pathlib import Path
from types import FrameType

import uvicorn

from . import api, config, facts, projector, reports, store

log = logging.getLogger("analytics")

_STANDARD = frozenset(vars(logging.makeLogRecord({}))) | {"message", "asctime", "taskName", "color_message"}


class JsonLines(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        line = {
            "level": record.levelname.lower(),
            "time": datetime.fromtimestamp(record.created, UTC).isoformat(),
            "logger": record.name,
            "msg": record.getMessage(),
        }
        line |= {k: v for k, v in vars(record).items() if k not in _STANDARD}
        if record.exc_info:
            line["trace"] = self.formatException(record.exc_info)
        return json.dumps(line, default=str)


def _log_to_stderr() -> None:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(JsonLines())
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(), handlers=[handler], force=True)


def serve(cfg: config.Config) -> int:
    stop = threading.Event()
    failed = threading.Event()

    server: uvicorn.Server | None = None

    def on_signal(number: int, _frame: FrameType | None) -> None:
        log.info("shutting down", extra={"signal": signal.Signals(number).name})
        stop.set()
        if server is not None:  # the signal may come before uvicorn listens for it
            server.should_exit = True

    # uvicorn catches the signals while it serves and raises them again when it is done, so these run either way.
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    if cfg.clickhouse is not None:
        if not cfg.gateway_token or not cfg.service_token:
            log.warning("ANALYTICS_INSECURE_NO_GATEWAY_TOKEN: any caller can assert any identity; development only")
        reader = reports.Reader(store.connect(cfg.clickhouse), cfg.lag_warning)
        app = api.build(cfg, reader, reader.ping)
        server = uvicorn.Server(
            uvicorn.Config(
                app,
                host=cfg.http_host,
                port=cfg.http_port,
                log_config=None,
                access_log=False,
                server_header=False,
                timeout_graceful_shutdown=15,
            )
        )

    def project() -> None:
        assert cfg.projector_clickhouse is not None  # noqa: S101 - load() guarantees it for this mode
        try:
            target = store.Store(store.connect(cfg.projector_clickhouse))
            files = facts.FactsStore(Path(cfg.object_dir))
            projector.Worker(cfg, projector.Projector(target, files, stop.is_set), target, stop).run()
        except Exception:
            # Without it the figures silently grow old: exit, and let the orchestrator restart the process.
            log.exception("the projector stopped")
            failed.set()
            stop.set()
            if server is not None:
                server.should_exit = True

    worker = threading.Thread(target=project, name="projector") if cfg.projector_clickhouse is not None else None
    if worker is not None:
        worker.start()
    try:
        if server is not None:
            server.run()
            if not server.started:
                failed.set()
        else:
            stop.wait()
    finally:
        stop.set()
        if worker is not None:
            worker.join()
    log.info("stopped")
    return 1 if failed.is_set() else 0


def main(argv: list[str]) -> int:
    _log_to_stderr()
    if argv not in ([], ["rebuild"]):
        log.error("usage: python -m commerceos_analytics [rebuild]")
        return 2
    try:
        cfg = config.load(os.environ, rebuild=bool(argv))
    except config.ConfigError as err:
        log.error("invalid configuration: %s", err)
        return 2
    if not argv:
        return serve(cfg)
    assert cfg.projector_clickhouse is not None  # noqa: S101 - load() guarantees it for a rebuild
    try:
        projector.rebuild(cfg, store.Store(store.connect(cfg.projector_clickhouse)))
    except projector.RebuildRefused as err:
        log.error("rebuild refused: %s", err)
        return 1
    log.info("the projections are empty; start the projector to replay the topics")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
