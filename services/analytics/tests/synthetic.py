"""Synthetic events, built with the real contracts in the shapes the producing services publish, and a synthetic
world whose totals are known without looking at the projector."""

from __future__ import annotations

import hashlib
import json
import random
import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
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
from google.protobuf.message import Message
from google.protobuf.timestamp_pb2 import Timestamp

from commerceos_analytics.decode import CHECKOUT, EXCEPTIONS, ORDERS, RUNS, STOCK, TENANCY, TICKETS, Record

T0 = datetime(2026, 12, 10, 9, 0, tzinfo=UTC)
DAY0 = T0.date()
SOURCES = {
    TENANCY: "platform",
    ORDERS: "orders",
    CHECKOUT: "checkout",
    STOCK: "inventory",
    TICKETS: "support",
    RUNS: "recon",
    EXCEPTIONS: "exceptions",
}


def ts(t: datetime) -> Timestamp:
    out = Timestamp()
    out.FromDatetime(t)
    return out


@dataclass
class Shop:
    """One merchant of one tenant, and every record its services publish, in the order they happened."""

    tenant: uuid.UUID = field(default_factory=uuid.uuid4)
    merchant: uuid.UUID = field(default_factory=uuid.uuid4)
    records: list[Record] = field(default_factory=list)
    files: dict[str, bytes] = field(default_factory=dict)  # the facts files of its runs, by hash

    def publish(
        self, topic: str, kind: str, data: Message, at: datetime = T0, *, tenant_wide: bool = False, source: str = ""
    ) -> Record:
        envelope = Envelope(
            id=str(uuid.uuid4()),
            type=kind,
            source=source or SOURCES[topic],
            tenant_id=str(self.tenant),
            merchant_id="" if tenant_wide else str(self.merchant),
            occurred_at=ts(at),
            schema_version=1,
            data=data.SerializeToString(),
        )
        record = Record(topic, 0, next(_offsets), envelope.SerializeToString(), at)
        self.records.append(record)
        return record

    def zone(self, timezone: str = "Asia/Dhaka", version: int = 1, at: datetime = T0 - timedelta(days=900)) -> Record:
        m = platform.MerchantChanged(
            merchant_id=str(self.merchant),
            timezone=timezone,
            reporting_currency="BDT",
            status="active",
            version=version,
        )
        return self.publish(TENANCY, "commerceos.platform.merchant.changed.v1", m, at)

    def bind(
        self,
        principal: uuid.UUID,
        role: str,
        *,
        tenant_wide: bool = False,
        kind: str = "user",
        binding: uuid.UUID | None = None,
        revoked: bool = False,
    ) -> uuid.UUID:
        binding = binding or uuid.uuid4()
        m = platform.RoleBindingChanged(
            binding_id=str(binding),
            principal_type=kind,
            principal_id=str(principal),
            role=role,
            merchant_id="" if tenant_wide else str(self.merchant),
            revoked=revoked,
            version=2 if revoked else 1,
        )
        self.publish(TENANCY, "commerceos.platform.role_binding.changed.v1", m, tenant_wide=tenant_wide)
        return binding

    def order(
        self,
        what: str = "placed",
        *,
        order: uuid.UUID | None = None,
        total: int = 10_000,
        discount: int = 0,
        refunded: int = 0,
        currency: str = "BDT",
        version: int = 1,
        placed_at: datetime = T0,
        quantity: int = 1,
        status: str = "",
        at: datetime | None = None,
    ) -> uuid.UUID:
        order = order or uuid.uuid4()
        o = orders.Order(
            order_id=str(order),
            order_number="A-1001",
            merchant_id=str(self.merchant),
            customer_id=str(uuid.uuid4()),
            currency=currency,
            subtotal_minor=total - discount,
            discount_minor=discount,
            total_minor=total,
            order_status=status or {"cancelled": "cancelled", "completed": "completed"}.get(what, "placed"),
            lines=[orders.OrderLine(line_no=1, quantity=quantity)],
            tenders=[
                orders.Tender(tender_index=1, kind="provider", amount_minor=total, refunded_minor=refunded),
            ],
            placed_at=ts(placed_at),
            version=version,
        )
        self.publish(ORDERS, f"commerceos.orders.order.{what}.v1", orders.OrderPlaced(order=o), at or placed_at)
        return order

    def checkout(self, *steps: str, at: datetime = T0, cart: str = "", gift_card: bool = False) -> str:
        """started, submitted, placed: ten seconds apart, as checkout announces them."""
        cart = cart or str(uuid.uuid4())
        for i, step in enumerate(steps):
            now = at + timedelta(seconds=10 * i)
            if step == "started":
                self.publish(CHECKOUT, "commerceos.checkout.started.v1", checkout.CheckoutStarted(cart_ref=cart), now)
                m = checkout.CheckoutStepCompleted(
                    cart_ref=cart, step="reserve_promotions", attempts=1, covers_total=gift_card
                )
                self.publish(CHECKOUT, "commerceos.checkout.step_completed.v1", m, now)
            elif step == "submitted":
                m = checkout.CheckoutStepCompleted(cart_ref=cart, step="create_payment_intent", attempts=1)
                self.publish(CHECKOUT, "commerceos.checkout.step_completed.v1", m, now)
            else:
                done = checkout.CheckoutCompleted(
                    cart_ref=cart, order_id=str(uuid.uuid4()), payment_intent_id="" if gift_card else str(uuid.uuid4())
                )
                self.publish(CHECKOUT, "commerceos.checkout.completed.v1", done, now)
        return cart

    def shipped(self, variant: uuid.UUID, location: uuid.UUID, *quantities: int, at: datetime = T0) -> None:
        m = inventory.StockShipped(
            shipment_ref="s-1",
            shipped=[
                inventory.ReservationLine(variant_id=str(variant), location_id=str(location), quantity=q)
                for q in quantities
            ],
        )
        self.publish(STOCK, "commerceos.inventory.stock.shipped.v1", m, at)

    def moved(self, variant: uuid.UUID, location: uuid.UUID, kind: str, quantity: int, at: datetime = T0) -> None:
        m = inventory.StockAdjusted(
            movement_id=str(uuid.uuid4()),
            kind=f"MOVEMENT_KIND_{kind.upper()}",
            quantity=quantity,
            level=inventory.StockLevel(variant_id=str(variant), location_id=str(location)),
        )
        self.publish(STOCK, "commerceos.inventory.stock.adjusted.v1", m, at)

    def ticket(
        self,
        kind: str = "ticket.created",
        *,
        ticket: uuid.UUID | None = None,
        version: int = 1,
        status: str = "new",
        channel: str = "email",
        priority: str = "normal",
        created_at: datetime = T0,
        responded_after: int | None = None,
        solved_after: int | None = None,
        score: int = 0,
        at: datetime | None = None,
    ) -> uuid.UUID:
        ticket = ticket or uuid.uuid4()
        t = support.Ticket(
            ticket_id=str(ticket),
            number=1,
            channel=channel,
            status=status,
            priority=priority,
            created_at=ts(created_at),
            version=version,
        )
        if responded_after is not None:
            t.first_responded_at.CopyFrom(ts(created_at + timedelta(seconds=responded_after)))
        if solved_after is not None:
            t.solved_at.CopyFrom(ts(created_at + timedelta(seconds=solved_after)))
        m: Message = support.CsatReceived(ticket=t, score=score) if score else support.TicketCreated(ticket=t)
        self.publish(TICKETS, f"commerceos.support.{kind}.v1", m, at or created_at)
        return ticket

    def account(self, provider: str, account: uuid.UUID | None = None, version: int = 1) -> uuid.UUID:
        account = account or uuid.uuid4()
        m = platform.ProviderAccountChanged(
            account_id=str(account),
            merchant_id=str(self.merchant),
            provider=provider,
            account_kind="psp",
            currency="BDT",
            status="active",
            version=version,
        )
        self.publish(TENANCY, "commerceos.platform.provider_account.changed.v1", m)
        return account

    def put_facts(self, root: Path) -> None:
        folder = root / "recon" / str(self.tenant) / "facts"
        folder.mkdir(parents=True, exist_ok=True)
        for digest, content in self.files.items():
            (folder / digest).write_bytes(content)

    def run(
        self,
        scope: uuid.UUID,
        *,
        matched: int = 0,
        unmatched: int = 0,
        at: datetime = T0,
        live: bool = True,
        facts: list[dict[str, Any]] | bytes | None = None,
    ) -> uuid.UUID:
        run = uuid.uuid4()
        claim: dict[str, Any] = {}
        if facts is not None:
            content = facts if isinstance(facts, bytes) else b"".join(json.dumps(f).encode() + b"\n" for f in facts)
            digest = hashlib.sha256(content).hexdigest()
            self.files[digest] = content
            claim = {"facts_uri": f"recon/{self.tenant}/facts/{digest}", "facts_hash": digest}
        m = recon.RunCompleted(
            run_id=str(run),
            scope_id=str(scope),
            merchant_id=str(self.merchant),
            mode=recon.RUN_MODE_LIVE if live else recon.RUN_MODE_WHAT_IF,
            counts=recon.RunCounts(
                items_total=matched + unmatched, matched=matched, unmatched=unmatched, findings=unmatched
            ),
            as_of=ts(at - timedelta(minutes=1)),
            completed_at=ts(at),
            **claim,
        )
        self.publish(RUNS, "commerceos.recon.run.completed.v1", m, at)
        return run

    def exception(
        self,
        change: str = "opened",
        *,
        exception: uuid.UUID | None = None,
        amount: int = 5_000,
        kind: str = "unmatched_order",
        at: datetime = T0,
    ) -> uuid.UUID:
        exception = exception or uuid.uuid4()
        ids: Any = {"exception_id": str(exception), "merchant_id": str(self.merchant)}
        m: Message
        if change == "opened":
            m = exceptions.ExceptionOpened(**ids, type=kind, amount_minor=amount, currency="BDT", opened_at=ts(at))
        elif change == "occurred":
            m = exceptions.ExceptionOccurred(**ids, amount_minor=amount, currency="BDT")
        elif change == "reopened":
            m = exceptions.ExceptionReopened(
                **ids, cause="fingerprint_reappeared", amount_minor=amount, currency="BDT" if amount else ""
            )
        elif change == "resolved":
            m = exceptions.ExceptionResolved(**ids, closed_reason="resolved_by_reconciliation")
        else:
            m = exceptions.ExceptionDismissed(**ids)
        self.publish(EXCEPTIONS, f"commerceos.exceptions.exception.{change}.v1", m, at)
        return exception


