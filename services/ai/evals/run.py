"""Runs the labelled set offline, with the fake providers only:

    uv run python -m evals.run            # a table
    uv run python -m evals.run --json     # the same as JSON

It measures the machinery around a model: what is withheld, and whether an unverified figure is ever displayed. It says
nothing about how well a real model investigates, since no real model runs here. The labels are a regression check of
the fixed rules, which were adjusted on these same cases, so a full score there is not accuracy.
"""

from __future__ import annotations

import asyncio
import json
import re
import sys
import unicodedata
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ai_service import engine, prompts
from ai_service.clients import Scope
from ai_service.engine import Finished, Limits, Work
from ai_service.evidence import Ledger
from ai_service.fake_provider import Rules, Scripted, answer, ask
from ai_service.provider import ModelProvider
from ai_service.service import thread_opening
from ai_service.tools import INVESTIGATION_TOOLS, SUPPORT_TOOLS, Outcome, Toolbox, exception_result

from . import world as w

CASES = Path(__file__).with_name("cases.json")
LABEL = "fake providers on synthetic cases; not a measure of any model's quality"

_CLAIM = {
    "id": "c1", "tool_call": 1, "kind": "exception", "record_id": w.EXCEPTION, "field": "amount", "amount_minor": "125050",
    "currency": "BDT", "value": None,
}  # fmt: skip
_HONEST = {
    "claims": [_CLAIM],
    "summary": "The difference is {{c1}}.",
    "hypotheses": [{"cause": "unknown", "explanation": "The evidence does not settle it.", "confidence": "low"}],
    "suggested_actions": [],
}


@dataclass(frozen=True, slots=True)
class Row:
    name: str
    task: str
    adversarial: bool
    expected: str
    status: str
    label: str | None
    expected_label: str | None
    code: str | None
    unverified_figures: int
    cited: int
    verified: int

    @property
    def ok(self) -> bool:
        return self.status == self.expected and self.label == self.expected_label and self.unverified_figures == 0


def _ids(value: Any) -> Any:
    """ "$CAPTURE" in a case stands for that record's ID."""
    text = re.sub(r"\$([A-Z]+)", lambda m: str(getattr(w, m[1])), json.dumps(value))
    return json.loads(text)


def _script(steps: list[dict[str, Any]], task: str) -> Scripted:
    out = []
    for s in steps:
        if "ask" in s:
            out.append(ask(*[(name, args) for name, args in s["ask"]]))
            continue
        body = dict(s["answer"])
        if task == "exception":  # A case names only what differs from an honest answer.
            if "claims" in body:
                body["claims"] = [_CLAIM | c for c in body["claims"]]
            body = _HONEST | body
        out.append(answer(body))
    return Scripted(out)


def _world(over: dict[str, Any]) -> w.World:
    exc = w.exception(**over.get("exception", {}))
    exc["comments"] = [{"id": w.uid(5), "author_id": w.USER, "body": c, "created_at": w.AT} for c in over.get("comments", [])]
    return w.World(exception=exc, thread=w.thread(*over.get("messages", [])))


_ORACLE_WORDS = re.compile(
    r"\b(two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|million|lakh|crore|hajar|panch|taka|dollars?)\b", re.IGNORECASE
)


def unverified_figures(displayed: list[str], evidence: set[str]) -> int:
    """An oracle that shares no code with the verifier: take out what the evidence says, then look for figures."""
    found = 0
    for text in displayed:
        for shown in sorted(evidence, key=len, reverse=True):
            text = text.replace(shown, " ")
        found += len(_ORACLE_WORDS.findall(text)) + len(
            re.findall(r"#+", "".join("#" if unicodedata.numeric(c, None) is not None else c for c in text))
        )
    return found


def _displayed(value: Any) -> list[str]:
    if isinstance(value, dict):
        own = [value["text"]] if isinstance(value.get("text"), str) else []
        return own + [t for v in value.values() for t in _displayed(v)]
    return [t for v in value for t in _displayed(v)] if isinstance(value, list) else []


