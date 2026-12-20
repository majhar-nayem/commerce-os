"""Ports for the key-value stores (Part 08 §8.18, §8.24.6).

Each port has a DynamoDB adapter (AWS deployments) and a Redis adapter (self-hosted). The same contract
tests run against both, so the two cannot drift apart.

Neither store is a system of record: effects are made idempotent in PostgreSQL (inbox and
idempotency_records, in the effect's own transaction). The edge store only absorbs retry storms and
webhook floods before they reach PostgreSQL, and the cart is not authoritative for money or stock.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Callable, Literal, Protocol

Clock = Callable[[], int]  # milliseconds since the epoch; injected so tests can move time


def system_clock() -> int:
    return time.time_ns() // 1_000_000


# ---------------------------------------------------------------------------
# Edge idempotency (§8.18)
# ---------------------------------------------------------------------------
IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000
WEBHOOK_TTL_MS = 30 * 24 * 3600 * 1000


@dataclass(frozen=True)
class Reservation:
    """Outcome of reserving an idempotency key.

    reserved     the caller owns the key (``token``) and must complete it before its lock expires
    in_progress  another caller holds an unexpired lock: answer 409 and let the client retry
    replay       the request already completed: return the stored response
    conflict     the key was used with a different request body: answer 422
    """

    outcome: Literal["reserved", "in_progress", "replay", "conflict"]
    token: str | None = None
    response_status: int | None = None
    response_body: bytes | None = None


class LockLost(Exception):
    """The lock expired and another caller took the key over; this caller's response must not be stored."""


class EdgeStore(Protocol):
    def reserve(self, tenant: str, scope: str, key: str, request_hash: str, lock_ms: int) -> Reservation: ...

    def complete(self, tenant: str, scope: str, key: str, token: str, status: int, body: bytes) -> None: ...

    def first_seen_webhook(self, tenant: str, provider: str, event_id: str) -> bool: ...


# ---------------------------------------------------------------------------
# Cart store (§8.24.6)
# ---------------------------------------------------------------------------
MAX_LINES = 50          # a merge must fit one DynamoDB transaction: 50 lines + 2 cart headers <= 100 items
MAX_QTY = 999
ANON_TTL_MS = 30 * 24 * 3600 * 1000
CUSTOMER_TTL_MS = 90 * 24 * 3600 * 1000


class CartError(Exception):
    pass


class CartFull(CartError):
    pass


class QuantityOutOfRange(CartError):
    pass


class VersionMismatch(CartError):
    """The cart changed since the caller read it (optimistic concurrency)."""


class CartClosed(CartError):
    """The cart was merged into another one and takes no more edits."""


class CartNotFound(CartError):
    pass


@dataclass
class Cart:
    cart_id: str
    version: int
    customer_id: str | None
    lines: dict[str, int] = field(default_factory=dict)   # variant_id -> quantity
    merged_into: str | None = None


class CartStore(Protocol):
    def create(self, tenant: str, cart_id: str, customer_id: str | None = None) -> Cart: ...

    def read(self, tenant: str, cart_id: str) -> Cart | None: ...

    def add(self, tenant: str, cart_id: str, variant_id: str, delta: int,
            expected_version: int | None = None) -> int:
        """Change a line's quantity by ``delta``, creating or removing the line. Returns the new version."""
        ...

    def current_cart(self, tenant: str, customer_id: str) -> str | None: ...

    def merge(self, tenant: str, anon_cart_id: str, customer_cart_id: str) -> int:
        """Move an anonymous cart's lines into the customer's cart at sign-in, all or nothing."""
        ...
