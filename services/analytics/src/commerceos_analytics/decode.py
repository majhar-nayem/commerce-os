"""From a Kafka record to ClickHouse rows. Pure: the same record always gives the same rows, which is what makes
redelivery and replay harmless (INV-AN-1).

A record that can never be read raises Poison with a reason code. The reason never quotes the record.
An event type analytics does not use gives no rows."""

from __future__ import annotations

import re
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

from commerceos.checkout.v1 import events_pb2 as checkout
from commerceos.events.v1.envelope_pb2 import Envelope
from commerceos.exceptions.v1 import events_pb2 as exceptions
from commerceos.inventory.v1 import events_pb2 as inventory
from commerceos.orders.v1 import events_pb2 as orders
from commerceos.platform.v1 import events_pb2 as platform
from commerceos.recon.v1 import events_pb2 as recon
from commerceos.support.v1 import events_pb2 as support
from google.protobuf.message import DecodeError, Message
from google.protobuf.timestamp_pb2 import Timestamp

TENANCY = "platform.tenancy.v1"
ORDERS = "orders.v1"
CHECKOUT = "checkout.v1"
STOCK = "inventory.stock.v1"
TICKETS = "support.tickets.v1"
RUNS = "recon.runs.v1"
EXCEPTIONS = "exceptions.v1"

NIL = uuid.UUID(int=0)
Values = dict[str, Any]


@dataclass(frozen=True)
class Record:
    topic: str
    partition: int
    offset: int
    value: bytes
    timestamp: datetime  # when it was written to the topic


@dataclass(frozen=True)
class Row:
    table: str
    values: Values


@dataclass(frozen=True)
class Facts:
    """The claim check of a run's facts file."""

    tenant: uuid.UUID
    merchant: uuid.UUID
    scope: uuid.UUID
    run: uuid.UUID
    run_seq: int  # a later run's verdicts replace an earlier one's
    sha256: str


@dataclass
class Event:
    id: uuid.UUID
    type: str
    tenant: uuid.UUID
    merchant: uuid.UUID  # NIL when the fact belongs to no merchant
    at: datetime
    rows: list[Row] = field(default_factory=list)
    facts: Facts | None = None


