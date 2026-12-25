"""Configuration, the HTTP edge and the CSV export, without ClickHouse."""

from __future__ import annotations

import csv
import io
import uuid
from collections.abc import Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient

from commerceos_analytics import api, config
from commerceos_analytics.decode import TENANCY
from commerceos_analytics.reports import MAX_ROWS, Period, Reader, to_csv, wire

GATEWAY, SERVICE = "g" * 32, "s" * 32
ENV = {
    "ANALYTICS_CLICKHOUSE_URL": "http://api:p%40ss@clickhouse:8123/analytics",
    "ANALYTICS_PROJECTOR_CLICKHOUSE_URL": "https://projector:secret@clickhouse",
    "ANALYTICS_KAFKA_BROKERS": "kafka:9092",
    "ANALYTICS_GATEWAY_TOKEN": GATEWAY,
    "ANALYTICS_SERVICE_TOKEN": SERVICE,
    "ANALYTICS_OBJECT_DIR": "/objects",
}


def test_a_complete_environment_loads() -> None:
    cfg = config.load(ENV)
    assert cfg.clickhouse is not None
    assert (cfg.clickhouse.password, cfg.clickhouse.port, cfg.clickhouse.database) == ("p@ss", 8123, "analytics")
    assert cfg.projector_clickhouse is not None
    assert (cfg.projector_clickhouse.secure, cfg.projector_clickhouse.port) == (True, 8443)
    assert "p@ss" not in repr(cfg)
    assert GATEWAY not in repr(cfg)


@pytest.mark.parametrize(
    ("change", "names"),
    [
        ({"ANALYTICS_GATEWAY_TOKEN": ""}, "ANALYTICS_GATEWAY_TOKEN"),
        ({"ANALYTICS_GATEWAY_TOKEN": "short"}, "ANALYTICS_GATEWAY_TOKEN"),
        ({"ANALYTICS_SERVICE_TOKEN": GATEWAY}, "must differ"),
        ({"ANALYTICS_INSECURE_NO_GATEWAY_TOKEN": "true"}, "ANALYTICS_ENV"),
        ({"ANALYTICS_MODE": "both"}, "ANALYTICS_MODE"),
        ({"ANALYTICS_CLICKHOUSE_URL": "clickhouse:8123"}, "ANALYTICS_CLICKHOUSE_URL"),
        ({"ANALYTICS_CLICKHOUSE_URL": "http://a:hunter2@h:port/"}, "ANALYTICS_CLICKHOUSE_URL"),
        ({"ANALYTICS_KAFKA_BROKERS": ""}, "ANALYTICS_KAFKA_BROKERS"),
        ({"ANALYTICS_OBJECT_DIR": ""}, "ANALYTICS_OBJECT_DIR"),
        ({"ANALYTICS_LAG_WARNING": "1s"}, "ANALYTICS_LAG_WARNING"),
        ({"ANALYTICS_BATCH_SIZE": "0"}, "ANALYTICS_BATCH_SIZE"),
        ({"ANALYTICS_ROLES_MAX_AGE": "1m"}, "ANALYTICS_ROLES_MAX_AGE"),
        ({"ANALYTICS_PROJECTOR_CLICKHOUSE_URL": "http://api:x@other"}, "different logins"),
        ({"ANALYTICS_ROLES_SALES": "admin,everyone"}, "ANALYTICS_ROLES_SALES"),
    ],
)
def test_a_bad_value_is_named_and_never_echoed(change: dict[str, str], names: str) -> None:
    with pytest.raises(config.ConfigError, match=names) as err:
        config.load(ENV | change)
    assert "hunter2" not in str(err.value)


def test_who_reads_a_report_is_set_in_one_place() -> None:
    cfg = config.load(ENV | {"ANALYTICS_ROLES_SALES": "viewer, admin"})
    assert cfg.report_roles["sales"] == {"viewer", "admin"}
    assert cfg.report_roles["funnel"] == config.DEFAULT_REPORT_ROLES["funnel"]


