"""The HTTP edge: who is calling, input validation, and errors as RFC 9457 problems.

    /v1/*         the gateway token and the identity the edge asserted
    /internal/*   Bearer service token, X-Tenant-Id, X-Caller-Service

Everything here only reads, so users and API keys (and so AI agents) are treated alike. An unknown path answers
401 before 404, so an unauthenticated caller learns nothing about the API's shape."""

from __future__ import annotations

import hashlib
import hmac
import logging
import re
import traceback
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any, Literal

from clickhouse_connect.driver.exceptions import ClickHouseError, OperationalError
from fastapi import FastAPI, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from .config import Config
from .decode import TENANCY
from .reports import MAX_DAYS, MAX_ROWS, REPORTS, Period, Reader, TooLarge, rfc3339, to_csv, wire

log = logging.getLogger("analytics.api")

_UUID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
_ASSERTED = (
    "authorization",
    "x-gateway-token",
    "x-tenant-id",
    "x-principal-type",
    "x-principal-id",
    "x-caller-service",
)
_SERVICE = re.compile(r"[a-z_]{2,40}")
_TITLES = {
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    405: "Method Not Allowed",
    422: "Unprocessable Content",
    500: "Internal Server Error",
    503: "Service Unavailable",
}
# ClickHouse gave up for want of time, memory or a free slot: the same request may work later.
_BUSY = frozenset({159, 202, 241})


class ApiError(Exception):
    def __init__(self, status: int, code: str, detail: str) -> None:
        super().__init__(detail)
        self.status, self.code, self.detail = status, code, detail


@dataclass(frozen=True)
class Principal:
    tenant: uuid.UUID
    type: str
    id: uuid.UUID


def problem(status: int, code: str, detail: str) -> JSONResponse:
    return JSONResponse(
        {
            "type": f"https://commerceos.dev/problems/{code}",
            "title": _TITLES.get(status, "Error"),
            "status": status,
            "code": code,
            "detail": detail,
        },
        status_code=status,
        media_type="application/problem+json",
        headers={"Retry-After": "1"} if status == 503 else None,
    )


def token_matches(got: str, want: str) -> bool:
    """Constant-time, whatever the lengths: compares digests."""

    def digest(s: str) -> bytes:
        return hashlib.sha256(s.encode("utf-8", "surrogateescape")).digest()

    return hmac.compare_digest(digest(got), digest(want))


def _uuid_header(request: Request, name: str) -> uuid.UUID | None:
    value = request.headers.get(name, "").lower()
    return uuid.UUID(value) if _UUID.fullmatch(value) else None


def _authenticate(request: Request, cfg: Config) -> JSONResponse | None:
    """Attaches the caller to the request, or answers why not."""
    if any(len(request.headers.getlist(name)) > 1 for name in _ASSERTED):
        return problem(401, "unauthenticated", "an identity header was sent twice")
    tenant = _uuid_header(request, "x-tenant-id")
    if request.url.path.startswith("/internal/"):
        bearer = re.fullmatch(r"Bearer ([\x21-\x7e]{1,512})", request.headers.get("authorization", ""))
        if cfg.service_token and (bearer is None or not token_matches(bearer[1], cfg.service_token)):
            return problem(401, "unauthenticated", "send Authorization: Bearer <service token>")
        if tenant is None or _SERVICE.fullmatch(request.headers.get("x-caller-service", "")) is None:
            return problem(401, "unauthenticated", "send X-Tenant-Id and X-Caller-Service")
        request.state.tenant = tenant
        return None
    if cfg.gateway_token and not token_matches(request.headers.get("x-gateway-token", ""), cfg.gateway_token):
        return problem(401, "unauthenticated", "the request did not come through the gateway")
    principal, kind = _uuid_header(request, "x-principal-id"), request.headers.get("x-principal-type", "")
    if tenant is None or principal is None or kind not in ("user", "api_key"):
        return problem(401, "unauthenticated", "missing or malformed identity headers")
    request.state.principal = Principal(tenant, kind, principal)
    return None


def _authorise(reader: Reader, cfg: Config, who: Principal, merchant_id: str, report: str) -> tuple[uuid.UUID, str]:
    """The merchant and its time zone, if the caller may read this report for it. A caller with no role over the
    merchant gets the same 404 as for one that does not exist."""
    unknown = ApiError(404, "not_found", "no such merchant")
    if _UUID.fullmatch(merchant_id) is None:
        raise unknown
    merchant = uuid.UUID(merchant_id)
    # During a rebuild a role may be back whose revocation is not yet. As of when the bindings are complete is
    # known, so beyond a limit nobody is let in on them.
    as_of = reader.freshness(who.tenant, [TENANCY]).as_of
    if as_of is None or datetime.now(UTC) - as_of > cfg.roles_max_age:
        raise ApiError(503, "retry", "who may read what is not known yet; retry later")
    held = reader.roles(who.tenant, who.type, who.id, merchant)
    timezone = reader.timezone(who.tenant, merchant) if held else None
    if timezone is None:
        raise unknown
    allowed = cfg.report_roles[report]
    if not held & allowed:
        raise ApiError(403, "forbidden", f"this report needs one of {', '.join(sorted(allowed))} for this merchant")
    return merchant, timezone


