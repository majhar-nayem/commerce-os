"""A small synthetic shop, in the exact shapes the neighbours answer with. Used by the tests and the evaluation."""

from __future__ import annotations

import copy
from typing import Any

from ai_service.clients import Denied, NotFound, ReadError, Scope


def uid(n: int) -> str:
    return f"00000000-0000-7000-8000-{n:012x}"


TENANT, MERCHANT, USER, OTHER_MERCHANT = uid(0xA), uid(0xA1), uid(0xC1), uid(0xB1)
EXCEPTION, SCOPE, RUN, CAPTURE = uid(0xE1), uid(0x51), uid(0x61), uid(0x71)
PAYOUT, ORDER, INTENT, TICKET, REFUND = uid(0x81), uid(0x91), uid(0xD1), uid(0xF1), uid(0xD2)
IMPORTED, TENDER = uid(0x92), uid(0x93)
"""An order as reconciliation knows it, and one of its tenders."""
STRANGER = uid(0xFFF)
"""An ID that exists nowhere, for text that tries to point at it."""

AT = "2026-12-01T10:00:00.000Z"


def exception(**over: Any) -> dict[str, Any]:
    e: dict[str, Any] = {
        "id": EXCEPTION, "merchant_id": MERCHANT, "scope_id": SCOPE, "fingerprint": "ab" * 32, "type": "unsettled_capture",
        "severity": "high", "status": "open", "amount": {"amount_minor": "125050", "currency": "BDT"},
        "subjects": [{"kind": "provider_transaction", "id": CAPTURE, "account_id": uid(0x31), "external_id": "ch_synthetic"}],
        "finding_kind": "unmatched", "finding_reason": "no_counterpart", "age_days": 9, "occurrence_count": 3, "first_run_id": uid(0x60),
        "last_run_id": RUN, "first_seen_at": AT, "last_seen_at": AT, "assignee_user_id": None, "snoozed_until": None,
        "current_resolution_id": None, "closed_reason": None, "closed_at": None, "opened_at": AT, "updated_at": AT, "version": 1,
    }  # fmt: skip
    return {"exception": e | over, "occurrences": [], "comments": [], "resolutions": []}


def run(**over: Any) -> dict[str, Any]:
    counts = {"Items": 40, "Matched": 36, "Variance": 1, "Proposed": 0, "Unmatched": 3, "Duplicate": 0, "Excluded": 0}
    r = {"id": RUN, "scope_id": SCOPE, "mode": "live", "status": "completed", "base_run_id": None, "as_of": AT, "completed_at": AT}
    return r | {"counts": counts} | over


def item(record_id: str = CAPTURE, **over: Any) -> dict[str, Any]:
    i = {"record_id": record_id, "revision": 1, "kind": "provider_transaction", "account_id": uid(0x31), "outcome": "unmatched"}
    return i | {"amount_minor": 125050, "currency": "BDT", "variance_minor": 0, "age_days": 9} | over


def trace(record_id: str = CAPTURE, **over: Any) -> dict[str, Any]:
    t = {"id": uid(0x7F), "subject_record_id": record_id, "rule_key": "capture_to_order", "reason": "candidates_rejected"}
    candidate = {
        "record_id": IMPORTED,
        "rule_key": "capture_to_order",
        "amount_gap_minor": 5050,
        "date_gap_hours": 7,
        "failed": "amount_tolerance",
    }
    return t | {"detail": {"candidates": [candidate]}} | over


def record(record_id: str = CAPTURE, **over: Any) -> dict[str, Any]:
    r: dict[str, Any] = {
        "id": record_id,
        "kind": "provider_transaction",
        "merchant_id": MERCHANT,
        "account_id": uid(0x31),
        "external_id": "ch_synthetic",
    }
    r |= {"identity": "provider", "revision": 1, "currency": "BDT", "import_id": uid(0x41), "ingested_at": AT}
    txn = {"occurred_at": AT, "kind": "capture", "amount_minor": "125050", "fee_minor": "-3000", "net_minor": "122050"}
    txn |= {"settlement_date": "2026-12-03", "payout_external_id": "po_1", "order_reference": "COS-1", "description": "Rahim Uddin"}
    revision = {"revision": 1, "record_id": record_id, "import_id": uid(0x41), "ingested_at": AT}
    return {"record": r | {"provider_transaction": txn} | over, "current_revision": 1, "revisions": [revision]}


def decomposition(**over: Any) -> dict[str, Any]:
    parts = [
        {"component": "captures", "amount_minor": 500000, "record_count": 4},
        {"component": "fees", "amount_minor": -12500, "record_count": 4},
    ]
    d = {"payout_id": PAYOUT, "account_id": uid(0x31), "payout_amount_minor": 480000, "currency": "BDT", "components": parts}
    return d | {"components_sum_minor": 487500, "residual_minor": -7500, "bank_line_ids": [], "status": "residual"} | over