class Poison(Exception):
    """This record can never be projected as it is."""

    def __init__(self, reason: str, envelope: Envelope | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.envelope = envelope


_CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")
_CURRENCY = re.compile(r"[A-Z]{3}")
_PROVIDER = re.compile(r"[a-z0-9_]{2,40}")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_SESSION = re.compile(r"[\x21-\x7e]{1,200}")
_UUID = re.compile(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")


def _uuid(what: str, value: str) -> uuid.UUID:
    if _UUID.fullmatch(value) is None:
        raise Poison(f"invalid_{what}")
    return uuid.UUID(value)


def _match(what: str, pattern: re.Pattern[str], value: str) -> str:
    if pattern.fullmatch(value) is None:
        raise Poison(f"invalid_{what}")
    return value


def _between(what: str, value: int, low: int, high: int) -> int:
    if not low <= value <= high:
        raise Poison(f"{what}_out_of_range")
    return value


def _time(what: str, m: Message, name: str) -> datetime:
    if not m.HasField(name):
        raise Poison(f"missing_{what}")
    t: Timestamp = getattr(m, name)
    # ClickHouse holds 1900 to 2299; anything outside this century or the next is a producer's mistake.
    if not 946_684_800 <= t.seconds < 4_102_444_800 or not 0 <= t.nanos < 1_000_000_000:
        raise Poison(f"{what}_out_of_range")
    return t.ToDatetime(tzinfo=UTC)


def _time_or_none(what: str, m: Message, name: str) -> datetime | None:
    return _time(what, m, name) if m.HasField(name) else None


def _payload[M: Message](cls: type[M], e: Envelope) -> M:
    m = cls()
    try:
        m.ParseFromString(e.data)
    except DecodeError:
        raise Poison("undecodable_payload") from None
    return m


def _merchant(ev: Event, value: str) -> uuid.UUID:
    """The merchant in the payload, which must be the envelope's: rows are isolated by it."""
    if ev.merchant == NIL or _uuid("merchant", value) != ev.merchant:
        raise Poison("merchant_mismatch")
    return ev.merchant


def _ids(ev: Event) -> Values:
    if ev.merchant == NIL:
        raise Poison("missing_merchant")
    return {"tenant_id": ev.tenant, "merchant_id": ev.merchant}


# ---------------------------------------------------------------------------------------------- platform.tenancy.v1


def _merchant_changed(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(platform.MerchantChanged, e)
    try:
        ZoneInfo(m.timezone)
    except (KeyError, ValueError, OSError):  # not found is a KeyError, a malformed name one of the others
        raise Poison("unknown_timezone") from None
    return [
        Row(
            "merchant_zones",
            {
                "tenant_id": ev.tenant,
                "merchant_id": _uuid("merchant", m.merchant_id),
                "version": _between("version", m.version, 1, 2**63),
                "effective_at": ev.at,
                "timezone": m.timezone,
            },
        )
    ]


def _provider_account_changed(ev: Event, e: Envelope) -> list[Row]:
    a = _payload(platform.ProviderAccountChanged, e)
    return [
        Row(
            "provider_accounts",
            {
                "tenant_id": ev.tenant,
                "account_id": _uuid("account", a.account_id),
                "merchant_id": _uuid("merchant", a.merchant_id),
                "provider": _match("provider", _PROVIDER, a.provider),
                "version": _between("version", a.version, 1, 2**63),
            },
        )
    ]


def _role_binding_changed(ev: Event, e: Envelope) -> list[Row]:
    b = _payload(platform.RoleBindingChanged, e)
    return [
        Row(
            "role_bindings",
            {
                "tenant_id": ev.tenant,
                "binding_id": _uuid("binding", b.binding_id),
                "principal_type": _match("principal_type", _CODE, b.principal_type),
                "principal_id": _uuid("principal", b.principal_id),
                "role": _match("role", _CODE, b.role),
                "merchant_id": _uuid("merchant", b.merchant_id) if b.merchant_id else None,
                "revoked": int(b.revoked),
                "version": _between("version", b.version, 1, 2**63),
            },
        )
    ]


# -------------------------------------------------------------------------------------------------------- orders.v1


def _order(ev: Event, e: Envelope) -> list[Row]:
    # OrderPlaced, OrderUpdated, OrderCancelled and OrderCompleted all carry `Order order = 1`.
    p = _payload(orders.OrderPlaced, e)
    if not p.HasField("order"):
        raise Poison("missing_order")
    o = p.order
    # merchant_tz and placed_date are added by the projector, which knows the merchant's time zone. The customer
    # stays out until erasure (S8) can reach this table [OPEN], and the event names no sales channel.
    return [
        Row(
            "orders_state",
            {
                "tenant_id": ev.tenant,
                "merchant_id": _merchant(ev, o.merchant_id),
                "order_id": _uuid("order", o.order_id),
                "placed_at": _time("placed_at", o, "placed_at"),
                "customer_id": None,
                "channel": "unknown",
                "currency": _match("currency", _CURRENCY, o.currency),
                "items": _between("items", sum(line.quantity for line in o.lines), 0, 2**32 - 1),
                "subtotal_minor": o.subtotal_minor,
                "discount_minor": o.discount_minor,
                "shipping_minor": o.shipping_minor,
                "tax_minor": o.tax_minor,  # the tax on shipping included
                "total_minor": o.total_minor,
                "refunded_minor": _between("refunded", sum(t.refunded_minor for t in o.tenders), 0, 2**63 - 1),
                "status": _match("status", _CODE, o.order_status),
                "version": _between("version", o.version, 1, 2**63),
            },
        )
    ]


# ------------------------------------------------------------------------------------------------------ checkout.v1


def _funnel(ev: Event, session: str, step: str, event_id: uuid.UUID | None = None) -> Row:
    return Row(
        "funnel_events",
        {
            **_ids(ev),
            "session_id": _match("session", _SESSION, session),
            "step": step,
            "occurred_at": ev.at,
            "event_id": event_id or ev.id,
        },
    )


def _checkout_started(ev: Event, e: Envelope) -> list[Row]:
    return [_funnel(ev, _payload(checkout.CheckoutStarted, e).cart_ref, "checkout_started")]


def _checkout_step(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(checkout.CheckoutStepCompleted, e)
    # A shopper pays through the provider, or with gift cards that cover the whole total.
    paid = m.step == "create_payment_intent" or (m.step == "reserve_promotions" and m.covers_total)
    return [_funnel(ev, m.cart_ref, "payment_submitted")] if paid else []


def _checkout_completed(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(checkout.CheckoutCompleted, e)
    rows = [_funnel(ev, m.cart_ref, "order_placed")]
    if not m.payment_intent_id:
        # Gift cards covered the total. The step says so too, except in events from before `covers_total`; the
        # funnel counts sessions, so saying it twice changes nothing. The row needs an identity of its own.
        rows.append(_funnel(ev, m.cart_ref, "payment_submitted", uuid.uuid5(ev.id, "payment_submitted")))
    return rows


# ----------------------------------------------------------------------------------------------- inventory.stock.v1

_MOVEMENTS = {
    inventory.MOVEMENT_KIND_RECEIVE: ("receive", 1),
    inventory.MOVEMENT_KIND_ADJUST: ("adjust", 1),
    inventory.MOVEMENT_KIND_RETURN_RESTOCK: ("return_restock", 1),
    inventory.MOVEMENT_KIND_TRANSFER_OUT: ("transfer_out", -1),
    inventory.MOVEMENT_KIND_TRANSFER_IN: ("transfer_in", 1),
}


def _movement(ev: Event, movement: uuid.UUID, variant: str, location: str, kind: str, quantity: int) -> Row:
    return Row(
        "stock_movement_fact",
        {
            **_ids(ev),
            "variant_id": _uuid("variant", variant),
            "location_id": _uuid("location", location),
            "occurred_at": ev.at,
            "movement_id": movement,
            "kind": kind,
            "quantity": _between("quantity", quantity, -(2**31), 2**31 - 1),
        },
    )


def _stock_shipped(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(inventory.StockShipped, e)
    return [
        _movement(ev, uuid.uuid5(ev.id, f"ship:{i}"), s.variant_id, s.location_id, "ship", -s.quantity)
        for i, s in enumerate(m.shipped)
    ]


def _stock_adjusted(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(inventory.StockAdjusted, e)
    if m.kind not in _MOVEMENTS:
        raise Poison("unknown_movement_kind")
    kind, sign = _MOVEMENTS[m.kind]
    return [
        _movement(
            ev, _uuid("movement", m.movement_id), m.level.variant_id, m.level.location_id, kind, sign * m.quantity
        )
    ]


# ----------------------------------------------------------------------------------------------- support.tickets.v1


def _ticket(ev: Event, e: Envelope) -> list[Row]:
    # Every ticket event carries `Ticket ticket = 1`; only the score of csat.received is read besides it.
    csat: int | None = None
    if ev.type == "commerceos.support.csat.received.v1":
        scored = _payload(support.CsatReceived, e)
        csat = _between("csat", scored.score, 1, 5)
    p = _payload(support.TicketCreated, e)
    if not p.HasField("ticket"):
        raise Poison("missing_ticket")
    t = p.ticket
    return [
        Row(
            "support_ticket_events",
            {
                **_ids(ev),
                "ticket_id": _uuid("ticket", t.ticket_id),
                "event_id": ev.id,
                "ticket_version": _between("version", t.version, 1, 2**63),
                "created_at": _time("created_at", t, "created_at"),
                "channel": _match("channel", _CODE, t.channel),
                "priority": _match("priority", _CODE, t.priority),
                "status": _match("status", _CODE, t.status),
                "first_responded_at": _time_or_none("first_responded_at", t, "first_responded_at"),
                "solved_at": _time_or_none("solved_at", t, "solved_at"),
                "breached": int(ev.type == "commerceos.support.sla.breached.v1"),
                "csat": csat,
            },
        )
    ]


# ---------------------------------------------------------------------------------------------------- recon.runs.v1


def _run_completed(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(recon.RunCompleted, e)
    if m.mode != recon.RUN_MODE_LIVE:
        return []  # a what-if run is not a result (INV-R-9)
    c = m.counts
    counts = {
        "items": c.items_total,
        "matched": c.matched,
        "matched_with_variance": c.matched_with_variance,
        "proposed": c.proposed,
        "unmatched": c.unmatched,
        "duplicate": c.duplicate,
        "excluded": c.excluded,
        "findings": c.findings,
    }
    merchant, scope, run, completed = (
        _merchant(ev, m.merchant_id),
        _uuid("scope", m.scope_id),
        _uuid("run", m.run_id),
        _time("completed_at", m, "completed_at"),
    )
    if m.facts_hash:  # an event from before the facts file has none, and then only the counts are known
        _time("as_of", m, "as_of")
        seq = m.as_of.seconds * 1_000_000 + m.as_of.nanos // 1_000
        ev.facts = Facts(ev.tenant, merchant, scope, run, seq, _match("facts_hash", _SHA256, m.facts_hash))
        if m.facts_uri != f"recon/{ev.tenant}/facts/{m.facts_hash}":
            raise Poison("foreign_facts")
    return [
        Row(
            "recon_run_state",
            {
                "tenant_id": ev.tenant,
                "merchant_id": merchant,
                "scope_id": scope,
                "run_id": run,
                "as_of": _time("as_of", m, "as_of"),
                "completed_at": completed,
                **{k: _between("count", v, 0, 2**31 - 1) for k, v in counts.items()},
            },
        )
    ]


# ---------------------------------------------------------------------------------------------------- exceptions.v1


def _exception(
    ev: Event, exception: str, merchant: str, change: str, *, kind: str = "", amount: int | None = None, cur: str = ""
) -> list[Row]:
    return [
        Row(
            "exception_events",
            {
                "tenant_id": ev.tenant,
                "merchant_id": _merchant(ev, merchant),
                "exception_id": _uuid("exception", exception),
                "event_id": ev.id,
                "occurred_at": ev.at,
                "change": change,
                "kind": kind,
                "amount_minor": amount,
                "currency": cur,
            },
        )
    ]


def _exception_opened(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(exceptions.ExceptionOpened, e)
    kind, cur = _match("kind", _CODE, m.type), _match("currency", _CURRENCY, m.currency)
    return _exception(ev, m.exception_id, m.merchant_id, "opened", kind=kind, amount=m.amount_minor, cur=cur)


def _exception_occurred(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(exceptions.ExceptionOccurred, e)
    cur = _match("currency", _CURRENCY, m.currency)
    return _exception(ev, m.exception_id, m.merchant_id, "occurred", amount=m.amount_minor, cur=cur)


def _exception_reopened(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(exceptions.ExceptionReopened, e)
    if not m.currency:  # an event from before the field: the amount stays what was last announced
        return _exception(ev, m.exception_id, m.merchant_id, "reopened")
    cur = _match("currency", _CURRENCY, m.currency)
    return _exception(ev, m.exception_id, m.merchant_id, "reopened", amount=m.amount_minor, cur=cur)


def _exception_resolved(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(exceptions.ExceptionResolved, e)
    return _exception(ev, m.exception_id, m.merchant_id, "resolved")


def _exception_dismissed(ev: Event, e: Envelope) -> list[Row]:
    m = _payload(exceptions.ExceptionDismissed, e)
    return _exception(ev, m.exception_id, m.merchant_id, "dismissed")


# ------------------------------------------------------------------------------------------------------------ routing

Handler = Callable[[Event, Envelope], list[Row]]

# Per topic: the one service that may write to it, and the event types analytics projects.
TOPICS: Mapping[str, tuple[str, Mapping[str, Handler]]] = {
    TENANCY: (
        "platform",
        {
            "commerceos.platform.merchant.changed.v1": _merchant_changed,
            "commerceos.platform.provider_account.changed.v1": _provider_account_changed,
            "commerceos.platform.role_binding.changed.v1": _role_binding_changed,
        },
    ),
    ORDERS: (
        "orders",
        {f"commerceos.orders.order.{t}.v1": _order for t in ("placed", "updated", "cancelled", "completed")},
    ),
    CHECKOUT: (
        "checkout",
        {
            "commerceos.checkout.started.v1": _checkout_started,
            "commerceos.checkout.step_completed.v1": _checkout_step,
            "commerceos.checkout.completed.v1": _checkout_completed,
        },
    ),
    STOCK: (
        "inventory",
        {
            "commerceos.inventory.stock.shipped.v1": _stock_shipped,
            "commerceos.inventory.stock.adjusted.v1": _stock_adjusted,
        },
    ),
    TICKETS: (
        "support",
        {
            f"commerceos.support.{t}.v1": _ticket
            for t in (
                "ticket.created",
                "ticket.message_added",
                "ticket.status_changed",
                "ticket.assigned",
                "ticket.linked",
                "ticket.solved",
                "sla.warning",
                "sla.breached",
                "csat.received",
            )
        },
    ),
    RUNS: ("recon", {"commerceos.recon.run.completed.v1": _run_completed}),
    EXCEPTIONS: (
        "exceptions",
        {
            "commerceos.exceptions.exception.opened.v1": _exception_opened,
            "commerceos.exceptions.exception.occurred.v1": _exception_occurred,
            "commerceos.exceptions.exception.reopened.v1": _exception_reopened,
            "commerceos.exceptions.exception.resolved.v1": _exception_resolved,
            "commerceos.exceptions.exception.dismissed.v1": _exception_dismissed,
        },
    ),
}


def decode(topic: str, value: bytes) -> Event:
    e = Envelope()
    try:
        e.ParseFromString(value)
    except DecodeError:
        raise Poison("undecodable_envelope") from None
    try:
        source, handlers = TOPICS[topic]
        if e.source != source:
            raise Poison("wrong_source")
        ev = Event(
            id=_uuid("event_id", e.id),
            type=e.type,
            tenant=_uuid("tenant", e.tenant_id),
            merchant=_uuid("merchant", e.merchant_id) if e.merchant_id else NIL,
            at=_time("occurred_at", e, "occurred_at"),
        )
        if ev.tenant == NIL:
            raise Poison("invalid_tenant")
        handler = handlers.get(e.type)
        if handler is not None:
            ev.rows.extend(handler(ev, e))
        return ev
    except Poison as p:
        p.envelope = e
        raise
