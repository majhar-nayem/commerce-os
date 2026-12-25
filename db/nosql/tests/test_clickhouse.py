"""ClickHouse analytics (Part 08 §8.20 and the commerce projections)."""

from __future__ import annotations

import os
import random
import uuid
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from pathlib import Path
from urllib.parse import urlparse

import pytest

from conftest import race

pytestmark = pytest.mark.skipif(not os.environ.get("CLICKHOUSE_URL"), reason="ClickHouse is not running")

DDL = Path(__file__).resolve().parent.parent / "clickhouse"
T0 = datetime(2026, 12, 10, 9, 0, tzinfo=timezone.utc)
ORDER_COLS = ["tenant_id", "merchant_id", "order_id", "placed_at", "merchant_tz", "placed_date", "customer_id", "channel", "currency", "items",
              "subtotal_minor", "discount_minor", "shipping_minor", "tax_minor", "total_minor", "refunded_minor",
              "status", "version"]


def _client(**kw):
    import clickhouse_connect

    u = urlparse(os.environ["CLICKHOUSE_URL"])
    return clickhouse_connect.get_client(host=u.hostname, port=u.port, username=kw.pop("username", u.username),
                                         password=kw.pop("password", u.password), **kw)


@pytest.fixture(scope="session")
def ch():
    c = _client()
    for path in sorted(DDL.glob("*.sql")):
        for stmt in path.read_text().split(";\n"):
            if stmt.strip() and not all(l.strip().startswith("--") or not l.strip() for l in stmt.splitlines()):
                c.command(stmt)
    return c


def refresh(ch, view):
    ch.command(f"SYSTEM REFRESH VIEW {view}")
    ch.command(f"SYSTEM WAIT VIEW {view}")


def order(tenant, merchant, oid, *, total, refunded=0, status="placed", version=1, currency="BDT",
          discount=0, placed_at=T0, tz="Asia/Dhaka"):
    # The projector stamps the business date in the merchant's IANA time zone (M7.2, M7.3).
    local = placed_at.astimezone(ZoneInfo(tz)).date()
    return [uuid.UUID(tenant), merchant, oid, placed_at, tz, local, None, "web", currency, 1, total + discount, discount, 0, 0,
            total, refunded, status, version]


def test_every_table_and_view_is_created(ch):
    names = {r[0] for r in ch.query("SELECT name FROM system.tables WHERE database = currentDatabase()").result_rows}
    assert {"record_reconciliation_state", "payout_components_fact", "payout_components_monthly",
            "payout_components_monthly_refresh", "exceptions_state", "run_stats", "orders_state", "funnel_events",
            "support_ticket_state", "stock_movement_fact", "sales_daily", "sales_daily_refresh", "exception_events",
            "support_ticket_events", "recon_run_state", "merchant_zones", "role_bindings", "projector_parked",
            "projector_progress"} <= names


def test_an_order_settles_on_its_latest_version_whatever_the_delivery_order(ch, tenant):
    m, o = uuid.uuid4(), uuid.uuid4()
    rows = [order(tenant, m, o, total=10000, refunded=2000, status="partially_refunded", version=2),
            order(tenant, m, o, total=10000, version=1),
            order(tenant, m, o, total=10000, version=1)]                 # redelivered, and out of order
    for r in rows:                                                       # separate inserts, as the projector does
        ch.insert("orders_state", [r], column_names=ORDER_COLS)
    got = ch.query("SELECT count(), any(refunded_minor), any(status) FROM orders_state FINAL WHERE tenant_id = {t:UUID}",
                   parameters={"t": tenant}).result_rows[0]
    assert got == (1, 2000, "partially_refunded")


def _sales(ch, tenant):
    return ch.query("SELECT currency, orders, gross_minor, refunded_minor, net_minor FROM sales_daily "
                    "WHERE tenant_id = {t:UUID} ORDER BY currency", parameters={"t": tenant}).result_rows


