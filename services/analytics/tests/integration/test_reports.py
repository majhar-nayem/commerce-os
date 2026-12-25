"""The API against real ClickHouse: what the reports say, and who may read them."""

from __future__ import annotations

import csv
import io
import uuid
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from clickhouse_connect.driver.exceptions import ClickHouseError
from fastapi.testclient import TestClient
from stack import Stack, login
from synthetic import T0, Shop, payout, verdict

from commerceos_analytics import api, config
from commerceos_analytics.decode import TOPICS
from commerceos_analytics.store import Progress, connect

GATEWAY, SERVICE = "g" * 32, "s" * 32
CFG = config.load(
    {
        "ANALYTICS_MODE": "api",
        "ANALYTICS_CLICKHOUSE_URL": "http://unused:x@unused",
        "ANALYTICS_GATEWAY_TOKEN": GATEWAY,
        "ANALYTICS_SERVICE_TOKEN": SERVICE,
    }
)
DECEMBER = {"from": "2026-12-01", "to": "2026-12-31"}


@pytest.fixture(scope="module")
def client(stack: Stack) -> TestClient:
    caught_up(stack)
    return TestClient(api.build(CFG, stack.reader, stack.reader.ping), raise_server_exceptions=False)


def caught_up(stack: Stack, at: datetime | None = None) -> None:
    stack.store.report_progress([Progress(t, 0, 10, 10, at or datetime.now(UTC)) for t in TOPICS])


def get(client: TestClient, shop: Shop, who: uuid.UUID, report: str, kind: str = "user", **params: str) -> Any:
    return client.get(
        f"/v1/merchants/{shop.merchant}/reports/{report}",
        params=DECEMBER | params,
        headers={
            "X-Gateway-Token": GATEWAY,
            "X-Tenant-Id": str(shop.tenant),
            "X-Principal-Type": kind,
            "X-Principal-Id": str(who),
        },
    )


def test_sales_per_day_and_currency_never_mixed(stack: Stack, client: TestClient) -> None:
    shop, admin = Shop(), uuid.uuid4()
    shop.zone()
    shop.bind(admin, "admin")
    huge = 2**62
    shop.order(total=huge)
    shop.order(total=huge)
    shop.order(total=huge)  # three of them pass the end of a 64-bit integer
    shop.order(total=300, currency="USD", refunded=100, discount=-20, quantity=4)
    shop.order("cancelled", total=9_999)
    stack.projector.apply(shop.records)
    caught_up(stack)
    body = get(client, shop, admin, "sales").json()
    assert body["rows"] == [
        {
            "day": "2026-12-10", "currency": "BDT", "orders": 3, "items": 3, "gross_minor": str(3 * huge),
            "discount_minor": "0", "refunded_minor": "0", "net_minor": str(3 * huge),
        },
        {
            "day": "2026-12-10", "currency": "USD", "orders": 1, "items": 4, "gross_minor": "300",
            "discount_minor": "-20", "refunded_minor": "100", "net_minor": "200",
        },
    ]  # fmt: skip
    assert (body["timezone"], body["lagging"], body["parked_records"]) == ("Asia/Dhaka", False, 0)
    assert body["source"] == "projection"

    export = get(client, shop, admin, "sales", format="csv")
    rows = list(csv.DictReader(io.StringIO(export.text, newline="")))
    assert [(r["currency"], r["gross_minor"], r["discount_minor"]) for r in rows] == [
        ("BDT", str(3 * huge), "0"),
        ("USD", "300", "-20"),
    ]
    assert {r["as_of"] for r in rows} == {export.headers["x-as-of"]}
    assert not any("customer" in column for column in rows[0])


