"""Providers without a model: for tests, the evaluation harness and local development.

`Scripted` plays back what a test tells it to. `Rules` answers from the evidence with fixed rules: the same input
always gives the same answer. Neither says anything about how well a real model does.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterable
from typing import Any

from .provider import Price, ProviderError, Reply, Request, Stop, ToolCall, Usage, UserText

FAKE_MODEL = "fake-rules-1"


class _Fake:
    model = FAKE_MODEL
    price = Price(input=1_000, output=1_000, cache_write=1_000, cache_read=1_000)

    def size(self, req: Request) -> int:
        """No tokenizer here: a fake token is four bytes, so bytes are an upper bound as they must be."""
        return len(req.system.encode()) + sum(len(str(m).encode()) for m in req.messages)

    def usage(self, req: Request, text: str) -> Usage:
        return Usage(input_tokens=self.size(req) // 4, output_tokens=len(text.encode()) // 4 + 1)

    async def close(self) -> None:
        return None


type Step = Reply | ProviderError | Callable[[Request], Reply]


class Scripted(_Fake):
    def __init__(self, steps: Iterable[Step]) -> None:
        self._steps = list(steps)
        self.requests: list[Request] = []

    async def complete(self, req: Request) -> Reply:
        self.requests.append(req)
        if not self._steps:
            raise AssertionError("the script has no more steps")
        step = self._steps.pop(0)
        if isinstance(step, ProviderError):
            raise step
        return step(req) if callable(step) else step


def answer(body: dict[str, Any], usage: Usage | None = None) -> Reply:
    return Reply(Stop.END, usage or Usage(100, 50), json.dumps(body))


def ask(*calls: tuple[str, dict[str, Any]], usage: Usage | None = None) -> Reply:
    made = tuple(ToolCall(f"call_{i}", name, args) for i, (name, args) in enumerate(calls))
    return Reply(Stop.TOOLS, usage or Usage(100, 50), calls=made, raw=[c.name for c in made])


_EVIDENCE = re.compile(r"<evidence>(.*)</evidence>", re.DOTALL)
_WORDS = (
    ("refund", ("refund", "money back")),
    ("return", ("return", "send it back")),
    ("cancellation", ("cancel",)),
    ("delivery", ("deliver", "parcel", "shipping", "arrive", "courier")),
    ("payment", ("payment", "charged", "paid", "card")),
    ("account", ("password", "log in", "login", "account")),
    ("product", ("size", "colour", "broken", "quality")),
)


class Rules(_Fake):
    async def complete(self, req: Request) -> Reply:
        opening = req.messages[0]
        match = _EVIDENCE.search(opening.text) if isinstance(opening, UserText) else None
        if match is None:
            raise ProviderError("provider_rejected", billed=False)
        first = json.loads(match[1])
        results = [json.loads(a.content) for m in req.messages if isinstance(m, tuple) for a in m]
        reply = self._exception(first, results, req) if req.task == "exception" else self._support(req.task, first, results, req)
        text = reply.text or json.dumps([[c.name, c.arguments] for c in reply.calls])
        return Reply(reply.stop, self.usage(req, text), reply.text, reply.calls, reply.raw)

    def _exception(self, first: dict[str, Any], results: list[dict[str, Any]], req: Request) -> Reply:
        exc, *subjects = first["result"]["records"]
        fields = exc["fields"]
        run = fields.get("last_run_id")
        if not results and run and subjects and not req.must_answer:
            return ask(*[("get_run_item", {"run_id": run, "record_id": s["record_id"]}) for s in subjects[:3]])
        claims = [_claim(1, exc, "amount", 1)]
        texts = ["The difference is {{c1}}."]
        if "age" in fields:
            claims.append(_claim(2, exc, "age", 1))
            texts.append("It has been open for {{c2}}.")
        outcome = None
        for r in results:
            for rec in r.get("result", {}).get("records", [])[:1]:
                outcome = rec["fields"].get("outcome")
                claims.append(_claim(len(claims) + 1, rec, "outcome", r["tool_call"]))
                texts.append(f"In the last run a record came out as {{{{c{len(claims)}}}}}.")
        cause = _cause(str(fields.get("type", "")), outcome)
        kind = {"settlement_timing": "expected_later"}.get(cause)
        return answer(
            {
                "claims": claims,
                "summary": " ".join(texts),
                "hypotheses": [{"cause": cause, "explanation": "This follows from the type of the exception.", "confidence": "low"}],
                "suggested_actions": [{"kind": kind, "rationale": "It may settle by itself.", "record_ids": []}] if kind else [],
            }
        )

    def _support(self, task: str, first: dict[str, Any], results: list[dict[str, Any]], req: Request) -> Reply:
        said = " ".join(q["text"] for q in first["quoted_text"]).lower()
        category = next((c for c, words in _WORDS if any(w in said for w in words)), "other")
        if task == "support_classify":
            return answer({"claims": [], "category": category, "priority": "normal", "reason": "Chosen by the words in the messages."})
        orders = [x["ref_id"] for x in first["links"] if x["kind"] == "order"]
        if orders and not results and req.tools and not req.must_answer:
            return ask(("get_order", {"order_id": orders[0]}))
        claims, state = [], "We are looking into your request."
        for r in results:
            for rec in r.get("result", {}).get("records", [])[:1]:
                claims = [_claim(1, rec, "total", r["tool_call"]), _claim(2, rec, "payment_status", r["tool_call"])]
                state = "Your order has a total of {{c1}} and its payment is {{c2}}."
        if task == "support_summarise":
            return answer({"claims": claims, "summary": f"The ticket is about: {category}. {state}", "open_questions": []})
        body = f"Hello,\n\nThank you for your message. {state}\n\nKind regards"
        return answer({"claims": claims, "body": body, "check_before_sending": ["Check that this answers the question."]})


def _claim(n: int, rec: dict[str, Any], name: str, call: int) -> dict[str, Any]:
    v = rec["fields"][name]
    money = isinstance(v, dict)
    return {
        "id": f"c{n}",
        "tool_call": call,
        "kind": rec["kind"],
        "record_id": rec["record_id"],
        "field": name,
        "amount_minor": v["amount_minor"] if money else None,
        "currency": v["currency"] if money else None,
        "value": None if money else v,
    }


def _cause(exception_type: str, outcome: str | None) -> str:
    if outcome == "duplicate" or "duplicate" in exception_type:
        return "duplicate_record"
    if "refund" in exception_type or "chargeback" in exception_type:
        return "refund_or_chargeback"
    if exception_type.startswith("unsettled") or exception_type == "payout_without_deposit":
        return "settlement_timing"
    if "fee" in exception_type or "residual" in exception_type:
        return "fee_or_deduction"
    if exception_type.startswith("unmatched") or exception_type == "deposit_without_payout":
        return "missing_record"
    return "data_quality" if "quality" in exception_type else "unknown"