def _load_sales_events(ch, tenant, m):
    a, b, c, d = (uuid.uuid4() for _ in range(4))
    events = [order(tenant, m, a, total=10000), order(tenant, m, a, total=10000),           # redelivered
              order(tenant, m, a, total=10000, refunded=2000, status="partially_refunded", version=2),
              order(tenant, m, b, total=5000),
              order(tenant, m, c, total=300, currency="USD"),
              order(tenant, m, d, total=7000), order(tenant, m, d, total=7000, status="cancelled", version=2)]
    for e in events:
        ch.insert("orders_state", [e], column_names=ORDER_COLS)
    return events


def test_daily_sales_count_each_order_once_per_currency(ch, tenant):
    _load_sales_events(ch, tenant, uuid.uuid4())
    refresh(ch, "sales_daily_refresh")
    assert _sales(ch, tenant) == [("BDT", 2, 15000, 2000, 13000), ("USD", 1, 300, 0, 300)]


def test_sales_days_are_the_merchants_local_days(ch, tenant):
    """M7.3: a day is the merchant's day, not UTC's, on both sides of a daylight-saving change."""
    dhaka, ny = uuid.uuid4(), uuid.uuid4()
    utc = timezone.utc
    rows = [order(tenant, dhaka, uuid.uuid4(), total=100, placed_at=datetime(2026, 12, 10, 20, 30, tzinfo=utc)),
            order(tenant, ny, uuid.uuid4(), total=200, tz="America/New_York",
                  placed_at=datetime(2026, 11, 1, 3, 30, tzinfo=utc)),     # 23:30 EDT on 31 Oct
            order(tenant, ny, uuid.uuid4(), total=400, tz="America/New_York",
                  placed_at=datetime(2026, 11, 1, 4, 30, tzinfo=utc)),     # 00:30 EDT on 1 Nov
            order(tenant, ny, uuid.uuid4(), total=800, tz="America/New_York",
                  placed_at=datetime(2026, 11, 2, 4, 30, tzinfo=utc))]     # 23:30 EST on 1 Nov
    for r in rows:
        ch.insert("orders_state", [r], column_names=ORDER_COLS)
    refresh(ch, "sales_daily_refresh")
    got = ch.query("SELECT merchant_id = {d:UUID}, day, gross_minor FROM sales_daily WHERE tenant_id = {t:UUID} "
                   "ORDER BY day", parameters={"t": tenant, "d": dhaka}).result_rows
    assert got == [(False, date(2026, 10, 31), 200), (False, date(2026, 11, 1), 1200), (True, date(2026, 12, 11), 100)]


def test_a_business_date_far_from_the_placing_instant_is_refused(ch, tenant):
    bad = order(tenant, uuid.uuid4(), uuid.uuid4(), total=100)
    bad[ORDER_COLS.index("placed_date")] = date(2026, 12, 20)          # T0 is 10 December
    with pytest.raises(Exception, match="placed_date_near_placed_at"):
        ch.insert("orders_state", [bad], column_names=ORDER_COLS)


def test_negative_control_an_insert_time_rollup_double_counts(ch, tenant):
    """Why roll-ups are refreshable views: an insert-time view sees every redelivered and superseded row."""
    ch.command("CREATE TABLE IF NOT EXISTS naive_sales (tenant_id UUID, currency LowCardinality(String), "
               "orders UInt64, gross_minor Int64) ENGINE = SummingMergeTree ORDER BY (tenant_id, currency)")
    ch.command("CREATE MATERIALIZED VIEW IF NOT EXISTS naive_sales_mv TO naive_sales AS SELECT tenant_id, currency, "
               "count() AS orders, sum(total_minor) AS gross_minor FROM orders_state "
               "WHERE status != 'cancelled' GROUP BY tenant_id, currency")
    try:
        _load_sales_events(ch, tenant, uuid.uuid4())
        naive = ch.query("SELECT currency, sum(orders), sum(gross_minor) FROM naive_sales WHERE tenant_id = {t:UUID} "
                         "GROUP BY currency ORDER BY currency", parameters={"t": tenant}).result_rows
        assert naive[0] == ("BDT", 5, 42000)          # 2 real orders, 15,000 real gross
    finally:
        ch.command("DROP VIEW IF EXISTS naive_sales_mv")
        ch.command("DROP TABLE IF EXISTS naive_sales")