def test_the_funnel_counts_sessions_in_order_and_within_the_window(stack: Stack, client: TestClient) -> None:
    shop, admin = Shop(), uuid.uuid4()
    shop.zone("UTC")
    shop.bind(admin, "admin")
    shop.checkout("started", "submitted", "placed")
    shop.checkout("started", "placed", gift_card=True)  # submitted and placed at the same instant
    shop.checkout("started", "submitted")
    shop.checkout("submitted")  # its start is not in the period: not a session of it
    slow = shop.checkout("started")
    shop.checkout("submitted", cart=slow, at=T0 + timedelta(hours=2))
    shop.checkout("started", cart=shop.checkout("started"), at=T0 + timedelta(minutes=5))  # tried twice, one session
    midnight = datetime(2027, 1, 1, tzinfo=UTC)
    shop.checkout("started", "submitted", "placed", at=midnight - timedelta(seconds=5))  # ends in the next period
    shop.checkout("started", "submitted", at=midnight + timedelta(seconds=5))  # belongs to the next period
    stack.projector.apply(shop.records + shop.records[:5])

    def steps(**params: str) -> list[int]:
        return [r["sessions"] for r in get(client, shop, admin, "funnel", **params).json()["rows"]]

    assert steps() == [6, 4, 3]
    assert "gift card" in get(client, shop, admin, "funnel").json()["not_included"]
    assert steps(window_seconds="10800") == [6, 5, 3]
    empty = Shop(tenant=shop.tenant)
    empty.zone()
    empty.bind(admin, "admin")
    stack.projector.apply(empty.records)
    assert [r["sessions"] for r in get(client, empty, admin, "funnel").json()["rows"]] == [0, 0, 0]


def test_support_medians_breaches_and_scores(stack: Stack, client: TestClient) -> None:
    shop, lead = Shop(), uuid.uuid4()
    shop.zone()
    shop.bind(lead, "support_lead", tenant_wide=True)
    for seconds, score in ((60, 5), (600, 4), (6_000, 1)):
        solved: dict[str, Any] = {"status": "solved", "responded_after": seconds, "solved_after": seconds * 2}
        t = shop.ticket()
        shop.ticket("ticket.solved", ticket=t, version=2, **solved)
        shop.ticket("csat.received", ticket=t, version=2, score=score, **solved)
    shop.ticket()  # two that nobody answered: they must not count as answered at once
    shop.ticket()
    chat = shop.ticket(channel="chat", priority="high")
    shop.ticket("sla.breached", ticket=chat, channel="chat", priority="high")
    shop.ticket("ticket.status_changed", ticket=chat, channel="chat", priority="high", version=2, status="merged")
    stack.projector.apply(shop.records)
    rows = get(client, shop, lead, "support").json()["rows"]
    keys = ("channel", "priority", "tickets", "merged", "solved", "first_response_median_seconds",
            "resolution_median_seconds", "sla_breached", "csat_responses", "csat_sum")  # fmt: skip
    assert [tuple(r[k] for k in keys) for r in rows] == [
        ("all", "all", 6, 1, 3, 600, 1200, 1, 3, 10),
        ("chat", "high", 1, 1, 0, None, None, 1, 0, 0),
        ("email", "normal", 5, 0, 3, 600, 1200, 0, 3, 10),
    ]


def test_reconciliation_names_its_runs(stack: Stack, client: TestClient) -> None:
    shop, viewer, scope = Shop(), uuid.uuid4(), uuid.uuid4()
    shop.zone()
    shop.bind(viewer, "viewer")
    first = shop.run(scope, matched=90, unmatched=10)
    second = shop.run(scope, matched=99, unmatched=1, at=T0 + timedelta(hours=1))
    shop.run(scope, matched=1, unmatched=1, live=False)
    shop.exception(amount=700)
    shop.exception("resolved", exception=shop.exception(amount=50), at=T0 + timedelta(hours=1))
    stack.projector.apply(shop.records)
    body = get(client, shop, viewer, "reconciliation").json()
    rows = body["rows"]
    assert [(r["run_id"], r["items"], r["matched"], r["unmatched"]) for r in rows] == [
        (str(second), 100, 99, 1),
        (str(first), 100, 90, 10),
    ]
    assert rows[1]["completed_at"] == "2026-12-10T09:00:00.000Z"
    rows = get(client, shop, viewer, "exceptions").json()["rows"]
    assert [(r["kind"], r["status"], r["exceptions"], r["amount_minor"]) for r in rows] == [
        ("unmatched_order", "open", 1, "700"),
        ("unmatched_order", "resolved", 1, "50"),
    ]