def verdict(
    account: uuid.UUID,
    record: str,
    outcome: str = "matched",
    *,
    kind: str = "order",
    amount: int = 1_000,
    variance: int = 0,
    currency: str = "BDT",
    at: datetime | None = T0,
    booked: date | None = None,
) -> dict[str, Any]:
    when = {"booked_on": booked.isoformat()} if booked else {"occurred_at": (at or T0).isoformat()}
    return {
        "type": "record",
        "record_key": hashlib.sha256(f"{kind}/{account}/{record}".encode()).hexdigest(),
        "kind": kind,
        "account_id": str(account),
        **when,
        "outcome": outcome,
        "amount_minor": amount,
        "currency": currency,
        "variance_minor": variance,
    }


def payout(
    account: uuid.UUID, payout_id: str, components: dict[str, int], *, residual: int = 0, day: date = DAY0
) -> dict[str, Any]:
    return {
        "type": "payout",
        "payout_id": payout_id,
        "account_id": str(account),
        "payout_date": day.isoformat(),
        "payout_amount_minor": -sum(components.values()) - residual,
        "currency": "BDT",
        "components": [{"component": c, "amount_minor": n, "record_count": 1} for c, n in components.items()],
        "residual_minor": residual,
        "status": "residual" if residual else "balanced",
    }


