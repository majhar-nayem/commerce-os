"""Configuration from the environment. Secrets only ever come from here, and an invalid value is reported by the name
of its variable, never echoed."""

from __future__ import annotations

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field

from .anthropic_provider import DEFAULT_MODEL, PRICES
from .clients import Endpoint
from .engine import Limits

EFFORTS = ("low", "medium", "high")


class ConfigError(ValueError):
    pass


@dataclass(frozen=True, slots=True)
class Config:
    mode: str
    database_url: str = field(repr=False)
    maint_database_url: str = field(repr=False)
    kafka_brokers: tuple[str, ...]
    http_host: str
    http_port: int
    gateway_token: str = field(repr=False)
    service_token: str = field(repr=False)
    exceptions: Endpoint = field(repr=False)
    recon: Endpoint = field(repr=False)
    ingestion: Endpoint = field(repr=False)
    orders: Endpoint = field(repr=False)
    payments: Endpoint = field(repr=False)
    support: Endpoint = field(repr=False)
    provider: str
    model: str
    effort: str
    api_key: str = field(repr=False)
    investigation: Limits
    support_limits: Limits
    call_timeout_s: float
    work_interval_s: float
    concurrency: int
    log_level: str


_UNITS = {"ms": 0.001, "s": 1.0, "m": 60.0}


def load(env: Mapping[str, str] = os.environ) -> Config:
    def get(key: str, default: str | None = None) -> str:
        if value := env.get(key, ""):
            return value
        if default is None:
            raise ConfigError(f"{key} is required")
        return default

    def seconds(key: str, default: str, least: float, most: float) -> float:
        m = re.fullmatch(r"([1-9][0-9]{0,6})(ms|s|m)", get(key, default), re.ASCII)
        value = int(m[1]) * _UNITS[m[2]] if m else 0.0
        if not least <= value <= most:
            raise ConfigError(f"{key} must be a duration such as 500ms or 60s, between {least:g}s and {most:g}s")
        return value

    def integer(key: str, default: int, least: int, most: int) -> int:
        raw = get(key, str(default))
        if not re.fullmatch(r"[0-9]{1,12}", raw, re.ASCII) or not least <= int(raw) <= most:
            raise ConfigError(f"{key} must be a whole number between {least} and {most}")
        return int(raw)

    def choice(key: str, default: str | None, allowed: tuple[str, ...]) -> str:
        if (value := get(key, default)) not in allowed:
            raise ConfigError(f"{key} must be one of {', '.join(allowed)}")
        return value

    # Only an explicitly local environment may run without tokens or with the fake model, not one merely unset.
    local = env.get("AI_ENV") in ("development", "test")
    insecure = get("AI_INSECURE_NO_GATEWAY_TOKEN", "false") == "true"
    if insecure and not local:
        raise ConfigError("AI_INSECURE_NO_GATEWAY_TOKEN needs AI_ENV=development or test")

    def token(key: str) -> str:
        value = get(key, "" if insecure else None)
        if value and not re.fullmatch(r"[\x21-\x7e]{32,512}", value):
            raise ConfigError(f"{key} must be 32 to 512 printable characters")
        return value

    gateway, service = token("AI_GATEWAY_TOKEN"), token("AI_SERVICE_TOKEN")
    if gateway and gateway == service:
        raise ConfigError("AI_GATEWAY_TOKEN and AI_SERVICE_TOKEN must differ")

    def endpoint(name: str) -> Endpoint:
        url = get(f"AI_{name}_URL")
        # No userinfo: a password in a URL ends up in logs.
        if not re.fullmatch(r"https?://[^\s/?#@]+(/[^\s?#]*)?", url):
            raise ConfigError(f"AI_{name}_URL must be an http(s) URL without credentials, query or fragment")
        return Endpoint(url.rstrip("/"), token(f"AI_{name}_TOKEN"))

    provider = choice("AI_PROVIDER", None, ("anthropic", "fake"))
    if provider == "fake" and not local:
        raise ConfigError("AI_PROVIDER=fake needs AI_ENV=development or test")

    def limits(prefix: str, *, steps: int, secs: str, output: int, cost: int) -> Limits:
        return Limits(
            steps=integer(f"{prefix}_MAX_STEPS", steps, 1, 20),
            tool_calls=integer(f"{prefix}_MAX_TOOL_CALLS", steps * 2, 1, 40),
            output_tokens=integer(f"{prefix}_MAX_OUTPUT_TOKENS", output, 256, 32_000),
            total_tokens=integer(f"{prefix}_MAX_TOKENS", 200_000, 1_000, 2_000_000),
            seconds=seconds(f"{prefix}_TIMEOUT", secs, 1, 600),
            cost_micro_usd=integer(f"{prefix}_MAX_COST_MICRO_USD", cost, 1, 100_000_000),
        )

    return Config(
        mode=choice("AI_MODE", "all", ("all", "api", "worker")),
        database_url=get("AI_DATABASE_URL"),
        maint_database_url=get("AI_MAINT_DATABASE_URL"),
        kafka_brokers=tuple(b.strip() for b in get("AI_KAFKA_BROKERS", "").split(",") if b.strip()),
        # Without tokens the service trusts whoever reaches it, so by default only this machine can.
        http_host=get("AI_HTTP_HOST", "127.0.0.1" if insecure else "0.0.0.0"),  # noqa: S104
        http_port=integer("AI_HTTP_PORT", 8080, 1, 65_535),
        gateway_token=gateway,
        service_token=service,
        exceptions=endpoint("EXCEPTIONS"),
        recon=endpoint("RECON"),
        ingestion=endpoint("INGESTION"),
        orders=endpoint("ORDERS"),
        payments=endpoint("PAYMENTS"),
        support=endpoint("SUPPORT"),
        provider=provider,
        model=choice("AI_MODEL", DEFAULT_MODEL, tuple(PRICES)),
        effort=choice("AI_EFFORT", "medium", EFFORTS),
        api_key=get("AI_ANTHROPIC_API_KEY") if provider == "anthropic" else "",
        investigation=limits("AI_INVESTIGATION", steps=8, secs="90s", output=8_000, cost=1_000_000),
        support_limits=limits("AI_SUPPORT", steps=4, secs="30s", output=4_000, cost=500_000),
        call_timeout_s=seconds("AI_CALL_TIMEOUT", "5s", 0.1, 30),
        work_interval_s=seconds("AI_WORK_INTERVAL", "1s", 0.01, 60),
        concurrency=integer("AI_CONCURRENCY", 4, 1, 64),
        log_level=choice("AI_LOG_LEVEL", "INFO", ("DEBUG", "INFO", "WARNING", "ERROR")),
    )