def _period(first: date, last: date, timezone: str) -> Period:
    if last < first:
        raise ApiError(400, "invalid_request", "to: must not be before from")
    if last - first >= timedelta(days=MAX_DAYS):
        raise ApiError(400, "invalid_request", f"to: a report covers at most {MAX_DAYS} days")
    if not 2000 <= first.year <= last.year < 2100:
        raise ApiError(400, "invalid_request", "from: the period must lie between 2000 and 2099")
    return Period(first, last, timezone)


def build(cfg: Config, reader: Reader, ready: Callable[[], None]) -> FastAPI:
    app = FastAPI(title="CommerceOS analytics", docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)

    @app.middleware("http")
    async def edge(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        asked = request.headers.get("x-correlation-id", "").lower()
        correlation = asked if _UUID.fullmatch(asked) else str(uuid.uuid4())
        request.state.correlation = correlation
        refused = None if request.url.path in ("/healthz", "/readyz") else _authenticate(request, cfg)
        try:
            response = refused if refused is not None else await call_next(request)
        except Exception as err:
            # Caught here, because the framework would log its message, which may quote a value.
            at = traceback.extract_tb(err.__traceback__)[-1]
            where = f"{at.name}:{at.lineno}"
            log.error("request failed", extra={"error": type(err).__name__, "at": where, "correlation_id": correlation})
            response = problem(500, "internal", "something went wrong; it has been logged")
        response.headers["X-Correlation-Id"] = correlation
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.exception_handler(ApiError)
    async def refused(_: Request, err: ApiError) -> JSONResponse:
        return problem(err.status, err.code, err.detail)

    @app.exception_handler(RequestValidationError)
    async def invalid(_: Request, err: RequestValidationError) -> JSONResponse:
        first = err.errors()[0]
        return problem(400, "invalid_request", f"{first['loc'][-1]}: {first['msg']}")

    @app.exception_handler(HTTPException)
    async def unrouted(_: Request, err: HTTPException) -> JSONResponse:
        if err.status_code == 404:
            return problem(404, "not_found", "no such route")
        return problem(err.status_code, "invalid_request", "the request is not acceptable")

    @app.exception_handler(ClickHouseError)
    async def store_failed(request: Request, err: ClickHouseError) -> JSONResponse:
        code = getattr(err, "code", None)
        extra = {"error": type(err).__name__, "code": code, "correlation_id": request.state.correlation}
        if isinstance(err, OperationalError) or code in _BUSY:
            log.warning("clickhouse did not answer", extra=extra)
            return problem(503, "retry", "the figures cannot be read right now; retry")
        log.error("query failed", extra=extra)
        return problem(500, "internal", "something went wrong; it has been logged")

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/readyz")
    def readyz() -> Response:
        try:
            ready()
        except Exception as err:
            log.warning("not ready", extra={"error": type(err).__name__})
            return problem(503, "not_ready", "not ready")
        return JSONResponse({"status": "ready"})

    @app.get("/v1/merchants/{merchant_id}/reports/{name}")
    def report(
        request: Request,
        merchant_id: str,
        name: str,
        first: Annotated[date, Query(alias="from")],
        last: Annotated[date, Query(alias="to")],
        window_seconds: Annotated[int, Query(ge=60, le=604_800)] = 3600,
        format: Literal["json", "csv"] = "json",
    ) -> Response:
        if name not in REPORTS:
            raise ApiError(404, "not_found", "no such report")
        merchant, timezone = _authorise(reader, cfg, request.state.principal, merchant_id, name)
        period = _period(first, last, timezone)
        try:
            fresh, rows = reader.run(name, request.state.principal.tenant, merchant, period, window_seconds)
        except TooLarge:
            raise ApiError(422, "report_too_large", f"more than {MAX_ROWS} rows: ask for a shorter period") from None
        stamp: dict[str, Any] = {
            "report": name,
            "merchant_id": str(merchant),
            "from": first.isoformat(),
            "to": last.isoformat(),
            "timezone": timezone,
            "as_of": rfc3339(fresh.as_of) if fresh.as_of else None,
            "lagging": fresh.lagging,
            "parked_records": fresh.parked,
        }
        if name == "funnel":
            stamp["window_seconds"] = window_seconds
        if REPORTS[name].missing:
            stamp["not_included"] = REPORTS[name].missing
        if format == "csv":
            headers = {
                "Content-Disposition": f'attachment; filename="{name}_{first}_{last}.csv"',
                # A report without rows has no line to carry the stamp.
                "X-As-Of": stamp["as_of"] or "never",
                "X-Lagging": str(fresh.lagging).lower(),
            }
            return Response(to_csv(name, stamp, rows), media_type="text/csv; charset=utf-8", headers=headers)
        body = {**stamp, "generated_at": rfc3339(datetime.now(UTC)), "source": "projection", "rows": wire(name, rows)}
        return JSONResponse(body)

    @app.get("/internal/v1/projection")
    def projection(request: Request) -> Response:
        return JSONResponse(reader.projection(request.state.tenant))

    return app