def test_the_checkout_funnel_ignores_redelivered_steps(ch, tenant):
    m = uuid.uuid4()
    steps = {"s1": ["cart", "checkout_started", "payment_submitted", "order_placed"],
             "s2": ["cart", "checkout_started"], "s3": ["cart"]}
    rows = []
    for s, path in steps.items():
        for i, step in enumerate(path):
            row = [uuid.UUID(tenant), m, s, step, T0 + timedelta(minutes=i), uuid.uuid4()]
            rows += [row, row] if s == "s1" else [row]                   # s1's events are all delivered twice
    for r in rows:
        ch.insert("funnel_events", [r], column_names=["tenant_id", "merchant_id", "session_id", "step", "occurred_at",
                                                      "event_id"])
    levels = ch.query("""
        SELECT level, count() FROM (
          SELECT session_id, windowFunnel(3600)(toDateTime(occurred_at), step = 'cart', step = 'checkout_started',
                                                step = 'payment_submitted', step = 'order_placed') AS level
          FROM funnel_events FINAL WHERE tenant_id = {t:UUID} GROUP BY session_id)
        GROUP BY level ORDER BY level""", parameters={"t": tenant}).result_rows
    assert levels == [(1, 1), (2, 1), (4, 1)]
    assert ch.query("SELECT count() FROM funnel_events FINAL WHERE tenant_id = {t:UUID}",
                    parameters={"t": tenant}).result_rows[0][0] == 7


def test_support_metrics_use_each_tickets_latest_state(ch, tenant):
    m = uuid.uuid4()
    cols = ["tenant_id", "merchant_id", "ticket_id", "created_at", "channel", "priority", "status",
            "first_response_seconds", "resolution_seconds", "sla_breached", "csat", "version"]
    t1, t2, t3 = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    rows = [[uuid.UUID(tenant), m, t1, T0, "email", "normal", "open", None, None, 0, None, 1],
            [uuid.UUID(tenant), m, t1, T0, "email", "normal", "solved", 600, 7200, 0, 5, 3],
            [uuid.UUID(tenant), m, t2, T0, "chat", "high", "solved", 60, 900, 0, 3, 2],
            [uuid.UUID(tenant), m, t3, T0, "email", "urgent", "open", 4000, None, 1, None, 2]]
    for r in rows:
        ch.insert("support_ticket_state", [r], column_names=cols)
    got = ch.query("SELECT count(), quantileExact(0.5)(first_response_seconds), avg(csat), sum(sla_breached) "
                   "FROM support_ticket_state FINAL WHERE tenant_id = {t:UUID}", parameters={"t": tenant}).result_rows[0]
    assert got == (3, 600, 4.0, 1)


def test_stock_movements_are_counted_once(ch, tenant):
    m, v, loc = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    cols = ["tenant_id", "merchant_id", "variant_id", "location_id", "occurred_at", "movement_id", "kind", "quantity"]
    moves = [("receive", 100), ("ship", -3), ("ship", -2), ("adjust", -1)]
    rows = [[uuid.UUID(tenant), m, v, loc, T0 + timedelta(hours=i), uuid.uuid4(), k, q] for i, (k, q) in enumerate(moves)]
    for r in rows + rows[1:2]:                                            # one shipment redelivered
        ch.insert("stock_movement_fact", [r], column_names=cols)
    got = ch.query("SELECT sum(quantity), -sumIf(quantity, kind = 'ship') FROM stock_movement_fact FINAL "
                   "WHERE tenant_id = {t:UUID}", parameters={"t": tenant}).result_rows[0]
    assert got == (94, 5)


def test_payout_components_roll_up_once_per_payout(ch, tenant):
    m = uuid.uuid4()
    cols = ["tenant_id", "merchant_id", "payout_date", "provider", "payout_id", "component", "amount_minor",
            "currency", "event_id"]
    rows = [[uuid.UUID(tenant), m, date(2026, 12, 3), "stripe", "po_1", "capture", 100000, "BDT", uuid.uuid4()],
            [uuid.UUID(tenant), m, date(2026, 12, 3), "stripe", "po_1", "fee", -2900, "BDT", uuid.uuid4()],
            [uuid.UUID(tenant), m, date(2026, 12, 17), "stripe", "po_2", "capture", 50000, "BDT", uuid.uuid4()],
            [uuid.UUID(tenant), m, date(2026, 12, 17), "stripe", "po_2", "fee", -1450, "BDT", uuid.uuid4()]]
    for r in rows + rows:                                                 # the whole feed replayed
        ch.insert("payout_components_fact", [r], column_names=cols)
    refresh(ch, "payout_components_monthly_refresh")
    got = ch.query("SELECT component, amount_minor, payouts FROM payout_components_monthly WHERE tenant_id = {t:UUID} "
                   "ORDER BY component", parameters={"t": tenant}).result_rows
    assert got == [("capture", 150000, 2), ("fee", -4350, 2)]


