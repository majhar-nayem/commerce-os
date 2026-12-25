"""The projector against real ClickHouse: any order, any repetition, rebuilds, and nothing lost."""

from __future__ import annotations

import itertools
import random
import threading
import uuid
from collections.abc import Sequence
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from clickhouse_connect.driver.exceptions import ClickHouseError
from stack import Stack
from synthetic import T0, Shop, World, make_world, payout, verdict

from commerceos_analytics.decode import ORDERS, Record, Row
from commerceos_analytics.projector import Projector
from commerceos_analytics.reports import Period
from commerceos_analytics.store import PROJECTIONS, Store

ALL = (date(2026, 12, 1), date(2027, 2, 28))


def state(stack: Stack) -> dict[str, list[Any]]:
    """Everything the projections say, without when it was written."""
    out = {}
    for table in (*PROJECTIONS, "projector_parked"):
        if table != "projector_progress":
            drop = {"merchant_zones": "recorded_at", "projector_parked": "parked_at"}.get(table)
            columns = f"* EXCEPT ({drop})" if drop else "*"
            out[table] = list(stack.admin.query(f"SELECT {columns} FROM {table} FINAL ORDER BY ALL").result_rows)
    return out


def empty(stack: Stack) -> None:
    stack.store.truncate()
    stack.admin.command("TRUNCATE TABLE projector_parked")  # what other tests left there


