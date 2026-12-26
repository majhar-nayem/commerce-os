"""Reading from the other services. This module can only GET: there is no method here that changes anything, so no
tool built on it can either (INV-AI-2).

recon, ingestion, exceptions and orders are read through their public API with the requesting person's identity, so each of them
decides what that person may see. payments and support are read through their internal API, which takes the merchant
from this service; the person's role is checked here first.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Protocol

import httpx

from .evidence import UUID_RE

MAX_BODY = 4 * 1024 * 1024


@dataclass(frozen=True, slots=True)
class Scope:
    """Who asked, and for which merchant. It comes from the request and the exception or ticket, never from a model."""

    tenant_id: str
    merchant_id: str
    user_id: str
    correlation_id: str


class ReadError(Exception):
    """The read gave nothing to use. `code` goes in the record of the call."""

    code = "unavailable"
    authorized = True


class NotFound(ReadError):
    """No such record, or none this person may see: the services answer the same."""

    code = "not_found"


class Denied(ReadError):
    code = "forbidden"
    authorized = False


class Refused(ReadError):
    """The service understood and has nothing, e.g. results of a run that is still going."""

    code = "refused"


@dataclass(frozen=True, slots=True)
class Endpoint:
    url: str
    token: str


class Reader(Protocol):
    """What the tools need. Paths are built here from checked UUIDs."""

    async def exception(self, s: Scope, exception_id: str) -> object: ...
    async def run(self, s: Scope, run_id: str) -> object: ...
    async def run_items(self, s: Scope, run_id: str, *, outcome: str, after: str, limit: int) -> object: ...
    async def run_item(self, s: Scope, run_id: str, record_id: str) -> object: ...
    async def decompositions(self, s: Scope, run_id: str) -> object: ...
    async def record(self, s: Scope, record_id: str) -> object: ...
    async def order(self, s: Scope, order_id: str) -> object: ...
    async def payment(self, s: Scope, intent_id: str) -> object: ...
    async def payment_activity(self, s: Scope, intent_id: str) -> object: ...
    async def thread(self, s: Scope, ticket_id: str) -> object: ...


def _id(value: str) -> str:
    if not UUID_RE.fullmatch(value):
        raise NotFound("not an ID")
    return value


class HttpReader:
    def __init__(
        self,
        client: httpx.AsyncClient,
        *,
        exceptions: Endpoint,
        recon: Endpoint,
        ingestion: Endpoint,
        orders: Endpoint,
        payments: Endpoint,
        support: Endpoint,
        timeout_s: float = 5.0,
    ) -> None:
        self._http = client
        self._timeout = timeout_s
        self._exceptions = exceptions
        self._recon = recon
        self._ingestion = ingestion
        self._orders = orders
        self._payments = payments
        self._support = support

    async def exception(self, s: Scope, exception_id: str) -> object:
        return await self._as_person(self._exceptions, s, f"/v1/exceptions/{_id(exception_id)}")

    async def run(self, s: Scope, run_id: str) -> object:
        return await self._as_person(self._recon, s, f"/v1/runs/{_id(run_id)}")

    async def run_items(self, s: Scope, run_id: str, *, outcome: str, after: str, limit: int) -> object:
        params = {"limit": str(limit), **({"outcome": outcome} if outcome else {}), **({"after": _id(after)} if after else {})}
        return await self._as_person(self._recon, s, f"/v1/runs/{_id(run_id)}/items", params)

    async def run_item(self, s: Scope, run_id: str, record_id: str) -> object:
        return await self._as_person(self._recon, s, f"/v1/runs/{_id(run_id)}/items/{_id(record_id)}")

    async def record(self, s: Scope, record_id: str) -> object:
        return await self._as_person(self._ingestion, s, f"/v1/records/{_id(record_id)}")

    async def decompositions(self, s: Scope, run_id: str) -> object:
        return await self._as_person(self._recon, s, f"/v1/runs/{_id(run_id)}/payout-decompositions")

    async def order(self, s: Scope, order_id: str) -> object:
        return await self._as_person(self._orders, s, f"/v1/orders/{_id(order_id)}")

    async def payment(self, s: Scope, intent_id: str) -> object:
        return await self._as_service(self._payments, s, f"/internal/v1/payment-intents/{_id(intent_id)}")

    async def payment_activity(self, s: Scope, intent_id: str) -> object:
        return await self._as_service(self._payments, s, f"/internal/v1/payment-intents/{_id(intent_id)}/activity")

    async def thread(self, s: Scope, ticket_id: str) -> object:
        return await self._as_service(self._support, s, f"/internal/v1/tickets/{_id(ticket_id)}/thread")

    async def _as_person(self, to: Endpoint, s: Scope, path: str, params: Mapping[str, str] | None = None) -> object:
        return await self._get(to, s, path, {"X-Gateway-Token": to.token}, params)

    async def _as_service(self, to: Endpoint, s: Scope, path: str) -> object:
        headers = {
            "Authorization": f"Bearer {to.token}",
            "X-Caller-Service": "ai",
            "X-Merchant-Id": s.merchant_id,
            "X-On-Behalf-Of": s.user_id,  # support applies this person's own scope as well
        }
        return await self._get(to, s, path, headers, None)

    async def _get(self, to: Endpoint, s: Scope, path: str, auth: Mapping[str, str], params: Mapping[str, str] | None) -> object:
        headers = {
            "Accept": "application/json",
            "X-Tenant-Id": s.tenant_id,
            "X-Principal-Type": "user",
            "X-Principal-Id": s.user_id,
            "X-Correlation-Id": s.correlation_id,
            **auth,
        }
        body = bytearray()
        try:
            async with (
                asyncio.timeout(self._timeout),
                self._http.stream("GET", to.url + path, headers=headers, params=params, follow_redirects=False) as res,
            ):
                match res.status_code:
                    case 200:
                        pass
                    case 404:
                        raise NotFound(path)
                    case 401 | 403:
                        raise Denied(path)
                    case 400 | 409 | 422:
                        raise Refused(path)
                    case status:
                        raise ReadError(f"{path} answered {status}")
                async for chunk in res.aiter_bytes():
                    body += chunk
                    if len(body) > MAX_BODY:
                        raise ReadError(f"{path} answered too much")
            return json.loads(body)
        except (httpx.HTTPError, TimeoutError, ValueError) as err:
            # The class only: a message can quote what was sent or received.
            raise ReadError(f"{path}: {type(err).__name__}") from None