def test_a_later_run_replaces_a_records_verdict(ch, tenant):
    s = uuid.uuid4()
    cols = ["tenant_id", "scope_id", "record_id", "business_date", "run_seq", "verdict", "amount_minor", "currency",
            "age_days"]
    for seq, verdict in [(2, "matched"), (1, "unmatched")]:              # the later run arrives first
        ch.insert("record_reconciliation_state", [[uuid.UUID(tenant), s, "txn_1", date(2026, 12, 1), seq, verdict,
                                                   5000, "BDT", 0]], column_names=cols)
    assert ch.query("SELECT verdict FROM record_reconciliation_state FINAL WHERE tenant_id = {t:UUID}",
                    parameters={"t": tenant}).result_rows == [("matched",)]


def test_the_analytics_role_reads_one_tenant_and_fails_closed(ch, tenant):
    other = str(uuid.uuid4())
    m = uuid.uuid4()
    for t in (tenant, other):
        ch.insert("orders_state", [order(t, m, uuid.uuid4(), total=1000)], column_names=ORDER_COLS)
    user = f"api_{uuid.uuid4().hex[:8]}"
    ch.command(f"CREATE USER {user} IDENTIFIED BY 'validate-only' DEFAULT ROLE analytics_api")
    ch.command(f"GRANT analytics_api TO {user}")
    try:
        api = _client(username=user, password="validate-only")
        q = "SELECT DISTINCT tenant_id FROM orders_state"
        assert [str(r[0]) for r in api.query(q, settings={"SQL_tenant_id": tenant}).result_rows] == [tenant]
        assert [str(r[0]) for r in api.query(q, settings={"SQL_tenant_id": other}).result_rows] == [other]
        with pytest.raises(Exception, match="SQL_tenant_id"):
            api.query(q)
        with pytest.raises(Exception, match="(?i)not enough privileges|ACCESS_DENIED"):
            api.command("INSERT INTO orders_state (tenant_id) VALUES (generateUUIDv4())")
    finally:
        ch.command(f"DROP USER IF EXISTS {user}")


def test_a_rebuild_from_replay_gives_the_same_answers(ch, tenant):
    m = uuid.uuid4()
    events = _load_sales_events(ch, tenant, m)
    refresh(ch, "sales_daily_refresh")
    before = _sales(ch, tenant)
    ch.command("DELETE FROM orders_state WHERE tenant_id = {t:UUID}", parameters={"t": tenant})   # as if dropped
    refresh(ch, "sales_daily_refresh")
    assert _sales(ch, tenant) == []
    shuffled = events[:]
    random.Random(3).shuffle(shuffled)                                    # replay order is not guaranteed
    for e in shuffled:
        ch.insert("orders_state", [e], column_names=ORDER_COLS)
    refresh(ch, "sales_daily_refresh")
    assert _sales(ch, tenant) == before


@pytest.mark.race
def test_race_concurrent_versions_of_one_order_settle_on_the_highest(ch, tenant):
    m, o = uuid.uuid4(), uuid.uuid4()

    def put(i):
        c = _client()                                                     # one connection per writer
        c.insert("orders_state", [order(tenant, m, o, total=1000 + i, version=i + 1)], column_names=ORDER_COLS)

    out = race(put)
    assert not [e for e in out if isinstance(e, Exception)], out
    got = ch.query("SELECT count(), any(version), any(total_minor) FROM orders_state FINAL WHERE tenant_id = {t:UUID}",
                   parameters={"t": tenant}).result_rows[0]
    assert got == (1, len(out), 1000 + len(out) - 1)