def test_a_period_starts_and_ends_at_the_merchants_midnight() -> None:
    p = Period(date(2026, 11, 1), date(2026, 11, 1), "America/New_York")  # 25 hours long
    assert (p.start, p.end) == (datetime(2026, 11, 1, 4, tzinfo=UTC), datetime(2026, 11, 2, 5, tzinfo=UTC))


def test_a_cell_that_would_run_as_a_formula_is_defused() -> None:
    evil = ["=1+1", "+1", "-1+cmd|' /C calc'!A0", "@SUM(A1)", "\t=1", "\r=1", "  =1", 'plain, "quoted"']
    row = {"day": "2026-12-10", "orders": 1, "items": 1, "gross_minor": 2**63, "discount_minor": -500}
    rows = [row | {"currency": e, "refunded_minor": 0, "net_minor": -1} for e in evil]
    text = to_csv("sales", {"merchant_id": "=HYPERLINK(1)", "as_of": None}, rows)
    parsed = list(csv.DictReader(io.StringIO(text, newline="")))
    assert [p["currency"] for p in parsed] == [f"'{e}" for e in evil[:-1]] + [evil[-1]]
    assert {p["merchant_id"] for p in parsed} == {"'=HYPERLINK(1)"}
    assert {(p["gross_minor"], p["discount_minor"], p["as_of"]) for p in parsed} == {(str(2**63), "-500", "")}


def test_amounts_travel_as_strings() -> None:
    assert wire("sales", [{"orders": 1, "gross_minor": 2**60}]) == [{"orders": 1, "gross_minor": str(2**60)}]


class FakeReader(Reader):
    """Answers like Reader for one merchant, whose reader may be anyone with a role in `held`."""

    def __init__(self, held: set[str]) -> None:
        self.held = held
        self.merchant = uuid.uuid4()
        self.answer: list[Sequence[Any]] = []
        self.as_of: dict[str, datetime] = {TENANCY: datetime.now(UTC)}
        self._lag = timedelta(minutes=10)
        self._now = lambda: datetime.now(UTC)

    def query(self, tenant: uuid.UUID, sql: str, parameters: Mapping[str, Any]) -> Sequence[Sequence[Any]]:
        if "FROM role_bindings" in sql:
            return [[r] for r in self.held] if parameters["merchant"] == str(self.merchant) else []
        if "FROM merchant_zones" in sql:
            return [["Asia/Dhaka"]]
        if "FROM projector_progress" in sql:
            return [[t, at] for t, at in self.as_of.items() if t in parameters["topics"]]
        if "FROM projector_parked" in sql:
            return [[0]]
        return self.answer


def _client(reader: Reader) -> TestClient:
    return TestClient(api.build(config.load(ENV), reader, lambda: None), raise_server_exceptions=False)


def _headers(**change: str) -> dict[str, str]:
    base = {
        "X-Gateway-Token": GATEWAY,
        "X-Tenant-Id": str(uuid.uuid4()),
        "X-Principal-Type": "user",
        "X-Principal-Id": str(uuid.uuid4()),
    }
    return base | {k.replace("_", "-"): v for k, v in change.items()}


PERIOD = {"from": "2026-12-01", "to": "2026-12-31"}


@pytest.mark.parametrize(
    "headers",
    [
        {},
        _headers(X_Gateway_Token="wrong"),
        _headers(X_Gateway_Token=SERVICE),
        _headers(X_Tenant_Id="x"),
        _headers(X_Principal_Type="service"),
        _headers(X_Principal_Id=""),
    ],
)
def test_nobody_reads_without_the_gateway_and_an_identity(headers: dict[str, str]) -> None:
    client = _client(FakeReader({"admin"}))
    for path in (f"/v1/merchants/{uuid.uuid4()}/reports/sales", "/nowhere", "/internal/v1/projection", "/docs"):
        res = client.get(path, headers=headers)
        assert (res.status_code, res.headers["content-type"]) == (401, "application/problem+json")