def order(**over: Any) -> dict[str, Any]:
    o: dict[str, Any] = {
        "id": ORDER, "merchant_id": MERCHANT, "currency": "BDT", "order_status": "open", "payment_status": "captured",
        "fulfilment_status": "fulfilled", "placed_at": AT, "cancelled_at": None, "completed_at": None, "subtotal_minor": "120050",
        "discount_minor": "0", "shipping_minor": "5000", "tax_minor": "0", "total_minor": "125050", "refundable_minor": "105050",
        "lines": [{"title": "Cotton shirt", "quantity": 2}],
        "tenders": [{"tender_index": 0, "kind": "card", "payment_intent_id": INTENT, "amount_minor": "125050",
                     "authorised_minor": "125050", "captured_minor": "125050", "refunded_minor": "20000", "voided": False}],
        "refunds": [{"id": REFUND, "amount_minor": "20000", "status": "processing", "source": "support", "created_at": AT}],
        "captures": [{"shipment_id": uid(0xD5), "payment_intent_id": INTENT, "amount_minor": "125050", "status": "succeeded",
                      "failure_code": None, "attempt": 1, "created_at": AT}],
    }  # fmt: skip
    return o | over


def payment(**over: Any) -> dict[str, Any]:
    p = {"id": INTENT, "status": "captured", "currency": "BDT", "amount_minor": "125050", "authorised_minor": "125050"}
    return p | {"captured_minor": "125050", "refunded_minor": "0", "checkout_id": uid(0xD8), "order_id": ORDER, "failure_code": None} | over


def activity() -> dict[str, Any]:
    r = {"id": REFUND, "payment_intent_id": INTENT, "requester": "orders", "source_id": "x", "attempt": 1, "amount_minor": "20000"}
    return {"captures": [], "refunds": [r | {"currency": "BDT", "status": "processing", "failure_code": None}]}


def thread(*texts: str, links: list[dict[str, str]] | None = None, **over: Any) -> dict[str, Any]:
    t = {"id": TICKET, "number": 12, "merchant_id": MERCHANT, "channel": "email", "status": "open", "priority": "normal"}
    messages = [
        {"id": uid(0xF10 + i), "direction": "inbound", "created_at": AT, "body": x, "redactions": []}
        for i, x in enumerate(texts or ("Where is my refund?",))
    ]
    linked = [{"kind": "order", "ref_id": ORDER}] if links is None else links
    head = t | {"language": "en", "created_at": AT} | over
    return {"ticket": head, "subject": "A question", "messages": messages, "links": linked, "untrusted": True}


class World:
    """A Reader over plain data. `down` names reads that fail, `denied` those that are refused."""

    def __init__(self, **bodies: Any) -> None:
        self.bodies: dict[str, Any] = {
            "exception": exception(), "run": run(), "items": [item()], "trace": trace(), "record": record(),
            "decompositions": [decomposition()], "order": order(), "payment": payment(), "activity": activity(), "thread": thread(),
        } | bodies  # fmt: skip
        self.down: set[str] = set()
        self.denied: set[str] = set()
        self.reads: list[tuple[str, Scope]] = []

    def _get(self, name: str, s: Scope) -> Any:
        self.reads.append((name, s))
        if name in self.denied:
            raise Denied(name)
        if name in self.down:
            raise ReadError(name)
        if self.bodies[name] is None:
            raise NotFound(name)
        return copy.deepcopy(self.bodies[name])

    async def exception(self, s: Scope, exception_id: str) -> object:
        body = self._get("exception", s)
        if body["exception"]["id"] != exception_id:
            raise NotFound("exception")
        return body

    async def run(self, s: Scope, run_id: str) -> object:
        return self._get("run", s)

    async def run_items(self, s: Scope, run_id: str, *, outcome: str, after: str, limit: int) -> object:
        found = [i for i in self._get("items", s) if i["record_id"] > after and outcome in ("", i["outcome"])]
        found.sort(key=lambda i: i["record_id"])
        return {"items": found[:limit], "next_after": found[limit - 1]["record_id"] if len(found) > limit else None}

    async def run_item(self, s: Scope, run_id: str, record_id: str) -> object:
        items = {i["record_id"]: i for i in self._get("items", s)}
        if record_id not in items:
            raise NotFound("item")
        t = self.bodies["trace"] and copy.deepcopy(self.bodies["trace"]) | {"subject_record_id": record_id}
        near = [c["record_id"] for c in (t or {"detail": {}})["detail"].get("candidates", [])]
        body = {"rule_set_version_id": uid(0x55), "item": items[record_id], "counterpart_count": 0}
        return body | {"compared": [items.get(i) or item(i, kind="order", amount_minor=130100) for i in near]} | ({"trace": t} if t else {})

    async def record(self, s: Scope, record_id: str) -> object:
        return self._get("record", s)

    async def decompositions(self, s: Scope, run_id: str) -> object:
        return {"payout_decompositions": self._get("decompositions", s)}

    async def order(self, s: Scope, order_id: str) -> object:
        return self._get("order", s)

    async def payment(self, s: Scope, intent_id: str) -> object:
        return self._get("payment", s)

    async def payment_activity(self, s: Scope, intent_id: str) -> object:
        return self._get("activity", s)

    async def thread(self, s: Scope, ticket_id: str) -> object:
        return self._get("thread", s)