class _Offsets:
    def __init__(self) -> None:
        self._next = 0

    def __next__(self) -> int:
        self._next += 1
        return self._next


_offsets = _Offsets()


@dataclass
class World:
    """Shops with a random history, and what must be true of it, added up while it is made up."""

    shops: list[Shop]
    # (merchant, business day, currency) -> orders, gross, discount, refunded
    sales: dict[tuple[uuid.UUID, date, str], list[int]]
    # merchant -> sessions that reached started, submitted, placed
    funnel: dict[uuid.UUID, list[int]]
    # (merchant, variant, kind) -> units
    stock: dict[tuple[uuid.UUID, str, str], int]
    # merchant -> tickets, breached, scores, sum of scores
    support: dict[uuid.UUID, list[int]]
    # (merchant, status) -> exceptions, amount
    exceptions: dict[tuple[uuid.UUID, str], list[int]]
    # (merchant, kind, outcome) -> records, amount, variance
    matching: dict[tuple[uuid.UUID, str, str], list[int]]
    # (merchant, payout) -> provider, components, residual
    payouts: dict[tuple[uuid.UUID, str], tuple[str, dict[str, int], int]]

    @property
    def records(self) -> list[Record]:
        return [r for shop in self.shops for r in shop.records]


def make_world(seed: int, orders_per_shop: int = 60) -> World:
    rnd = random.Random(seed)
    tenant = uuid.uuid4()
    world = World(
        [],
        defaultdict(lambda: [0] * 4),
        defaultdict(lambda: [0] * 3),
        defaultdict(int),
        {},
        {},
        defaultdict(lambda: [0] * 3),
        {},
    )
    # Two zone histories: one that never changes, one that moves across the date line half way through.
    for moves in (False, True):
        shop = Shop(tenant=tenant)
        world.shops.append(shop)
        zone, moved_at = ("America/New_York", None) if not moves else ("Pacific/Honolulu", T0 + timedelta(days=10))
        shop.zone(zone)
        if moved_at is not None:
            shop.zone("Pacific/Auckland", 2, moved_at)
        for _ in range(orders_per_shop):
            placed = T0 + timedelta(seconds=rnd.randrange(20 * 86_400), milliseconds=rnd.randrange(1000))
            total, currency = rnd.randrange(1, 10**12), rnd.choice(["BDT", "USD", "JPY"])
            discount, refunded = -rnd.randrange(0, 500), 0
            order = shop.order(total=total, discount=discount, currency=currency, placed_at=placed)
            version = 1
            for _ in range(rnd.randrange(3)):
                version += 1
                refunded = rnd.randrange(refunded, total + 1)
                shop.order(
                    "updated", order=order, total=total, discount=discount, refunded=refunded, currency=currency,
                    version=version, placed_at=placed, at=placed + timedelta(days=version),
                )  # fmt: skip
            if rnd.random() < 0.2:
                shop.order(
                    "cancelled", order=order, total=total, discount=discount, refunded=refunded, currency=currency,
                    version=version + 1, placed_at=placed, at=placed + timedelta(days=9),
                )  # fmt: skip
                continue
            in_force = "Pacific/Auckland" if moved_at is not None and placed >= moved_at else zone
            cell = world.sales[(shop.merchant, placed.astimezone(ZoneInfo(in_force)).date(), currency)]
            for i, n in enumerate((1, total, discount, refunded)):
                cell[i] += n
        for _ in range(30):
            reached = rnd.randrange(1, 4)
            shop.checkout(
                *("started", "submitted", "placed")[:reached], at=T0 + timedelta(minutes=rnd.randrange(20_000))
            )
            for i in range(reached):
                world.funnel[shop.merchant][i] += 1
        variant, location = uuid.uuid4(), uuid.uuid4()
        for _ in range(20):
            at, units = T0 + timedelta(minutes=rnd.randrange(20_000)), rnd.randrange(1, 50)
            kind = rnd.choice(["receive", "transfer_out", "ship"])
            if kind == "ship":
                shop.shipped(variant, location, units, 1, at=at)
                world.stock[(shop.merchant, str(variant), kind)] -= units + 1
            else:
                shop.moved(variant, location, kind, units, at)
                world.stock[(shop.merchant, str(variant), kind)] += units if kind == "receive" else -units
        tickets = [0, 0, 0, 0]
        for _ in range(25):
            created = T0 + timedelta(minutes=rnd.randrange(20_000))
            ticket, version = shop.ticket(created_at=created), 1
            tickets[0] += 1
            if rnd.random() < 0.4:
                shop.ticket("sla.breached", ticket=ticket, created_at=created, at=created + timedelta(hours=1))
                tickets[1] += 1
            if rnd.random() < 0.6:
                version += 1
                solved = {"status": "solved", "responded_after": 60, "solved_after": 600}
                shop.ticket("ticket.solved", ticket=ticket, version=2, created_at=created, **solved)  # type: ignore[arg-type]
                if rnd.random() < 0.5:
                    score = rnd.randrange(1, 6)
                    shop.ticket(
                        "csat.received", ticket=ticket, version=2, created_at=created, score=score, **solved  # type: ignore[arg-type]
                    )  # fmt: skip
                    tickets[2] += 1
                    tickets[3] += score
        world.support[shop.merchant] = tickets
        for _ in range(25):
            opened = T0 + timedelta(minutes=rnd.randrange(20_000))
            amount, status = rnd.randrange(1, 10**9), "open"
            exception = shop.exception(amount=amount, at=opened)
            for i in range(rnd.randrange(4)):
                at = opened + timedelta(hours=i + 1)
                if status == "open" and rnd.random() < 0.3:
                    amount = rnd.randrange(1, 10**9)
                    shop.exception("occurred", exception=exception, amount=amount, at=at)
                elif status == "open":
                    change = rnd.choice(["resolved", "dismissed"])
                    status = change
                    shop.exception(change, exception=exception, at=at)
                else:
                    status, amount = "open", rnd.randrange(1, 10**9)
                    shop.exception("reopened", exception=exception, amount=amount, at=at)
            total_of = world.exceptions.setdefault((shop.merchant, status), [0, 0])
            total_of[0] += 1
            total_of[1] += amount
        for i in range(3):
            shop.run(uuid.uuid4(), matched=100 * i, unmatched=i, at=T0 + timedelta(days=i))
        _reconcile(rnd, shop, world)
    return world


