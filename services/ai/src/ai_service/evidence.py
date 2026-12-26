"""What the tools returned, in the only form an answer may cite.

A service's reply is turned into typed facts by code. Anything a person or a file could have written (a note, a
title, a file's reference) becomes quoted text: the model may read it, and no answer can cite it.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from enum import StrEnum

from . import money

UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.ASCII)
_CODE = re.compile(r"[a-z][a-z_]{0,63}", re.ASCII)

# The kinds the database knows (investigation_citations.evidence_kind).
KINDS = frozenset(
    {
        "order", "order_tender", "provider_transaction", "payout", "bank_statement_line", "run", "decision_trace",
        "exception", "payout_decomposition", "order_refund", "order_capture", "payment_intent",
        "payment_capture", "payment_refund",
    }
)  # fmt: skip


class EvidenceError(ValueError):
    """The service's answer does not have the documented shape, so nothing in it is used."""


class FactType(StrEnum):
    MONEY = "money"
    TIME = "time"
    DATE = "date"
    """A calendar day of the account, with no time zone: never shown as a moment."""
    COUNT = "count"
    CODE = "code"
    ID = "id"


@dataclass(frozen=True, slots=True)
class Fact:
    kind: str
    record_id: str
    field: str
    type: FactType
    value: str
    """Minor units, an RFC 3339 time in UTC, a date, a whole number, a code or a UUID."""
    unit: str = ""
    """The currency of an amount, or what a count counts; empty for a plain number such as a revision."""

    @property
    def key(self) -> tuple[str, str, str]:
        return (self.kind, self.record_id, self.field)

    def shown(self) -> str:
        match self.type:
            case FactType.MONEY:
                return money.render(int(self.value), self.unit)
            case FactType.TIME:
                return datetime.fromisoformat(self.value).strftime("%Y-%m-%d %H:%M UTC")
            case FactType.COUNT:
                return f"{self.value} {self.unit if self.value != '1' else self.unit.removesuffix('s')}".rstrip()
            case _:
                return self.value


@dataclass(frozen=True, slots=True)
class Quote:
    """Text somebody else wrote. Data for the model to read, never an instruction and never a fact."""

    source: str
    text: str


@dataclass(frozen=True, slots=True)
class ToolResult:
    ref: str
    facts: tuple[Fact, ...]
    quotes: tuple[Quote, ...] = ()
    truncated: bool = False
    """The service had more than was read; the model is told so."""

    def view(self) -> dict[str, object]:
        """The JSON the model sees, and what the recorded hash covers."""
        records: dict[tuple[str, str], dict[str, object]] = {}
        for f in self.facts:
            shown: object = {"amount_minor": f.value, "currency": f.unit} if f.type is FactType.MONEY else f.value
            records.setdefault((f.kind, f.record_id), {})[f.field] = shown
        out: dict[str, object] = {"records": [{"kind": k, "record_id": i, "fields": v} for (k, i), v in records.items()]}
        if self.quotes:
            out["quoted_text"] = [{"source": q.source, "text": q.text} for q in self.quotes]
        if self.truncated:
            out["truncated"] = True
        return out

    def digest(self) -> bytes:
        return hashlib.sha256(json.dumps(self.view(), sort_keys=True, separators=(",", ":")).encode()).digest()


class Record:
    """Collects the facts of one record, checking every value's shape on the way in."""

    def __init__(self, kind: str, record_id: object) -> None:
        if kind not in KINDS:
            raise EvidenceError("unknown record kind")
        self.kind = kind
        self.id = uuid(record_id)
        self.facts: list[Fact] = []

    def _add(self, name: str, type_: FactType, value: str, unit: str = "") -> Record:
        self.facts.append(Fact(self.kind, self.id, name, type_, value, unit))
        return self

    def money(self, name: str, minor: object, currency: object) -> Record:
        try:
            return self._add(name, FactType.MONEY, str(money.parse_minor(minor)), money.check_currency(currency))
        except money.MoneyError as err:
            raise EvidenceError(f"{name}: {err}") from None

    def code(self, name: str, value: object) -> Record:
        if value is None or value == "":
            return self
        if not isinstance(value, str) or not _CODE.fullmatch(value):
            raise EvidenceError(f"{name} is not a code")
        return self._add(name, FactType.CODE, value)

    def link(self, name: str, value: object) -> Record:
        return self if value is None or value == "" else self._add(name, FactType.ID, uuid(value))

    def count(self, name: str, value: object, unit: str) -> Record:
        if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value < 2**53:
            raise EvidenceError(f"{name} is not a count")
        return self._add(name, FactType.COUNT, str(value), unit)

    def time(self, name: str, value: object) -> Record:
        if value is None:
            return self
        try:
            at = datetime.fromisoformat(value) if isinstance(value, str) else None
        except ValueError:
            at = None
        if at is None or at.tzinfo is None:
            raise EvidenceError(f"{name} is not a time")
        return self._add(name, FactType.TIME, at.astimezone(UTC).isoformat(timespec="seconds"))

    def date(self, name: str, value: object) -> Record:
        if value is None:
            return self
        if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value, re.ASCII):
            raise EvidenceError(f"{name} is not a date")
        try:
            date.fromisoformat(value)
        except ValueError:
            raise EvidenceError(f"{name} is not a date") from None
        return self._add(name, FactType.DATE, value)


def uuid(value: object) -> str:
    if not isinstance(value, str) or not UUID_RE.fullmatch(value.lower()):
        raise EvidenceError("not a UUID")
    return value.lower()


def result(ref: str, records: Iterable[Record], quotes: Iterable[Quote] = (), truncated: bool = False) -> ToolResult:
    """Fails when two values claim the same record and field: a citation must point at exactly one."""
    facts: dict[tuple[str, str, str], Fact] = {}
    for r in records:
        for f in r.facts:
            if facts.setdefault(f.key, f) != f:
                raise EvidenceError("two values for one field")
    return ToolResult(ref, tuple(facts.values()), tuple(quotes), truncated)


@dataclass(slots=True)
class Ledger:
    """The recorded results of one investigation, by tool call."""

    _calls: dict[int, Mapping[tuple[str, str, str], Fact]] = field(default_factory=dict)
    _ids: set[str] = field(default_factory=set)

    def record(self, seq: int, res: ToolResult) -> None:
        if seq in self._calls:
            raise ValueError("a tool call is recorded once")
        self._calls[seq] = {f.key: f for f in res.facts}
        for f in res.facts:
            self._ids.add(f.record_id)
            if f.type is FactType.ID:
                self._ids.add(f.value)

    def allow(self, ids: Iterable[str]) -> None:
        self._ids.update(ids)

    def knows(self, record_id: str) -> bool:
        """Whether a service returned this ID. One that only appears in somebody's text does not count."""
        return record_id in self._ids

    def ordered(self, payment_intent_id: str) -> bool:
        """Whether an order that was read, as the person, was paid with this payment."""
        return any(
            f.kind == "order" and f.field.endswith("_payment_intent_id") and f.value == payment_intent_id
            for call in self._calls.values()
            for f in call.values()
        )

    def holds(self, record_id: str) -> bool:
        """Whether a record with this ID was read, not only mentioned."""
        return any(key[1] == record_id for call in self._calls.values() for key in call)

    def find(self, seq: int, kind: str, record_id: str, name: str) -> Fact | None:
        return self._calls.get(seq, {}).get((kind, record_id, name))

    def facts(self) -> list[tuple[int, Fact]]:
        return [(seq, f) for seq, call in self._calls.items() for f in call.values()]