def shuffled(records: Sequence[Record], seed: int) -> list[Record]:
    """At least once, in any order."""
    rnd = random.Random(seed)
    out = [*records, *rnd.sample(list(records), len(records) // 3)]
    rnd.shuffle(out)
    return out


def replay(projector: Projector, records: Sequence[Record], seed: int) -> None:
    rnd, rest = random.Random(seed), list(records)
    while rest:
        n = rnd.randrange(1, 200)
        projector.apply(rest[:n])
        rest = rest[n:]
    # What the worker's sweep does once the topics are quiet.
    projector.retry_parked(waiting_only=True)
    projector.restamp(None)


def assert_ties_out(stack: Stack, world: World) -> None:
    for shop in world.shops:
        timezone = stack.reader.timezone(shop.tenant, shop.merchant)
        assert timezone is not None

        def report(name: str, shop: Shop = shop, timezone: str = timezone) -> list[dict[str, Any]]:
            return stack.reader.run(name, shop.tenant, shop.merchant, Period(*ALL, timezone), 3600)[1]

        sales = {
            (shop.merchant, date.fromisoformat(r["day"]), r["currency"]): [
                r["orders"],
                r["gross_minor"],
                r["discount_minor"],
                r["refunded_minor"],
            ]
            for r in report("sales")
        }
        expected = {k: v for k, v in world.sales.items() if k[0] == shop.merchant}
        assert sales == expected
        assert all(r["net_minor"] == r["gross_minor"] - r["refunded_minor"] for r in report("sales"))

        assert [r["sessions"] for r in report("funnel")] == world.funnel[shop.merchant]
        stock = {(shop.merchant, r["variant_id"], r["kind"]): r["units"] for r in report("stock")}
        assert stock == {k: v for k, v in world.stock.items() if k[0] == shop.merchant}
        total = report("support")[0]
        assert (total["channel"], total["priority"]) == ("all", "all")
        got = [total["tickets"], total["sla_breached"], total["csat_responses"], total["csat_sum"]]
        assert got == world.support[shop.merchant]
        by_status = {(shop.merchant, r["status"]): [r["exceptions"], r["amount_minor"]] for r in report("exceptions")}
        assert by_status == {k: v for k, v in world.exceptions.items() if k[0] == shop.merchant}
        assert sum(r["unmatched"] for r in report("reconciliation")) == 3

        matching = {
            (shop.merchant, r["kind"], r["outcome"]): [r["records"], r["amount_minor"], r["variance_minor"]]
            for r in report("matching")
        }
        assert matching == {k: v for k, v in world.matching.items() if k[0] == shop.merchant}
        payouts = {k[1]: v for k, v in world.payouts.items() if k[0] == shop.merchant}
        rows = {r["payout_id"]: r for r in report("payouts")}
        assert rows.keys() == payouts.keys()
        by_component: dict[tuple[str, str], int] = {}
        for name, (provider, parts, residual) in payouts.items():
            r = rows[name]
            got = [r[c] for c in ("captures_minor", "fees_minor", "refunds_minor", "other_minor", "residual_minor")]
            assert got == [parts.get(c, 0) for c in ("capture", "fee", "refund", "other")] + [residual]
            assert r["provider"] == provider
            assert r["payout_minor"] == sum(got) + r["disputes_minor"]
            for c, n in {**parts, "residual": residual}.items():
                if c != "residual" or n:
                    by_component[(provider, c)] = by_component.get((provider, c), 0) + n
        assert {(r["provider"], r["component"]): r["amount_minor"] for r in report("payout_components")} == by_component


@pytest.mark.parametrize("seed", [1, 2, 3])
def test_every_total_ties_out_and_a_rebuild_in_any_order_gives_the_same_tables(stack: Stack, seed: int) -> None:
    """The tie-out of WF-41 and INV-AN-1, for every table the projector fills."""
    world = make_world(seed)
    stack.put(*world.shops)
    empty(stack)
    replay(stack.projector, world.records, seed)  # as published
    first = state(stack)
    assert_ties_out(stack, world)

    stack.admin.command("SYSTEM REFRESH VIEW sales_daily_refresh")
    stack.admin.command("SYSTEM WAIT VIEW sales_daily_refresh")
    rows = stack.admin.query(
        "SELECT merchant_id, day, currency, orders, gross_minor, discount_minor, refunded_minor FROM sales_daily"
    ).result_rows
    assert {(r[0], r[1], r[2]): list(r[3:]) for r in rows} == world.sales  # the roll-up says the same

    for other in (seed + 100, seed + 200):
        empty(stack)
        assert not any(state(stack).values())
        replay(stack.projector, shuffled(world.records, other), other)
        got = state(stack)
        parked = got.pop("projector_parked")  # orders that came before their merchant, all projected since
        assert {p[-1] for p in parked} <= {2}
        assert got == {k: v for k, v in first.items() if k != "projector_parked"}


def test_an_order_waits_for_its_merchant_and_is_not_guessed(stack: Stack) -> None:
    shop = Shop()
    late = datetime(2026, 12, 10, 20, 30, tzinfo=UTC)  # already the 11th in Dhaka
    shop.order(placed_at=late)
    stack.projector.apply(shop.records)
    fresh = stack.reader.freshness(shop.tenant, [ORDERS])
    assert fresh.parked == 1
    assert stack.projector.retry_parked(waiting_only=True) == 0

    shop.zone("Asia/Dhaka")
    stack.projector.apply(shop.records[-1:])
    assert stack.projector.retry_parked(waiting_only=True) >= 1
    _, rows = stack.reader.run("sales", shop.tenant, shop.merchant, Period(*ALL, "Asia/Dhaka"), 3600)
    assert [(r["day"], r["orders"]) for r in rows] == [("2026-12-11", 1)]
    assert stack.reader.freshness(shop.tenant, [ORDERS]).parked == 0
    stack.projector.apply(shop.records)  # redelivered: it does not come back as parked
    assert stack.reader.freshness(shop.tenant, [ORDERS]).parked == 0


def test_a_time_zone_change_that_arrives_late_moves_the_orders_it_covers(stack: Stack) -> None:
    shop = Shop()
    shop.zone("Pacific/Honolulu")
    before, after = shop.order(placed_at=T0), shop.order(placed_at=T0 + timedelta(days=2))
    stack.projector.apply(shop.records)
    shop.zone("Pacific/Auckland", 2, T0 + timedelta(days=1))
    stack.projector.apply(shop.records[-1:])
    assert stack.projector.restamp(datetime.now(UTC) - timedelta(minutes=5)) == 1
    rows = stack.admin.query(
        "SELECT order_id, merchant_tz, placed_date FROM orders_state FINAL WHERE tenant_id = {t:UUID}",
        parameters={"t": str(shop.tenant)},
    ).result_rows
    assert {r[0]: (r[1], r[2]) for r in rows} == {
        before: ("Pacific/Honolulu", date(2026, 12, 9)),
        after: ("Pacific/Auckland", date(2026, 12, 12)),
    }
    assert stack.projector.restamp(None) == 0


def test_poison_is_parked_with_its_bytes_and_the_rest_of_the_batch_is_stored(stack: Stack) -> None:
    shop = Shop()
    shop.zone()
    shop.order()
    shop.order(currency="???")
    broken = Record(ORDERS, 7, 7_000_001, b"\xff\xfe\x00not an envelope", T0)
    stack.projector.apply([*shop.records, broken])
    assert stack.reader.freshness(shop.tenant, [ORDERS]).parked == 1
    parked = {p["reason"]: p for p in stack.reader.projection(shop.tenant)["parked"]}
    assert parked["invalid_currency"]["attributed"] is True
    assert parked["undecodable_envelope"]["attributed"] is False
    again = stack.store.parked((ORDERS, 7, 7_000_000), 1, waiting_only=False)
    assert again[0].record.value == broken.value  # byte for byte
    _, rows = stack.reader.run("sales", shop.tenant, shop.merchant, Period(*ALL, "Asia/Dhaka"), 3600)
    assert rows[0]["orders"] == 1


def test_a_row_clickhouse_refuses_is_parked_alone(stack: Stack, monkeypatch: pytest.MonkeyPatch) -> None:
    """The decoder checks what it can; a row that still breaks a table's rule must not hold up a partition."""
    shop = Shop()
    shop.zone()
    bad = shop.order(total=666)
    for _ in range(6):
        shop.order()
    insert = Store.insert

    def with_a_wrong_day(self: Store, rows: Sequence[Row]) -> None:
        for r in rows:
            if r.values.get("order_id") == bad:
                r.values["placed_date"] = date(2020, 1, 1)
        insert(self, rows)

    monkeypatch.setattr(Store, "insert", with_a_wrong_day)
    stack.projector.apply(shop.records)
    monkeypatch.undo()
    _, rows = stack.reader.run("sales", shop.tenant, shop.merchant, Period(*ALL, "Asia/Dhaka"), 3600)
    assert rows[0]["orders"] == 6
    parked = stack.reader.projection(shop.tenant)["parked"]
    assert [p["reason"] for p in parked if p["attributed"]] == ["refused_by_store"]
    stack.projector.retry_parked(waiting_only=False)  # as a fixed version does when it starts
    _, rows = stack.reader.run("sales", shop.tenant, shop.merchant, Period(*ALL, "Asia/Dhaka"), 3600)
    assert rows[0]["orders"] == 7


def test_clickhouse_failing_is_not_the_records_fault(stack: Stack, monkeypatch: pytest.MonkeyPatch) -> None:
    from clickhouse_connect.driver.exceptions import OperationalError

    def down(self: Store, rows: Sequence[Row]) -> None:
        raise OperationalError("connection refused")

    shop = Shop()
    shop.zone()
    shop.order()
    monkeypatch.setattr(Store, "insert", down)
    with pytest.raises(OperationalError):
        stack.projector.apply(shop.records)
    monkeypatch.undo()
    assert stack.reader.freshness(shop.tenant, [ORDERS]).parked == 0


def test_a_batch_spanning_many_years_is_stored(stack: Stack) -> None:
    """A rebuild meets more months in one batch than ClickHouse allows partitions in one insert by default."""
    shop = Shop()
    shop.zone(at=datetime(2005, 1, 1, tzinfo=UTC))
    for month in range(150):
        shop.order(placed_at=datetime(2010 + month // 12, month % 12 + 1, 5, tzinfo=UTC))
    stack.projector.apply(shop.records)
    count = "SELECT count() FROM orders_state FINAL WHERE tenant_id = {t:UUID}"
    assert stack.admin.query(count, parameters={"t": str(shop.tenant)}).result_rows == [(150,)]


def test_race_each_event_of_an_entity_through_another_projector(stack: Stack) -> None:
    """After a rebalance two workers may hold records of the same ticket. Each thread here applies only some of the
    events, so whoever computes the state last must have seen what the others stored."""
    shop = Shop()
    shop.zone()
    stack.projector.apply(shop.records)
    solved: dict[str, Any] = {"status": "solved", "responded_after": 30, "solved_after": 90}
    entities = []
    for _ in range(25):
        first = len(shop.records)
        ticket, exception = shop.ticket(), shop.exception()
        shop.ticket("sla.breached", ticket=ticket)
        shop.ticket("ticket.solved", ticket=ticket, version=2, **solved)
        shop.ticket("csat.received", ticket=ticket, version=2, score=4, **solved)
        shop.exception("occurred", exception=exception, amount=777, at=T0 + timedelta(hours=1))
        shop.exception("resolved", exception=exception, at=T0 + timedelta(hours=2))
        entities.append(shop.records[first:])
    workers = len(entities[0])
    errors: list[Exception] = []
    barrier = threading.Barrier(workers)

    def work(n: int) -> None:
        for events in entities:
            barrier.wait()
            try:
                stack.projector.apply([events[n]])
            except ClickHouseError as e:
                errors.append(e)

    threads = [threading.Thread(target=work, args=(i,)) for i in range(workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    tenant = {"t": str(shop.tenant)}
    tickets = stack.admin.query(
        "SELECT status, first_response_seconds, resolution_seconds, sla_breached, csat, count() "
        "FROM support_ticket_state FINAL WHERE tenant_id = {t:UUID} GROUP BY ALL",
        parameters=tenant,
    ).result_rows
    assert tickets == [("solved", 30, 90, 1, 4, 25)]
    states = stack.admin.query(
        "SELECT status, kind, amount_minor, count() FROM exceptions_state FINAL "
        "WHERE tenant_id = {t:UUID} GROUP BY ALL",
        parameters=tenant,
    ).result_rows
    assert states == [("resolved", "unmatched_order", 777, 25)]


def test_an_exception_without_its_opening_has_no_row_until_it_arrives(stack: Stack) -> None:
    shop = Shop()
    exception = uuid.uuid4()
    shop.exception("opened", exception=exception, at=T0)
    shop.exception("dismissed", exception=exception, at=T0 + timedelta(hours=1))
    query = "SELECT status FROM exceptions_state FINAL WHERE exception_id = {id:UUID}"
    stack.projector.apply(shop.records[1:])
    assert stack.admin.query(query, parameters={"id": str(exception)}).result_rows == []
    stack.projector.apply(shop.records[:1])
    assert stack.admin.query(query, parameters={"id": str(exception)}).result_rows == [("dismissed",)]


def test_a_reopened_exception_is_open_in_every_order_of_arrival(stack: Stack) -> None:
    """The events carry no version: their own time decides, and never when they arrived."""
    for order in itertools.permutations(range(3)):
        shop = Shop()
        exception = shop.exception("opened", at=T0)
        shop.exception("resolved", exception=exception, at=T0 + timedelta(hours=1))
        shop.exception("reopened", exception=exception, at=T0 + timedelta(hours=2))
        for i in order:
            stack.projector.apply([shop.records[i]])
        rows = stack.admin.query(
            "SELECT status, resolved_at FROM exceptions_state FINAL WHERE exception_id = {id:UUID}",
            parameters={"id": str(exception)},
        ).result_rows
        assert rows == [("open", None)], order


def test_a_reopened_exception_counts_with_the_amount_it_came_back_with(stack: Stack) -> None:
    for came_back, want in ((7_500, 7_500), (0, 5_000)):  # 0: an event from before the field says nothing
        for order in itertools.permutations(range(3)):
            shop = Shop()
            exception = shop.exception("opened", at=T0)
            shop.exception("resolved", exception=exception, at=T0 + timedelta(hours=1))
            shop.exception("reopened", exception=exception, amount=came_back, at=T0 + timedelta(hours=2))
            for i in order:
                stack.projector.apply([shop.records[i]])
            rows = stack.admin.query(
                "SELECT amount_minor, currency FROM exceptions_state FINAL WHERE exception_id = {id:UUID}",
                parameters={"id": str(exception)},
            ).result_rows
            assert rows == [(want, "BDT")], order


def test_a_rebuild_keeps_what_is_still_parked_and_forgets_what_was_resolved(stack: Stack) -> None:
    empty(stack)
    shop = Shop()
    shop.order(currency="???")
    shop.order()  # waits for its merchant
    stack.projector.apply(shop.records)
    shop.zone()
    stack.projector.apply(shop.records[-1:])
    assert stack.projector.retry_parked(waiting_only=True) == 1
    stack.store.truncate()
    assert [p.reason for p in stack.store.parked(("", -1, -1), 10, waiting_only=False)] == ["invalid_currency"]
    # The replay meets the order before its merchant again: it must wait again, visibly, and not be lost.
    stack.projector.apply(shop.records[1:2])
    assert stack.reader.freshness(shop.tenant, [ORDERS]).parked == 2
    stack.projector.apply(shop.records)
    assert stack.projector.retry_parked(waiting_only=True) == 1


def _payouts(stack: Stack, shop: Shop) -> list[tuple[Any, ...]]:
    _, rows = stack.reader.run("payouts", shop.tenant, shop.merchant, Period(*ALL, "Asia/Dhaka"), 3600)
    return [(r["payout_id"], r["captures_minor"], r["fees_minor"], r["residual_minor"]) for r in rows]


def test_a_payout_explained_better_later_leaves_nothing_of_its_first_explanation(stack: Stack) -> None:
    """Whichever run arrives last: a component that is gone, a residual that is closed, and a date that moved."""
    for order in itertools.permutations(range(3)):
        shop = Shop()
        shop.zone()
        account, scope = shop.account("stripe"), uuid.uuid4()
        shop.run(scope, facts=[payout(account, "po_1", {"fee": -30}, residual=930)])
        shop.run(scope, at=T0 + timedelta(hours=1), facts=[payout(account, "po_1", {"other": 5}, residual=895)])
        last = payout(account, "po_1", {"capture": 900}, day=date(2027, 1, 2))
        shop.run(scope, at=T0 + timedelta(hours=2), facts=[last])
        stack.put(shop)
        stack.projector.apply(shop.records[:2])
        for i in order:
            stack.projector.apply([shop.records[2 + i]])
        assert _payouts(stack, shop) == [("po_1", 900, 0, 0)], order


def test_a_run_whose_facts_are_not_there_waits_for_them_visibly(stack: Stack) -> None:
    shop = Shop()
    shop.zone()
    account = shop.account("stripe")
    shop.run(uuid.uuid4(), matched=1, facts=[verdict(account, "1"), payout(account, "po_1", {"capture": 5})])
    shop.run(uuid.uuid4(), matched=1, facts=b"nonsense")
    stack.projector.apply(shop.records)
    period = Period(*ALL, "Asia/Dhaka")
    fresh, runs = stack.reader.run("reconciliation", shop.tenant, shop.merchant, period, 3600)
    assert (fresh.parked, len(runs)) == (2, 2)  # the counts came with the events
    assert _payouts(stack, shop) == []

    stack.put(shop)
    stack.projector.retry_parked(waiting_only=True)
    assert _payouts(stack, shop) == [("po_1", 5, 0, 0)]
    # The right bytes that make no sense stay parked, under the reason they have now.
    parked = [p["reason"] for p in stack.reader.projection(shop.tenant)["parked"] if p["attributed"]]
    assert parked == ["facts_invalid"]
