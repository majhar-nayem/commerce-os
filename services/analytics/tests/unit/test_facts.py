"""The facts file of a run: what it becomes, and what is refused."""

from __future__ import annotations

import hashlib
import json
import os
import uuid
from collections.abc import Callable
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

import pytest
from synthetic import Shop, payout, verdict

from commerceos_analytics.decode import Facts, Poison, decode
from commerceos_analytics.facts import INVALID, UNAVAILABLE, FactsError, FactsStore

GOLDEN = Path(__file__).parents[4] / "contracts/recon/facts.golden.ndjson"
ACCOUNT = uuid.uuid4()


def stored(root: Path, content: bytes) -> Facts:
    f = Facts(uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), 7, hashlib.sha256(content).hexdigest())
    folder = root / "recon" / str(f.tenant) / "facts"
    folder.mkdir(parents=True)
    (folder / f.sha256).write_bytes(content)
    return f


def test_the_file_recon_writes_is_read_whole(tmp_path: Path) -> None:
    """The producer's own test writes this file (libs/go/recon, TestFacts)."""
    content = GOLDEN.read_bytes()
    f = stored(tmp_path, content)
    rows = list(FactsStore(tmp_path).rows(f))
    assert len(rows) == len(content.splitlines())
    records = [r.values for r in rows if r.table == "reconciliation_records"]
    assert all((r["tenant_id"], r["merchant_id"], r["run_id"]) == (f.tenant, f.merchant, f.run) for r in records)
    assert sum(r["variance_minor"] for r in records) == 50
    assert [r["booked_on"] for r in records if r["kind"] == "bank_statement_line"] == [date(2026, 12, 5)]
    assert {r["occurred_at"] for r in records if r["kind"] == "payout"} == {
        datetime(2026, 12, 3, 20, 30, 0, 123_000, tzinfo=UTC),
        datetime(2026, 12, 4, 20, 30, 0, 123_000, tzinfo=UTC),  # two of them
    }
    first, second, failed = (r.values for r in rows if r.table == "payout_state")
    assert (failed["payout_id"], failed["status"]) == ("po_3", "not_paid")
    assert (first["payout_id"], first["amount_minor"], first["residual_minor"]) == ("po_1", 145_050, 0)
    assert first["components"] == [("capture", 150_050, 2), ("fee", -5_000, 0)]
    assert (second["amount_minor"], second["components"], second["residual_minor"]) == (900, [], 900)


def _with(fact: dict[str, Any], **change: Any) -> bytes:
    return json.dumps(fact | change).encode() + b"\n"


@pytest.mark.parametrize(
    "line",
    [
        b"not json\n",
        b"[]\n",
        b'"record"\n',
        b"\n",
        _with(verdict(ACCOUNT, "1"), type="something_new"),
        _with(verdict(ACCOUNT, "1"), amount_minor=1.5),
        _with(verdict(ACCOUNT, "1"), amount_minor=True),
        _with(verdict(ACCOUNT, "1"), amount_minor=2**63),
        _with(verdict(ACCOUNT, "1"), currency="bdt"),
        _with(verdict(ACCOUNT, "1"), booked_on="2026-12-01"),
        _with(verdict(ACCOUNT, "1"), occurred_at="2026-12-01T10:00:00"),  # no zone: it is no instant
        _with(verdict(ACCOUNT, "1"), record_key="1"),
        _with(verdict(ACCOUNT, "1"), account_id=5),
        _with(payout(ACCOUNT, "po_1", {"capture": 10}), account_id=["x"]),
        _with(payout(ACCOUNT, "po_1", {"capture": 10}), components=5),
        _with(payout(ACCOUNT, "po_1", {"capture": 10}), components=["x"]),
        _with(verdict(ACCOUNT, "1"), occurred_at=5),
        _with(payout(ACCOUNT, "po_1", {"capture": 10}), residual_minor=1),  # the parts are not the payout
        _with(payout(ACCOUNT, "po_1", {"capture": 10}), payout_id=""),
        _with(payout(ACCOUNT, "po_1", {"capture": 10}), payout_id="\ud800"),
    ],
)
def test_one_line_that_makes_no_sense_refuses_the_whole_file(tmp_path: Path, line: bytes) -> None:
    rows = FactsStore(tmp_path).rows(stored(tmp_path, _with(verdict(ACCOUNT, "0")) + line))
    with pytest.raises(FactsError) as e:
        next(rows)  # not one row came out before
    assert e.value.reason == INVALID


def _swap(path: Path) -> None:
    path.write_bytes(_with(verdict(ACCOUNT, "0"), amount_minor=1))


def _link(path: Path) -> None:
    path.rename(path.with_suffix(".real"))
    path.symlink_to(path.with_suffix(".real"))


def _pipe(path: Path) -> None:
    path.unlink()
    os.mkfifo(path)


def _folder(path: Path) -> None:
    path.unlink()
    path.mkdir()


@pytest.mark.parametrize("damage", [Path.unlink, _swap, _link, _pipe, _folder])
def test_a_file_that_is_not_the_one_announced_is_not_there_yet(tmp_path: Path, damage: Callable[[Path], None]) -> None:
    f = stored(tmp_path, _with(verdict(ACCOUNT, "0")))
    damage(tmp_path / "recon" / str(f.tenant) / "facts" / f.sha256)
    with pytest.raises(FactsError) as e:
        next(FactsStore(tmp_path).rows(f))
    assert e.value.reason == UNAVAILABLE


def test_an_absurd_date_does_not_cost_the_run_its_facts(tmp_path: Path) -> None:
    content = _with(verdict(ACCOUNT, "1"), occurred_at="9999-12-31T23:59:59Z") + _with(
        verdict(ACCOUNT, "2", booked=date(9999, 12, 31))
    )
    late, booked = (r.values for r in FactsStore(tmp_path).rows(stored(tmp_path, content)))
    assert late["occurred_at"] == datetime(2299, 12, 31, tzinfo=UTC)
    assert booked["booked_on"] == date(2299, 12, 31)


def test_an_event_names_its_own_tenants_file_or_none() -> None:
    shop, other = Shop(), Shop()
    shop.run(uuid.uuid4())
    shop.run(uuid.uuid4(), facts=[])
    before, with_facts = (decode(r.topic, r.value) for r in shop.records)
    assert before.facts is None  # from before recon wrote facts
    assert with_facts.facts is not None
    assert (with_facts.facts.tenant, with_facts.facts.sha256) == (shop.tenant, hashlib.sha256(b"").hexdigest())
    assert with_facts.rows  # the counts, whatever becomes of the file

    other.run(uuid.uuid4(), facts=[])
    stolen = other.records[0].value.replace(str(other.tenant).encode(), str(shop.tenant).encode(), 1)
    with pytest.raises(Poison, match="foreign_facts"):
        decode(other.records[0].topic, stolen)