def _reconcile(rnd: random.Random, shop: Shop, world: World) -> None:
    """One scope, run after run: each says something about some records and payouts, and the last word counts."""
    accounts = {shop.account(p): p for p in ("stripe", "generic")}
    scope, said, paid = uuid.uuid4(), {}, {}
    for i in range(8):
        facts = []
        for n in rnd.sample(range(40), 15):
            account = list(accounts)[n % 2]
            kind = "bank_statement_line" if n % 5 == 0 else "provider_transaction"
            fact = verdict(
                account, str(n), rnd.choice(["matched", "unmatched", "matched_with_variance"]), kind=kind,
                amount=rnd.randrange(-(10**12), 10**12), variance=rnd.randrange(-50, 50),
                at=T0 + timedelta(days=n % 9), booked=T0.date() if n % 5 == 0 else None,
            )  # fmt: skip
            facts.append(fact)
            said[n] = fact
        for n in rnd.sample(range(6), 3):
            account = list(accounts)[n % 2]
            parts = {c: rnd.randrange(-(10**9), 10**12) for c in rnd.sample(["capture", "fee", "refund", "other"], 2)}
            residual = rnd.choice([0, rnd.randrange(1, 500)])
            facts.append(payout(account, f"po_{n}", parts, residual=residual, day=T0.date() + timedelta(days=n)))
            paid[f"po_{n}"] = (accounts[account], parts, residual)
        shop.run(scope, at=T0 + timedelta(hours=i), facts=facts)
    for fact in said.values():
        cell = world.matching[(shop.merchant, fact["kind"], fact["outcome"])]
        for i, x in enumerate((1, fact["amount_minor"], fact["variance_minor"])):
            cell[i] += x
    world.payouts |= {(shop.merchant, p): v for p, v in paid.items()}