def test_access_is_404_without_a_role_and_403_with_another_one() -> None:
    reader = FakeReader({"support_lead"})
    client = _client(reader)

    def get(merchant: object, report: str) -> tuple[int, str]:
        res = client.get(f"/v1/merchants/{merchant}/reports/{report}", headers=_headers(), params=PERIOD)
        return res.status_code, res.json().get("code", "")

    assert get(reader.merchant, "support") == (200, "")
    assert get(reader.merchant, "sales") == (403, "forbidden")
    assert get(uuid.uuid4(), "support") == (404, "not_found")
    assert get("not-an-id", "support") == (404, "not_found")
    assert get(reader.merchant, "everything") == (404, "not_found")
    reader.held = set()
    assert get(reader.merchant, "support") == (404, "not_found")


@pytest.mark.parametrize(
    "params",
    [
        {"from": "2026-12-01"},
        {"from": "yesterday", "to": "2026-12-01"},
        {"from": "2026-12-02", "to": "2026-12-01"},
        {"from": "2025-12-01", "to": "2026-12-02"},
        {"from": "1999-12-01", "to": "1999-12-02"},
        PERIOD | {"window_seconds": "1"},
        PERIOD | {"format": "xlsx"},
    ],
)
def test_bad_parameters_are_a_problem_document(params: dict[str, str]) -> None:
    reader = FakeReader({"admin"})
    res = _client(reader).get(f"/v1/merchants/{reader.merchant}/reports/funnel", headers=_headers(), params=params)
    assert (res.status_code, res.json()["code"]) == (400, "invalid_request")


def test_a_projector_that_never_ran_is_a_lag_warning_not_an_empty_success() -> None:
    reader = FakeReader({"admin"})
    client = _client(reader)
    path = f"/v1/merchants/{reader.merchant}/reports/sales"
    body = client.get(path, headers=_headers(), params=PERIOD).json()
    assert (body["as_of"], body["lagging"], body["rows"]) == (None, True, [])
    export = client.get(path, headers=_headers(), params=PERIOD | {"format": "csv"})
    assert (export.headers["x-as-of"], export.headers["x-lagging"]) == ("never", "true")
    assert export.headers["content-disposition"] == 'attachment; filename="sales_2026-12-01_2026-12-31.csv"'


def test_nobody_is_let_in_on_old_or_unknown_role_bindings() -> None:
    reader = FakeReader({"admin"})
    client = _client(reader)
    path = f"/v1/merchants/{reader.merchant}/reports/sales"
    for as_of in ({}, {TENANCY: datetime.now(UTC) - timedelta(hours=25)}, {TENANCY: datetime(1970, 1, 1, tzinfo=UTC)}):
        reader.as_of = as_of
        res = client.get(path, headers=_headers(), params=PERIOD)
        assert (res.status_code, res.headers["retry-after"]) == (503, "1")
    reader.as_of = {TENANCY: datetime.now(UTC) - timedelta(hours=23)}
    assert client.get(path, headers=_headers(), params=PERIOD).json()["lagging"] is True


def test_an_identity_header_sent_twice_is_refused() -> None:
    reader = FakeReader({"admin"})
    client = _client(reader)
    path = f"/v1/merchants/{reader.merchant}/reports/sales"
    twice = [*_headers().items(), ("X-Tenant-Id", str(uuid.uuid4()))]
    assert client.get(path, headers=twice, params=PERIOD).status_code == 401


def test_an_answer_that_is_too_large_is_refused_not_cut() -> None:
    reader = FakeReader({"admin"})
    reader.answer = [["started", 1]] * (MAX_ROWS + 1)
    res = _client(reader).get(f"/v1/merchants/{reader.merchant}/reports/funnel", headers=_headers(), params=PERIOD)
    assert (res.status_code, res.json()["code"]) == (422, "report_too_large")


def test_health_is_public_and_a_broken_query_says_nothing_about_itself(caplog: pytest.LogCaptureFixture) -> None:
    reader = FakeReader({"admin"})
    client = _client(reader)
    assert client.get("/healthz").status_code == 200
    assert client.get("/readyz").status_code == 200
    reader.answer = [["a row of the wrong shape, with a secret"]]
    res = client.get(f"/v1/merchants/{reader.merchant}/reports/funnel", headers=_headers(), params=PERIOD)
    assert (res.status_code, res.json()["code"]) == (500, "internal")
    assert "secret" not in res.text + caplog.text
