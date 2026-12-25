"""Configuration from the environment. Secrets (URLs with passwords, tokens) only ever come from here, and an
invalid value is reported by its variable name, never echoed."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import timedelta
from urllib.parse import unquote, urlsplit

ROLES = frozenset(
    {
        "viewer",
        "reconciler",
        "approver",
        "rule_author",
        "integrator",
        "admin",
        "merchandiser",
        "inventory_manager",
        "order_manager",
        "fulfilment_operator",
        "support_agent",
        "support_lead",
    }
)

# Who may read which report. No role in Part 05 §5.4 grants commerce analytics yet [OPEN: WF-41], so these are the
# roles that already work with the same facts, and each can be replaced with ANALYTICS_ROLES_<REPORT>. The
# reconciliation reports use the exceptions service's own read roles.
_RECONCILIATION = frozenset({"viewer", "reconciler", "rule_author", "approver", "integrator", "admin"})
DEFAULT_REPORT_ROLES: dict[str, frozenset[str]] = {
    "sales": frozenset({"admin", "order_manager", "merchandiser", "approver", "reconciler"}),
    "funnel": frozenset({"admin", "order_manager", "merchandiser"}),
    "support": frozenset({"admin", "support_lead"}),
    "stock": frozenset({"admin", "inventory_manager", "order_manager", "merchandiser"}),
    "reconciliation": _RECONCILIATION,
    "matching": _RECONCILIATION,
    "payouts": _RECONCILIATION,
    "payout_components": _RECONCILIATION,
    "exceptions": _RECONCILIATION,
}


class ConfigError(Exception):
    """An environment variable is missing or invalid."""


@dataclass(frozen=True)
class ClickHouse:
    host: str
    port: int
    secure: bool
    username: str
    password: str = field(repr=False)
    database: str


@dataclass(frozen=True)
class Config:
    mode: str  # api: the HTTP API; worker: the projector; all: both
    clickhouse: ClickHouse | None  # a login with the role analytics_api (api, all)
    projector_clickhouse: ClickHouse | None  # a login with the role analytics_projector (worker, all, rebuild)
    kafka_brokers: str
    kafka_group: str
    object_dir: str  # the object store shared with recon, read only (worker, all)
    http_host: str
    http_port: int
    gateway_token: str = field(repr=False)  # empty only with the insecure flag
    service_token: str = field(repr=False)
    lag_warning: timedelta  # figures older than this carry a lag warning
    roles_max_age: timedelta  # nobody is let in on role bindings older than this
    batch_size: int
    report_roles: Mapping[str, frozenset[str]]


_UNITS = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}


def parse_duration(name: str, value: str) -> timedelta:
    m = re.fullmatch(r"([1-9][0-9]{0,8})(ms|s|m|h)", value)
    if m is None:
        raise ConfigError(f"{name} must be a duration such as 500ms, 60s, 10m or 2h")
    return timedelta(seconds=int(m[1]) * _UNITS[m[2]])


def _clickhouse(name: str, value: str) -> ClickHouse:
    try:
        u = urlsplit(value)
        port = u.port
    except ValueError:
        raise ConfigError(f"{name} is not a valid URL") from None
    if u.scheme not in ("http", "https") or not u.hostname or not u.username or u.query or u.fragment:
        raise ConfigError(f"{name} must look like http://user:password@host:8123/database")
    return ClickHouse(
        host=u.hostname,
        port=port or (8443 if u.scheme == "https" else 8123),
        secure=u.scheme == "https",
        username=unquote(u.username),
        password=unquote(u.password or ""),
        database=u.path.strip("/") or "default",
    )


def load(env: Mapping[str, str], *, rebuild: bool = False) -> Config:
    def get(key: str, default: str | None = None) -> str:
        value = env.get(key, "")
        if value:
            return value
        if default is None:
            raise ConfigError(f"{key} is required")
        return default

    def integer(key: str, default: str, low: int, high: int) -> int:
        value = get(key, default)
        if re.fullmatch(r"[0-9]{1,9}", value) is None or not low <= int(value) <= high:
            raise ConfigError(f"{key} must be a whole number from {low} to {high}")
        return int(value)

    mode = "worker" if rebuild else get("ANALYTICS_MODE", "all")
    if mode not in ("api", "worker", "all"):
        raise ConfigError("ANALYTICS_MODE must be all, api or worker")
    runs_api = mode != "worker"
    runs_projector = mode != "api"

    # Without the tokens anyone who reaches the port can claim any identity: only an explicitly local
    # environment may run that way, not one that is merely unset or misspelt.
    insecure = get("ANALYTICS_INSECURE_NO_GATEWAY_TOKEN", "false") == "true"
    if insecure and env.get("ANALYTICS_ENV") not in ("development", "test"):
        raise ConfigError("ANALYTICS_INSECURE_NO_GATEWAY_TOKEN needs ANALYTICS_ENV=development or test")

    def token(key: str) -> str:
        value = get(key, "" if insecure or not runs_api else None)
        if value and len(value) < 32:
            raise ConfigError(f"{key} must be at least 32 characters")
        return value

    gateway, service = token("ANALYTICS_GATEWAY_TOKEN"), token("ANALYTICS_SERVICE_TOKEN")
    if gateway and gateway == service:
        raise ConfigError("ANALYTICS_GATEWAY_TOKEN and ANALYTICS_SERVICE_TOKEN must differ")

    roles = dict(DEFAULT_REPORT_ROLES)
    for report in roles:
        key = f"ANALYTICS_ROLES_{report.upper()}"
        if value := env.get(key, ""):
            named = frozenset(r.strip() for r in value.split(","))
            if not named <= ROLES:
                raise ConfigError(f"{key} must be role names separated by commas")
            roles[report] = named

    def clickhouse(key: str, needed: bool) -> ClickHouse | None:
        return _clickhouse(key, get(key)) if needed else None

    lag = parse_duration("ANALYTICS_LAG_WARNING", get("ANALYTICS_LAG_WARNING", "10m"))
    if not timedelta(seconds=15) <= lag <= timedelta(hours=24):
        raise ConfigError("ANALYTICS_LAG_WARNING must be between 15s and 24h")
    roles_max_age = parse_duration("ANALYTICS_ROLES_MAX_AGE", get("ANALYTICS_ROLES_MAX_AGE", "24h"))
    if not lag <= roles_max_age <= timedelta(days=30):
        raise ConfigError("ANALYTICS_ROLES_MAX_AGE must be between ANALYTICS_LAG_WARNING and 720h")
    reading = clickhouse("ANALYTICS_CLICKHOUSE_URL", runs_api)
    writing = clickhouse("ANALYTICS_PROJECTOR_CLICKHOUSE_URL", runs_projector)
    if reading is not None and writing is not None and reading.username == writing.username:
        # The projector sees every tenant's rows; a login with both roles would lift the API's tenant policy.
        raise ConfigError("ANALYTICS_CLICKHOUSE_URL and ANALYTICS_PROJECTOR_CLICKHOUSE_URL need different logins")
    return Config(
        mode=mode,
        clickhouse=reading,
        projector_clickhouse=writing,
        kafka_brokers=get("ANALYTICS_KAFKA_BROKERS") if runs_projector else "",
        kafka_group=get("ANALYTICS_KAFKA_GROUP", "analytics.projector"),
        object_dir=get("ANALYTICS_OBJECT_DIR") if runs_projector and not rebuild else "",
        http_host=get("ANALYTICS_HTTP_HOST", "127.0.0.1" if insecure else "0.0.0.0"),  # noqa: S104 - a container port
        http_port=integer("ANALYTICS_HTTP_PORT", "8080", 1, 65535),
        gateway_token=gateway,
        service_token=service,
        lag_warning=lag,
        roles_max_age=roles_max_age,
        batch_size=integer("ANALYTICS_BATCH_SIZE", "1000", 1, 10_000),
        report_roles=roles,
    )
