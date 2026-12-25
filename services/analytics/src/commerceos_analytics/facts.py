"""The facts file of a reconciliation run: the verdict on every record and the breakdown of every payout.

The event carries a claim check, a key and a hash. The file is read twice, line by line, so its size does not
decide how much memory it takes: once to check the hash and every line, and only then to store the rows."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, BinaryIO

from .decode import Facts, Row

MAX_BYTES = 1 << 30
_MAX_LINE = 1 << 20
_CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")
_CURRENCY = re.compile(r"[A-Z]{3}")
# What the tables can hold. Ingestion accepts years up to 9999, and one such record must not cost a run all its
# facts: it is kept at the edge, outside any period somebody reports on.
_FIRST, _LAST = date(1900, 1, 1), date(2299, 12, 31)
_KEY = re.compile(r"[0-9a-f]{64}")


class FactsError(Exception):
    """The file cannot be used now. `reason` is a code; it never quotes the file."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


UNAVAILABLE = "facts_unavailable"  # missing, unreadable or not what the hash says: it may be right later
INVALID = "facts_invalid"  # the right bytes, and they make no sense


@dataclass(frozen=True)
class FactsStore:
    """The object store shared with recon, read only. The file system adapter is for development and Compose, like
    libs/go/objectstore [OPEN: S3 adapter]."""

    root: Path

    def rows(self, f: Facts) -> Iterator[Row]:
        """Every row of the file, after all of it was found to be right."""
        with self._open(f) as file:
            digest, size = hashlib.sha256(), 0
            broken = False
            for line in _lines(file):
                size += len(line)
                if size > MAX_BYTES:
                    raise FactsError(INVALID)
                digest.update(line)
                broken = broken or _row(f, line) is None
            if digest.hexdigest() != f.sha256:
                raise FactsError(UNAVAILABLE)
            if broken:
                raise FactsError(INVALID)
            file.seek(0)
            for line in _lines(file):
                row = _row(f, line)
                if row is None:  # it was right a moment ago
                    raise FactsError(UNAVAILABLE)
                yield row

    def _open(self, f: Facts) -> BinaryIO:
        # The key is built here and not taken from the event, so no event can name another tenant's file.
        path = self.root / "recon" / str(f.tenant) / "facts" / f.sha256
        try:
            # No link in the last place, and no waiting for a pipe.
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            raise FactsError(UNAVAILABLE) from None
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise FactsError(UNAVAILABLE)
        return os.fdopen(fd, "rb")


def _lines(file: BinaryIO) -> Iterator[bytes]:
    try:
        while line := file.readline(_MAX_LINE):
            yield line
    except OSError:
        raise FactsError(UNAVAILABLE) from None


def _row(f: Facts, line: bytes) -> Row | None:
    try:
        v = json.loads(line)
        if v["type"] == "record":
            return _record(f, v)
        if v["type"] == "payout":
            return _payout(f, v)
        return None
    except (ValueError, KeyError, TypeError, OverflowError, RecursionError):
        return None


def _match(pattern: re.Pattern[str], value: Any) -> str:
    if not isinstance(value, str) or pattern.fullmatch(value) is None:
        raise ValueError
    return value


def _uuid(value: Any) -> uuid.UUID:
    if not isinstance(value, str):  # UUID() fails on anything else with an error of its own making
        raise ValueError
    return uuid.UUID(value)


def _minor(value: Any, low: int = -(2**63), high: int = 2**63 - 1) -> int:
    if type(value) is not int or not low <= value <= high:  # neither a float nor a bool is an amount
        raise ValueError
    return value


def _date(value: Any) -> date:
    return min(max(date.fromisoformat(value), _FIRST), _LAST)


def _instant(value: Any) -> datetime:
    t = datetime.fromisoformat(value)
    if t.tzinfo is None:
        raise ValueError
    return min(
        max(t.astimezone(UTC), datetime(_FIRST.year, 1, 1, tzinfo=UTC)), datetime(_LAST.year, 12, 31, tzinfo=UTC)
    )


def _ids(f: Facts) -> dict[str, Any]:
    return {
        "tenant_id": f.tenant,
        "merchant_id": f.merchant,
        "scope_id": f.scope,
        "run_id": f.run,
        "run_seq": f.run_seq,
    }


def _record(f: Facts, v: dict[str, Any]) -> Row:
    at, booked = v.get("occurred_at"), v.get("booked_on")
    if (at is None) == (booked is None):
        raise ValueError
    return Row(
        "reconciliation_records",
        {
            **_ids(f),
            "record_key": _match(_KEY, v["record_key"]),
            "kind": _match(_CODE, v["kind"]),
            "account_id": _uuid(v["account_id"]),
            "occurred_at": None if at is None else _instant(at),
            "booked_on": None if booked is None else _date(booked),
            "outcome": _match(_CODE, v["outcome"]),
            "amount_minor": _minor(v["amount_minor"]),
            "currency": _match(_CURRENCY, v["currency"]),
            "variance_minor": _minor(v["variance_minor"]),
        },
    )


def _payout(f: Facts, v: dict[str, Any]) -> Row:
    components = [
        (_match(_CODE, c["component"]), _minor(c["amount_minor"]), _minor(c["record_count"], 0, 2**32 - 1))
        for c in v["components"]
    ]
    amount, residual = -_minor(v["payout_amount_minor"], -(2**63) + 1), _minor(v["residual_minor"])
    if sum(c[1] for c in components) + residual != amount or not isinstance(v["payout_id"], str) or not v["payout_id"]:
        raise ValueError
    v["payout_id"].encode()  # half a surrogate pair is no text
    return Row(
        "payout_state",
        {
            **_ids(f),
            "account_id": _uuid(v["account_id"]),
            "payout_id": v["payout_id"],
            "payout_date": _date(v["payout_date"]),
            "currency": _match(_CURRENCY, v["currency"]),
            "status": _match(_CODE, v["status"]),
            "amount_minor": amount,
            "components": components,
            "residual_minor": residual,
        },
    )
