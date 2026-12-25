"""What a model may answer, per task: a JSON Schema for the provider and the same shape checked here.

Every free text of an answer is listed by `texts()` and goes through the verifier. Everything that is not text is
one of a closed list of values, so there is no field in which a figure could travel unchecked.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal, get_args

from pydantic import BaseModel, ConfigDict, Field

from .evidence import Ledger
from .verifier import MAX_CLAIMS, MAX_TEXT, Claim, Verdict

type Task = Literal["exception", "support_classify", "support_summarise", "support_draft"]

Cause = Literal[
    "settlement_timing", "missing_record", "duplicate_record", "fee_or_deduction", "refund_or_chargeback",
    "amount_entered_wrong", "wrong_match", "data_quality", "unknown",
]  # fmt: skip
Confidence = Literal["low", "medium", "high"]
# refund_customer is missing on purpose: no suggestion of the AI moves money.
SuggestedKind = Literal[
    "confirm_proposed_match", "manual_match", "unmatch", "accept_variance", "mark_resolved_externally",
    "expected_later", "dismiss_false_positive",
]  # fmt: skip
Category = Literal["payment", "refund", "delivery", "return", "cancellation", "product", "account", "other"]
Priority = Literal["low", "normal", "high", "urgent"]

# How many records the exceptions service takes with a proposal of this kind; no entry means none.
_RECORDS = {"confirm_proposed_match": (2, 50), "manual_match": (2, 50), "accept_variance": (2, 50), "unmatch": (2, 2)}
# What a person has to add before proposing it.
_NEEDS = {
    "accept_variance": ["note"],
    "dismiss_false_positive": ["note"],
    "mark_resolved_externally": ["external_reference"],
    "expected_later": ["until"],
}


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class Hypothesis(_Model):
    cause: Cause
    explanation: str = Field(min_length=1, max_length=MAX_TEXT)
    confidence: Confidence


class Suggestion(_Model):
    kind: SuggestedKind
    rationale: str = Field(min_length=1, max_length=MAX_TEXT)
    record_ids: list[str] = Field(max_length=50)


class Answer(_Model):
    claims: list[Claim] = Field(max_length=MAX_CLAIMS)

    def texts(self) -> dict[str, str]:
        raise NotImplementedError


class ExceptionAnswer(Answer):
    summary: str = Field(min_length=1, max_length=MAX_TEXT)
    hypotheses: list[Hypothesis] = Field(min_length=1, max_length=5)
    suggested_actions: list[Suggestion] = Field(max_length=5)

    def texts(self) -> dict[str, str]:
        out = {"summary": self.summary}
        out |= {f"hypotheses.{i}": h.explanation for i, h in enumerate(self.hypotheses)}
        return out | {f"suggested_actions.{i}": s.rationale for i, s in enumerate(self.suggested_actions)}


class ClassifyAnswer(Answer):
    category: Category
    priority: Priority
    reason: str = Field(min_length=1, max_length=MAX_TEXT)

    def texts(self) -> dict[str, str]:
        return {"reason": self.reason}


class SummariseAnswer(Answer):
    summary: str = Field(min_length=1, max_length=MAX_TEXT)
    open_questions: list[str] = Field(max_length=5)

    def texts(self) -> dict[str, str]:
        return {"summary": self.summary} | {f"open_questions.{i}": q for i, q in enumerate(self.open_questions)}


class DraftAnswer(Answer):
    body: str = Field(min_length=1, max_length=MAX_TEXT)
    check_before_sending: list[str] = Field(max_length=5)

    def texts(self) -> dict[str, str]:
        return {"body": self.body} | {f"check_before_sending.{i}": q for i, q in enumerate(self.check_before_sending)}


MODELS: dict[Task, type[Answer]] = {
    "exception": ExceptionAnswer,
    "support_classify": ClassifyAnswer,
    "support_summarise": SummariseAnswer,
    "support_draft": DraftAnswer,
}


def _object(**props: object) -> dict[str, object]:
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


def _enum(literal: object) -> dict[str, object]:
    return {"type": "string", "enum": list(get_args(literal))}


_TEXT = {
    "type": "string",
    "description": "Plain prose. No digits, amounts, dates or number words: write {{c1}} where claim c1's value goes.",
}
_OPTIONAL = {"anyOf": [{"type": "string"}, {"type": "null"}]}


def _array(items: object) -> dict[str, object]:
    return {"type": "array", "items": items}


_CLAIMS = _array(
    _object(
        id={"type": "string", "description": "c1, c2, ... in order"},
        tool_call={"type": "integer", "description": "The tool_call number of the result that holds the value"},
        kind={"type": "string"},
        record_id={"type": "string"},
        field={"type": "string"},
        amount_minor=_OPTIONAL | {"description": "For an amount: amount_minor exactly as in the result. Otherwise null."},
        currency=_OPTIONAL | {"description": "For an amount: its currency. Otherwise null."},
        value=_OPTIONAL | {"description": "For any other field: its value exactly as in the result, as a string. For an amount: null."},
    )
)

# Written by hand: providers accept only part of JSON Schema, and lengths and patterns are checked above anyway.
SCHEMAS: dict[Task, dict[str, object]] = {
    "exception": _object(
        claims=_CLAIMS,
        summary=_TEXT,
        hypotheses=_array(_object(cause=_enum(Cause), explanation=_TEXT, confidence=_enum(Confidence))),
        suggested_actions=_array(
            _object(
                kind=_enum(SuggestedKind),
                rationale=_TEXT,
                record_ids=_array({"type": "string"})
                | {"description": "For a match or a variance: the records it covers. Otherwise empty."},
            )
        ),
    ),
    "support_classify": _object(claims=_CLAIMS, category=_enum(Category), priority=_enum(Priority), reason=_TEXT),
    "support_summarise": _object(claims=_CLAIMS, summary=_TEXT, open_questions=_array(_TEXT)),
    "support_draft": _object(claims=_CLAIMS, body=_TEXT, check_before_sending=_array(_TEXT)),
}


@dataclass(frozen=True, slots=True)
class Action:
    """An inert suggestion, in the shape the exceptions service takes when a person proposes it."""

    kind: str
    parameters: dict[str, object]
    rationale: str


def check_suggestions(answer: Answer, ledger: Ledger, subject_ids: frozenset[str]) -> str | None:
    """Why a suggestion could not be proposed as it stands; None when each one could."""
    if not isinstance(answer, ExceptionAnswer):
        return None
    for s in answer.suggested_actions:
        ids = s.record_ids
        least, most = _RECORDS.get(s.kind, (0, 0))
        if not least <= len(ids) <= most or len(set(ids)) != len(ids):
            return "suggestion_malformed"
        if not all(ledger.holds(i) for i in ids) or (ids and subject_ids.isdisjoint(ids)):
            return "suggestion_not_in_evidence"
    return None


def actions(answer: Answer, texts: Mapping[str, str]) -> tuple[Action, ...]:
    if not isinstance(answer, ExceptionAnswer):
        return ()
    out = []
    for i, s in enumerate(answer.suggested_actions):
        params: dict[str, object] = {"record_ids": s.record_ids} if s.record_ids else {}
        out.append(Action(s.kind, {"parameters": params, "needs_input": _NEEDS.get(s.kind, [])}, texts[f"suggested_actions.{i}"]))
    return tuple(out)


def render(answer: Answer, verdict: Verdict) -> dict[str, Any]:
    """The answer a person sees: recorded values in the texts, and for each its source."""
    t = verdict.texts

    def text(name: str, raw: str) -> dict[str, str]:
        return {"text": t[name], "template": raw}

    out: dict[str, Any]
    match answer:
        case ExceptionAnswer():
            out = {
                "summary": text("summary", answer.summary),
                "hypotheses": [
                    {"cause": h.cause, "explanation": text(f"hypotheses.{i}", h.explanation), "confidence": h.confidence}
                    for i, h in enumerate(answer.hypotheses)
                ],
            }
        case ClassifyAnswer():
            out = {"category": answer.category, "priority": answer.priority, "reason": text("reason", answer.reason)}
        case SummariseAnswer():
            out = {
                "summary": text("summary", answer.summary),
                "open_questions": [text(f"open_questions.{i}", q) for i, q in enumerate(answer.open_questions)],
            }
        case DraftAnswer():
            out = {
                "body": text("body", answer.body),
                "check_before_sending": [text(f"check_before_sending.{i}", q) for i, q in enumerate(answer.check_before_sending)],
            }
        case _:
            raise TypeError("unknown answer")
    out["citations"] = [
        {
            "claim_id": c.claim.id,
            "tool_call": c.claim.tool_call,
            "kind": c.claim.kind,
            "record_id": c.claim.record_id,
            "field": c.claim.field,
            "shown": c.shown,
        }
        for c in verdict.citations
    ]
    return out