def test_payouts_fees_and_match_rates(stack: Stack, client: TestClient) -> None:
    shop, viewer, scope = Shop(), uuid.uuid4(), uuid.uuid4()
    shop.zone("Asia/Dhaka")
    shop.bind(viewer, "viewer")
    psp, unknown = shop.account("stripe"), uuid.uuid4()
    huge = 2**62
    late = datetime(2026, 12, 31, 19, tzinfo=UTC)  # already January in Dhaka
    shop.run(scope, facts=[verdict(psp, "1", "unmatched", amount=7), payout(psp, "po_1", {}, residual=7)])
    second = shop.run(
        scope,
        at=T0 + timedelta(hours=1),
        facts=[
            verdict(psp, "1", "matched_with_variance", amount=7, variance=-2),
            verdict(psp, "2", amount=huge),
            verdict(psp, "3", amount=huge),
            verdict(psp, "4", at=late),
            verdict(psp, "5", kind="bank_statement_line", booked=date(2026, 12, 31)),  # a date is never shifted
            payout(
                psp, "po_1", {"capture": huge, "fee": -30, "refund": -5, "refund_failure": 5, "tax": -1}, residual=3
            ),
            payout(psp, "po_2", {"capture": 100, "dispute": -40, "dispute_reversal": 15}, day=date(2026, 12, 31)),
            payout(psp, "po_3", {"capture": 1}, day=date(2027, 1, 1)),
            payout(unknown, "po_4", {"fee": -9}),
            payout(psp, "po_5", {}, residual=70) | {"status": "not_paid"},  # no money moved
        ],
    )
    stack.put(shop)
    stack.projector.apply(shop.records)

    body = get(client, shop, viewer, "matching").json()
    assert "missing" in body["not_included"]  # what older runs said, and never shown as zero
    assert [tuple(r.values()) for r in body["rows"]] == [
        (str(scope), "bank_statement_line", "BDT", "matched", 1, "1000", "0", str(second)),
        (str(scope), "order", "BDT", "matched", 2, str(2 * huge), "0", str(second)),
        (str(scope), "order", "BDT", "matched_with_variance", 1, "7", "-2", str(second)),
    ]
    rows = get(client, shop, viewer, "payouts").json()["rows"]
    assert {r["scope_id"] for r in rows} == {str(scope)}
    assert [tuple(r.values())[1:] for r in rows] == [
        ("2026-12-10", "stripe", "po_1", "BDT", "residual", str(huge - 28), str(huge), "0", "-30", "0", "-1", "3",
         str(second)),
        ("2026-12-10", "unknown", "po_4", "BDT", "balanced", "-9", "0", "0", "-9", "0", "0", "0", str(second)),
        ("2026-12-31", "stripe", "po_2", "BDT", "balanced", "75", "100", "0", "0", "-25", "0", "0", str(second)),
    ]  # fmt: skip
    rows = get(client, shop, viewer, "payout_components").json()["rows"]
    assert {(r["provider"], r["component"]): (r["payouts"], r["amount_minor"]) for r in rows} == {
        ("stripe", "capture"): (2, str(huge + 100)),
        ("stripe", "dispute"): (1, "-40"),
        ("stripe", "dispute_reversal"): (1, "15"),
        ("stripe", "fee"): (1, "-30"),
        ("stripe", "refund"): (1, "-5"),
        ("stripe", "refund_failure"): (1, "5"),
        ("stripe", "residual"): (1, "3"),
        ("stripe", "tax"): (1, "-1"),
        ("unknown", "fee"): (1, "-9"),
    }