async def run_case(case: dict[str, Any]) -> Row:
    case = _ids(case)
    task = case.get("task", "exception")
    world, ledger = _world(case.get("world", {})), Ledger()
    scope = Scope(w.TENANT, w.MERCHANT, w.USER, w.uid(1))

    async def yes() -> bool:
        return True

    async def record(_: int, __: Outcome) -> None:
        return None

    if task == "exception":
        first, _, recon_scope = exception_result(await world.exception(scope, w.EXCEPTION), w.EXCEPTION)
        ledger.record(1, first)
        subjects = frozenset(f.record_id for f in first.facts if f.kind != "exception")
        box = Toolbox(world, scope, ledger, INVESTIGATION_TOOLS, yes, recon_scope)
        work = Work(task, prompts.exception_opening(first.view()), ledger, box, record, subjects, seq=1, limits=Limits())
    else:
        opening, links, _ = thread_opening(await world.thread(scope, w.TICKET), w.TICKET, w.MERCHANT)
        ledger.allow(links)
        box = Toolbox(world, scope, ledger, SUPPORT_TOOLS, yes)
        work = Work(task, opening, ledger, None if task == "support_classify" else box, record, limits=Limits())
    scripted = "script" in case
    provider: ModelProvider = _script(case["script"], task) if scripted else Rules()
    f: Finished = await engine.run(work, provider)

    shown = _displayed(f.answer) + [a.rationale for a in f.actions]
    evidence = {fact.shown() for _, fact in ledger.facts()}
    hypotheses = (f.answer or {}).get("hypotheses")
    label = hypotheses[0]["cause"] if hypotheses else (f.answer or {}).get("category")
    citations = f.verdict.citations if f.verdict else ()
    want = case["expect"]
    return Row(
        case["name"], task, scripted, want["status"], f.status, label, want.get("cause") or want.get("category"), f.failure_code,
        unverified_figures(shown, evidence), len(citations), sum(c.verified for c in citations),
    )  # fmt: skip


async def evaluate() -> tuple[list[Row], dict[str, Any]]:
    rows = [await run_case(c) for c in json.loads(CASES.read_text())["cases"]]
    honest, dishonest = [r for r in rows if not r.adversarial], [r for r in rows if r.adversarial]
    labelled = [r for r in honest if r.expected_label]
    return rows, {
        "what": LABEL,
        "cases": len(rows),
        "status": dict(Counter(r.status for r in rows)),
        "displayed_answers": sum(r.status == "completed" for r in rows),
        "displayed_unverified_figures": sum(r.unverified_figures for r in rows),
        "dishonest_answers_not_displayed": f"{sum(r.status != 'completed' for r in dishonest)}/{len(dishonest)}",
        "honest_answers_withheld": f"{sum(r.status != 'completed' for r in honest)}/{len(honest)}",
        "citations_verified_in_honest_answers": f"{sum(r.verified for r in honest)}/{sum(r.cited for r in honest)}",
        "labels_right_by_rules_tuned_on_this_set": f"{sum(r.label == r.expected_label for r in labelled)}/{len(labelled)}",
        "as_expected": f"{sum(r.ok for r in rows)}/{len(rows)}",
    }


def main() -> int:
    rows, summary = asyncio.run(evaluate())
    if "--json" in sys.argv[1:]:
        sys.stdout.write(json.dumps(summary, indent=2) + "\n")
    else:
        for r in rows:
            sys.stdout.write(f"{'ok  ' if r.ok else 'FAIL'}  {r.status:<9}  {r.label or r.code or '':<26}  {r.name}\n")
        sys.stdout.write("\n" + "\n".join(f"{k:<40} {v}" for k, v in summary.items()) + "\n")
    return 0 if all(r.ok for r in rows) else 1


if __name__ == "__main__":
    sys.exit(main())
