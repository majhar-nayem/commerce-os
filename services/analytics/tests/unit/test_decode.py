"""What each event becomes, and which records are poison."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta

import pytest
from commerceos.checkout.v1 import events_pb2 as checkout
from commerceos.events.v1.envelope_pb2 import Envelope
from commerceos.inventory.v1 import events_pb2 as inventory
from commerceos.orders.v1 import events_pb2 as orders
from commerceos.platform.v1 import events_pb2 as platform
from synthetic import T0, Shop

from commerceos_analytics.decode import CHECKOUT, ORDERS, STOCK, TENANCY, Poison, Record, Row, decode
from commerceos_analytics.projector import _stamp, zone_at
from commerceos_analytics.store import Zone


def rows(r: Record) -> list[Row]:
    return decode(r.topic, r.value).rows


def test_an_order_keeps_amounts_exact_and_leaves_the_customer_out() -> None:
    shop = Shop()
    big = 2**62 + 1
    shop.order(total=big, discount=-300, refunded=2**53 + 1, quantity=3)
    [row] = rows(shop.records[0])
    v = row.values
    assert (v["total_minor"], v["discount_minor"], v["refunded_minor"], v["items"]) == (big, -300, 2**53 + 1, 3)
    assert v["customer_id"] is None
    assert v["channel"] == "unknown"


def test_a_gift_card_that_covers_the_total_is_the_payment() -> None:
    shop = Shop()
    shop.checkout("started")
    assert rows(shop.records[1]) == []  # reserve_promotions succeeds in every checkout and proves nothing by itself
    shop = Shop()
    shop.checkout("started", "placed", gift_card=True)
    started, promotions, completed = (rows(r) for r in shop.records)
    assert [r.values["step"] for r in started] == ["checkout_started"]
    assert [r.values["step"] for r in promotions] == ["payment_submitted"]
    # An event from before covers_total did not say so, and then only the completion does.
    assert sorted(r.values["step"] for r in completed) == ["order_placed", "payment_submitted"]
    assert len({r.values["event_id"] for r in completed}) == 2
    assert completed == rows(shop.records[2])  # the derived identity is the same every time


def test_stock_leaves_as_a_negative_quantity() -> None:
    shop, variant, location = Shop(), uuid.uuid4(), uuid.uuid4()
    shop.shipped(variant, location, 2, 2)
    shop.moved(variant, location, "transfer_out", 4)
    shop.moved(variant, location, "transfer_in", 4)
    shop.moved(variant, location, "adjust", -1)
    got = [(r.values["kind"], r.values["quantity"]) for record in shop.records for r in rows(record)]
    assert got == [("ship", -2), ("ship", -2), ("transfer_out", -4), ("transfer_in", 4), ("adjust", -1)]
    assert len({r.values["movement_id"] for r in rows(shop.records[0])}) == 2  # two equal lines stay two


def test_a_what_if_run_and_an_unused_type_give_no_rows() -> None:
    shop = Shop()
    shop.run(uuid.uuid4(), matched=1, unmatched=0, live=False)
    shop.publish(ORDERS, "commerceos.orders.return.requested.v1", orders.ReturnRequested())
    shop.publish(ORDERS, "commerceos.orders.something.new.v1", orders.ReturnRequested())
    assert [rows(r) for r in shop.records] == [[], [], []]


def _merchant(timezone: str) -> Callable[[Shop], object]:
    m = platform.MerchantChanged(merchant_id=str(uuid.uuid4()), timezone=timezone, version=1)
    return lambda s: s.publish(TENANCY, "commerceos.platform.merchant.changed.v1", m)


STEP = "commerceos.checkout.step_completed.v1"
ADJUSTED = "commerceos.inventory.stock.adjusted.v1"


@pytest.mark.parametrize(
    ("make", "reason"),
    [
        (lambda s: s.publish(ORDERS, "commerceos.orders.order.placed.v1", orders.OrderPlaced()), "missing_order"),
        (
            lambda s: s.publish(ORDERS, "commerceos.orders.order.placed.v1", orders.OrderPlaced(), source="checkout"),
            "wrong_source",
        ),
        (lambda s: s.order(currency="bdt"), "invalid_currency"),
        (lambda s: s.order(version=0), "version_out_of_range"),
        (lambda s: s.order(placed_at=datetime(1999, 1, 1, tzinfo=UTC), at=T0), "placed_at_out_of_range"),
        (lambda s: s.ticket("csat.received", score=6), "csat_out_of_range"),
        (_merchant("Mars/Olympus"), "unknown_timezone"),
        (_merchant("../../etc/passwd"), "unknown_timezone"),
        (_merchant(""), "unknown_timezone"),
        (
            lambda s: s.publish(
                CHECKOUT, STEP, checkout.CheckoutStepCompleted(cart_ref="a b", step="create_payment_intent")
            ),
            "invalid_session",
        ),
        (
            lambda s: s.publish(STOCK, ADJUSTED, inventory.StockAdjusted(movement_id=str(uuid.uuid4()))),
            "unknown_movement_kind",
        ),
        (lambda s: s.shipped(uuid.uuid4(), uuid.uuid4(), 2**40), "quantity_out_of_range"),
    ],
)
def test_a_record_that_cannot_be_right_is_poison(make: Callable[[Shop], object], reason: str) -> None:
    shop = Shop()
    make(shop)
    with pytest.raises(Poison) as p:
        rows(shop.records[0])
    assert p.value.reason == reason
    assert p.value.envelope is not None
    assert p.value.envelope.tenant_id == str(shop.tenant)


def test_bytes_that_are_no_envelope_and_another_merchants_order_are_poison() -> None:
    with pytest.raises(Poison, match="undecodable_envelope"):
        decode(ORDERS, b"\xff\xff\xff")
    with pytest.raises(Poison, match="wrong_source"):
        decode(ORDERS, b"")
    shop = Shop()
    shop.order()
    e = Envelope.FromString(shop.records[0].value)
    e.merchant_id = str(uuid.uuid4())
    with pytest.raises(Poison, match="merchant_mismatch"):
        decode(ORDERS, e.SerializeToString())


def test_a_day_is_the_merchants_day_on_both_sides_of_a_clock_change() -> None:
    """M7.3 in New York, where the clocks went back on 1 November 2026."""
    shop = Shop()
    cases = {
        datetime(2026, 11, 1, 3, 30, tzinfo=UTC): date(2026, 10, 31),  # 23:30 EDT
        datetime(2026, 11, 1, 4, 30, tzinfo=UTC): date(2026, 11, 1),  # 00:30 EDT
        datetime(2026, 11, 2, 4, 30, tzinfo=UTC): date(2026, 11, 1),  # 23:30 EST
    }
    for at in cases:
        shop.order(placed_at=at)
    got = [_stamp(rows(r)[0], "America/New_York").values["placed_date"] for r in shop.records]
    assert got == list(cases.values())


def test_the_zone_in_force_when_the_order_was_placed_decides() -> None:
    zones = [Zone(1, T0, "Asia/Dhaka"), Zone(2, T0 + timedelta(days=1), "Asia/Tokyo")]
    assert zone_at([], T0) is None
    assert zone_at(zones, T0 - timedelta(days=5)) == "Asia/Dhaka"  # before the first: the first one known
    assert zone_at(zones, T0 + timedelta(hours=23)) == "Asia/Dhaka"
    assert zone_at(zones, T0 + timedelta(days=1)) == "Asia/Tokyo"
    assert zone_at(zones[::-1], T0) == "Asia/Dhaka"