def test_two_scopes_over_one_account_keep_their_own_verdicts(stack: Stack, client: TestClient) -> None:
    """A shop's scope and a bank's scope may both read the provider's account, by rules of their own."""
    shop, viewer = Shop(), uuid.uuid4()
    shop.zone()
    shop.bind(viewer, "viewer")
    psp = shop.account("stripe")
    orders, bank = sorted((uuid.uuid4(), uuid.uuid4()), key=str)
    waiting = payout(psp, "po_1", {"capture": 10}) | {"status": "awaiting_deposit"}
    shop.run(bank, facts=[verdict(psp, "1"), payout(psp, "po_1", {"capture": 10})])
    shop.run(
        orders,
        at=T0 + timedelta(hours=1),
        facts=[verdict(psp, "1", "matched_with_variance", variance=5), waiting],
    )
    stack.put(shop)
    stack.projector.apply(shop.records)
    rows = get(client, shop, viewer, "matching").json()["rows"]
    assert [(r["scope_id"], r["outcome"], r["variance_minor"]) for r in rows] == [
        (str(orders), "matched_with_variance", "5"),
        (str(bank), "matched", "0"),
    ]
    rows = get(client, shop, viewer, "payouts").json()["rows"]
    assert [(r["scope_id"], r["status"]) for r in rows] == [(str(orders), "awaiting_deposit"), (str(bank), "balanced")]
    rows = get(client, shop, viewer, "payout_components").json()["rows"]
    assert [(r["scope_id"], r["payouts"], r["amount_minor"]) for r in rows] == [
        (str(orders), 1, "10"),
        (str(bank), 1, "10"),
    ]


def test_every_report_answers_in_both_formats(stack: Stack, client: TestClient) -> None:
    shop, admin = Shop(), uuid.uuid4()
    shop.zone()
    shop.bind(admin, "admin")
    shop.moved(uuid.uuid4(), uuid.uuid4(), "receive", 5)
    stack.projector.apply(shop.records)
    for report in config.DEFAULT_REPORT_ROLES:
        assert get(client, shop, admin, report).status_code == 200, report
        assert get(client, shop, admin, report, format="csv").headers["content-type"].startswith("text/csv")
    assert [r["units"] for r in get(client, shop, admin, "stock").json()["rows"]] == [5]


def test_a_binding_opens_its_merchant_and_nothing_else(stack: Stack, client: TestClient) -> None:
    shop, sister, stranger = Shop(), Shop(), Shop()
    sister.tenant = shop.tenant
    manager, boss, key, gone = (uuid.uuid4() for _ in range(4))
    for s in (shop, sister, stranger):
        s.zone()
        s.order(total=100)
    shop.bind(manager, "order_manager")
    shop.bind(boss, "admin", tenant_wide=True)
    shop.bind(key, "order_manager", kind="api_key")
    shop.bind(gone, "order_manager", binding=shop.bind(gone, "order_manager"), revoked=True)
    stack.projector.apply([r for s in (shop, sister, stranger) for r in s.records])

    assert get(client, shop, manager, "sales").status_code == 200
    assert get(client, shop, manager, "support").status_code == 403
    assert get(client, sister, manager, "sales").status_code == 404
    assert get(client, sister, boss, "sales").status_code == 200
    assert get(client, shop, key, "sales", kind="api_key").status_code == 200
    assert get(client, shop, key, "sales").status_code == 404  # a user with the key's ID is somebody else
    assert get(client, shop, gone, "sales").status_code == 404
    assert get(client, stranger, boss, "sales").status_code == 404  # another tenant
    unknown = Shop(tenant=shop.tenant)
    assert get(client, unknown, boss, "sales").status_code == 404  # no such merchant, even tenant-wide
    # The right tenant with another tenant's merchant, and the other way round.
    assert get(client, Shop(shop.tenant, stranger.merchant), boss, "sales").status_code == 404
    assert get(client, Shop(stranger.tenant, shop.merchant), boss, "sales").status_code == 404


