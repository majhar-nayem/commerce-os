"""The HTTP edge: who is calling, input validation, and errors as RFC 9457 problems.

  console    /v1/*           the gateway token and the identity the edge asserted; only users, never API keys
  internal   /internal/v1/*  Bearer service token, X-Tenant-Id, X-Caller-Service, X-Merchant-Id, X-On-Behalf-Of

An unknown path answers 401 before 404, so an unauthenticated caller learns nothing about the API's shape.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import re
import uuid
from collections.abc import Awaitable, Callable
from typing import Any, Literal

import psycopg
from psycopg_pool import PoolTimeout
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.applications import Starlette
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route
from starlette.types import ASGIApp, Receive, Scope, Send

from .answers import Task
from .audit import client_ip
from .evidence import UUID_RE
from .service import Person, Problem, Service
from .store import Settings

log = logging.getLogger(__name__)

MAX_BODY = 64 * 1024
CALLER = "support"
_TITLES = {
    400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict",
    413: "Content Too Large", 415: "Unsupported Media Type", 422: "Unprocessable Content", 428: "Precondition Required",
    429: "Too Many Requests", 503: "Service Unavailable",
}  # fmt: skip


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class InvestigateBody(_Body):
    exception_id: str = Field(pattern=f"^{UUID_RE.pattern}$")


class SettingsBody(_Body):
    enabled: bool
    daily_cost_limit_micro_usd: int = Field(ge=0, le=10**12)


class AssistBody(_Body):
    task: Literal["classify", "summarise", "draft"]


_TASKS: dict[str, Task] = {"classify": "support_classify", "summarise": "support_summarise", "draft": "support_draft"}


def problem(p: Problem) -> Response:
    body = {"type": f"https://commerceos.dev/problems/{p.code}", "title": _TITLES.get(p.status, "Internal Server Error")}
    headers = {"Retry-After": "1"} if p.status == 503 else {}
    content = body | {"status": p.status, "code": p.code, "detail": p.detail} | p.extra
    return JSONResponse(content, p.status, headers, media_type="application/problem+json")


def token_matches(got: str, want: str) -> bool:
    """Constant-time, whatever the lengths: compares digests."""
    return hmac.compare_digest(hashlib.sha256(got.encode()).digest(), hashlib.sha256(want.encode()).digest())


def _unauthenticated(detail: str) -> Problem:
    return Problem(401, "unauthenticated", detail)


class Access:
    """Runs before routing."""

    def __init__(self, app: ASGIApp, gateway_token: str, service_token: str) -> None:
        self.app, self.gateway, self.service = app, gateway_token, service_token

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"] not in ("/healthz", "/readyz"):
            try:
                scope.setdefault("state", {})["person"] = self._identify(Request(scope))
            except Problem as p:
                await problem(p)(scope, receive, send)
                return
        await self.app(scope, receive, send)

    def _identify(self, req: Request) -> Person:
        def ident(name: str) -> str:
            value = req.headers.get(name, "").lower()
            if not UUID_RE.fullmatch(value):
                raise _unauthenticated(f"missing or malformed {name}")
            return value

        corr = req.headers.get("x-correlation-id", "").lower()
        corr = corr if UUID_RE.fullmatch(corr) else str(uuid.uuid4())
        if req.scope["path"].startswith("/internal/"):
            scheme, _, bearer = req.headers.get("authorization", "").partition(" ")
            if self.service and (scheme != "Bearer" or not token_matches(bearer, self.service)):
                raise _unauthenticated("send Authorization: Bearer <service token>")
            tenant = ident("x-tenant-id")
            if req.headers.get("x-caller-service") != CALLER:
                raise Problem(403, "forbidden", "this caller may not use the internal API")
            req.state.merchant_id = ident("x-merchant-id")
            return Person(tenant, ident("x-on-behalf-of"), corr)
        if self.gateway and not token_matches(req.headers.get("x-gateway-token", ""), self.gateway):
            raise _unauthenticated("the request did not come through the gateway")
        tenant, principal = ident("x-tenant-id"), ident("x-principal-id")
        match req.headers.get("x-principal-type"):
            case "user":
                # Only the gateway can say where a request came from.
                return Person(tenant, principal, corr, client_ip(req.headers.get("x-client-ip", "")) if self.gateway else "")
            case "api_key":
                raise Problem(403, "forbidden", "a person asks for this: API keys may not")
            case _:
                raise _unauthenticated("missing or malformed x-principal-type")


async def _read[B: _Body](req: Request, model: type[B]) -> B:
    if req.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise Problem(415, "unsupported_media_type", "send application/json")
    body = bytearray()
    async for chunk in req.stream():
        body += chunk
        if len(body) > MAX_BODY:
            raise Problem(413, "body_too_large", "the request body is too large")
    try:
        value = json.loads(body)
    except (ValueError, RecursionError):
        raise Problem(400, "invalid_json", "the body must be one JSON object") from None
    try:
        return model.model_validate(value)
    except ValidationError as err:
        first = err.errors(include_input=False, include_url=False, include_context=False)[0]
        where = ".".join(str(x) for x in first["loc"] if not isinstance(x, str) or x in model.model_fields)
        raise Problem(400, "invalid_request", f"{where + ': ' if where else ''}{first['msg']}") from None


def _id(value: str, what: str) -> str:
    """Anything but a lower-case UUID names nothing."""
    if not UUID_RE.fullmatch(value):
        raise Problem(404, "not_found", f"no such {what}")
    return value


type Handler = Callable[[Request, Person], Awaitable[Response]]


def _endpoint(handler: Handler) -> Callable[[Request], Awaitable[Response]]:
    """Every error leaves as a problem document; internal ones are logged and not described."""

    async def call(req: Request) -> Response:
        person: Person = req.state.person
        try:
            res = await handler(req, person)
        except Problem as p:
            res = problem(p)
        except (psycopg.OperationalError, PoolTimeout) as err:  # locks, deadlocks, timeouts, no connection
            log.warning("request %s: database unavailable: %s", person.correlation_id, type(err).__name__)
            res = problem(Problem(503, "retry", "the request conflicted with another or the database is busy; retry it"))
        except ClientDisconnect:
            res = Response(status_code=400)
        except Exception:
            log.exception("request %s failed", person.correlation_id)
            res = problem(Problem(500, "internal", "something went wrong; it has been logged"))
        res.headers["X-Correlation-Id"] = person.correlation_id
        res.headers["Cache-Control"] = "no-store"
        return res

    return call


def build(service: Service, *, gateway_token: str, service_token: str, ready: Callable[[], Awaitable[None]]) -> ASGIApp:
    async def investigate(req: Request, p: Person) -> Response:
        key = req.headers.get("idempotency-key", "")
        if not key:
            raise Problem(428, "idempotency_key_required", "send an Idempotency-Key")
        if not re.fullmatch(r"[\x21-\x7e]{8,255}", key):
            raise Problem(400, "invalid_idempotency_key", "an Idempotency-Key is 8 to 255 printable characters")
        status, body = await service.request(p, (await _read(req, InvestigateBody)).exception_id, key)
        return JSONResponse(body, status, {"Location": f"/v1/investigations/{body['id']}"})

    async def listing(req: Request, p: Person) -> Response:
        return JSONResponse(await service.list_for(p, _id(req.query_params.get("exception_id", ""), "exception")))

    async def show(req: Request, p: Person) -> Response:
        return JSONResponse(await service.read(p, _id(req.path_params["id"], "investigation")))

    async def discard(req: Request, p: Person) -> Response:
        inv, sug = _id(req.path_params["id"], "investigation"), _id(req.path_params["sid"], "suggestion")
        return JSONResponse(await service.discard(p, inv, sug))

    async def get_settings(_: Request, p: Person) -> Response:
        return JSONResponse(await service.get_settings(p))

    async def put_settings(req: Request, p: Person) -> Response:
        b = await _read(req, SettingsBody)
        return JSONResponse(await service.put_settings(p, Settings(b.enabled, b.daily_cost_limit_micro_usd)))

    async def assist(req: Request, p: Person) -> Response:
        ticket, body = _id(req.path_params["id"], "ticket"), await _read(req, AssistBody)
        return JSONResponse(await service.assist(p, req.state.merchant_id, ticket, _TASKS[body.task]))

    async def healthz(_: Request) -> Response:
        return Response(status_code=204)

    async def readyz(_: Request) -> Response:
        try:
            await ready()
        except Exception as err:
            log.warning("not ready: %s", type(err).__name__)
            return problem(Problem(503, "not_ready", "the service is not ready"))
        return Response(status_code=204)

    async def no_route(_: Request, __: Exception) -> Response:
        return problem(Problem(404, "not_found", "no such route"))

    async def no_method(_: Request, __: Exception) -> Response:
        return problem(Problem(405, "method_not_allowed", "this route does not take that method"))

    def route(path: str, handler: Handler, method: str) -> Route:
        return Route(path, _endpoint(handler), methods=[method])

    handlers: dict[Any, Any] = {404: no_route, 405: no_method}
    app = Starlette(
        routes=[
            Route("/healthz", healthz),
            Route("/readyz", readyz),
            route("/v1/investigations", investigate, "POST"),
            route("/v1/investigations", listing, "GET"),
            route("/v1/investigations/{id}", show, "GET"),
            route("/v1/investigations/{id}/suggestions/{sid}/discard", discard, "POST"),
            route("/v1/ai/settings", get_settings, "GET"),
            route("/v1/ai/settings", put_settings, "PUT"),
            route("/internal/v1/tickets/{id}/assist", assist, "POST"),
        ],
        exception_handlers=handlers,
    )
    return Access(app, gateway_token, service_token)