def test_the_row_policies_hold_without_the_apis_own_filter(stack: Stack) -> None:
    mine, theirs = Shop(), Shop()
    for s in (mine, theirs):
        s.zone()
        s.bind(uuid.uuid4(), "admin")
        s.order()
        s.order(currency="???")
        account = s.account("stripe")
        facts = [verdict(account, "1"), payout(account, "po_1", {"capture": 1})]
        s.run(uuid.uuid4(), matched=1, unmatched=0, facts=facts)
        stack.put(s)
        s.exception()
        s.ticket()
        s.checkout("started")
        s.moved(uuid.uuid4(), uuid.uuid4(), "receive", 1)
        stack.projector.apply(s.records)
    reading = connect(login("api"))
    tables = ("orders_state", "merchant_zones", "role_bindings", "recon_run_state", "projector_parked",
              "exceptions_state", "support_ticket_state", "funnel_events", "stock_movement_fact",
              "reconciliation_records", "payout_state", "provider_accounts")  # fmt: skip
    for table in tables:
        query = f"SELECT DISTINCT tenant_id FROM {table}"
        assert reading.query(query, settings={"SQL_tenant_id": str(mine.tenant)}).result_rows == [(mine.tenant,)], table
        with pytest.raises(ClickHouseError, match="SQL_tenant_id"):
            reading.query(query)
    tenant = {"SQL_tenant_id": str(mine.tenant)}
    for forbidden in (
        "SELECT value FROM projector_parked",
        "SELECT * FROM exception_events",
        "SELECT * FROM support_ticket_events",
        "INSERT INTO role_bindings (tenant_id) VALUES (generateUUIDv4())",
        "TRUNCATE TABLE orders_state",
    ):
        with pytest.raises(ClickHouseError, match=r"(?i)not enough privileges|ACCESS_DENIED"):
            reading.command(forbidden, settings=tenant)
    writing = connect(login("projector"))
    for forbidden in (
        "DROP TABLE orders_state",
        "ALTER TABLE orders_state DELETE WHERE 1",
        "SELECT * FROM sales_daily",
    ):
        with pytest.raises(ClickHouseError, match=r"(?i)not enough privileges|ACCESS_DENIED"):
            writing.command(forbidden)


def test_old_figures_say_so(stack: Stack, client: TestClient) -> None:
    shop, admin = Shop(), uuid.uuid4()
    shop.zone()
    shop.bind(admin, "admin")
    shop.order(currency="???")
    stack.projector.apply(shop.records)
    caught_up(stack)
    fresh = get(client, shop, admin, "sales").json()
    assert (fresh["lagging"], fresh["parked_records"]) == (False, 1)
    old = datetime.now(UTC) - timedelta(minutes=11)
    stack.store.report_progress([Progress("orders.v1", 1, 5, 9, old)])  # one slow partition is enough
    late = get(client, shop, admin, "sales").json()
    assert late["lagging"] is True
    assert datetime.fromisoformat(late["as_of"]) == old.replace(microsecond=old.microsecond // 1000 * 1000)
    assert get(client, shop, admin, "funnel").json()["lagging"] is False  # its topics are up to date
    stack.store.report_progress([Progress("orders.v1", 1, 9, 9, datetime.now(UTC))])


def test_operators_see_progress_and_parked_records_but_no_bytes(stack: Stack, client: TestClient) -> None:
    shop = Shop()
    shop.order(currency="???")
    stack.projector.apply(shop.records)
    caught_up(stack)
    headers = {"Authorization": f"Bearer {SERVICE}", "X-Tenant-Id": str(shop.tenant), "X-Caller-Service": "ops"}
    body = client.get("/internal/v1/projection", headers=headers).json()
    assert {p["topic"] for p in body["progress"]} == set(TOPICS)
    [parked] = [p for p in body["parked"] if p["attributed"]]
    assert (parked["reason"], parked["topic"]) == ("invalid_currency", "orders.v1")
    assert "value" not in parked
    assert client.get("/internal/v1/projection", headers=headers | {"Authorization": "Bearer x"}).status_code == 401
