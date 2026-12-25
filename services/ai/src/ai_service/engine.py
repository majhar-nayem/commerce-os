"""The bounded loop: ask the model, run the reads it asks for, verify what it answers.

The loop ends in one of three ways:

  completed  every figure verified, and the answer may be shown;
  refused    the model answered and the verifier did not accept it, so the answer is dropped here;
  failed     no answer: a limit was reached or the provider had a problem.

Steps, tool calls, tokens, time and cost are all limited. The cost limit is checked before a request is sent, against
the most that request can cost, so it is not passed even by the last one.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import ValidationError

from . import answers, prompts
from .evidence import Fact, FactType, Ledger
from .provider import Message, ModelProvider, ProviderError, Reply, Request, Stop, ToolAnswer, ToolDef, UserText
from .tools import Outcome, Toolbox, missing
from .verifier import Verdict, verify

log = logging.getLogger(__name__)

MAX_SUMMARY = 40


@dataclass(frozen=True, slots=True)
class Limits:
    steps: int = 8
    tool_calls: int = 16
    output_tokens: int = 8_000
    """Of one request."""
    total_tokens: int = 200_000
    seconds: float = 90.0
    cost_micro_usd: int = 1_000_000


@dataclass(slots=True)
class Spent:
    input_tokens: int = 0
    output_tokens: int = 0
    cost_micro_usd: int = 0


@dataclass(frozen=True, slots=True)
class Finished:
    status: Literal["completed", "refused", "failed"]
    spent: Spent
    failure_code: str | None = None
    answer: dict[str, Any] | None = None
    actions: tuple[answers.Action, ...] = ()
    verdict: Verdict | None = None


@dataclass(slots=True)
class Work:
    """One task, ready to run."""

    task: answers.Task
    opening: str
    ledger: Ledger
    toolbox: Toolbox | None
    record: Callable[[int, Outcome], Awaitable[None]]
    """Stores a call before the model sees its result."""
    subject_ids: frozenset[str] = frozenset()
    missing: list[dict[str, object]] = field(default_factory=list)
    """Reads that gave nothing, for the person: written by code, whatever the model says about them."""
    seq: int = 0
    """The last tool call already recorded."""
    limits: Limits = field(default_factory=Limits)
    started: float = field(default_factory=time.monotonic)


async def run(work: Work, provider: ModelProvider) -> Finished:
    spent = Spent()
    code = "step_limit"
    limits, price = work.limits, provider.price
    deadline = work.started + limits.seconds
    messages: list[Message] = [UserText(work.opening)]
    tools = [ToolDef(s.name, s.description, s.schema()) for s in work.toolbox.specs.values()] if work.toolbox else []
    calls = 0
    for step in range(1, limits.steps + 1):
        req = Request(
            task=work.task,
            system=prompts.SYSTEM[work.task],
            messages=messages,
            schema=answers.SCHEMAS[work.task],
            max_output_tokens=limits.output_tokens,
            timeout_s=max(deadline - time.monotonic(), 0.0),
            tools=tools,
            must_answer=step == limits.steps or calls >= limits.tool_calls,
        )
        worst = price.ceiling(provider.size(req), limits.output_tokens)
        if req.timeout_s <= 0:
            return Finished("failed", spent, "time_limit")
        if spent.cost_micro_usd + worst > limits.cost_micro_usd:
            return Finished("failed", spent, "cost_limit")
        if spent.input_tokens + spent.output_tokens >= limits.total_tokens:
            return Finished("failed", spent, "token_limit")
        try:
            async with asyncio.timeout(req.timeout_s):
                reply = await provider.complete(req)
        except TimeoutError:
            spent.cost_micro_usd += worst  # It may have been answered, and billed, all the same.
            return Finished("failed", spent, "time_limit")
        except ProviderError as err:
            spent.cost_micro_usd += worst if err.billed else 0
            return Finished("failed", spent, err.code)
        u = reply.usage
        spent.input_tokens += u.input_tokens + u.cache_write_tokens + u.cache_read_tokens
        spent.output_tokens += u.output_tokens
        spent.cost_micro_usd += price.cost(u)
        match reply.stop:
            case Stop.TOOLS if work.toolbox is not None and not req.must_answer:
                results = []
                for call in reply.calls:
                    if calls >= limits.tool_calls or time.monotonic() >= deadline:
                        out = Outcome(call.name if call.name in work.toolbox.specs else "unknown", {}, None, "limit_reached", True, 0)
                        results.append(await _answered(work, call.id, out))
                        continue
                    calls += 1
                    results.append(await _call(work, work.toolbox, call.id, call.name, call.arguments))
                messages += [reply, tuple(results)]
            case Stop.END:
                return _judge(work, reply, spent)
            case Stop.TOOLS:
                break
            case Stop.LENGTH:
                code = "answer_too_long"
                break
            case Stop.REFUSAL:
                code = "model_refused"
                break
            case _:
                code = "provider_malformed"
                break
    return Finished("failed", spent, code)


async def _call(work: Work, toolbox: Toolbox, call_id: str, name: str, arguments: object) -> ToolAnswer:
    return await _answered(work, call_id, await toolbox.call(name, arguments))


async def _answered(work: Work, call_id: str, out: Outcome) -> ToolAnswer:
    work.seq += 1
    await work.record(work.seq, out)
    if out.result is None:
        if (gap := missing(work.seq, out.tool, out.error)) is not None:
            work.missing.append(gap)
        return ToolAnswer(call_id, f'{{"tool_call":{work.seq},"error":"{out.error}"}}', is_error=True)
    work.ledger.record(work.seq, out.result)
    return ToolAnswer(call_id, prompts.tool_answer(work.seq, out.result.view()))


def _judge(work: Work, reply: Reply, spent: Spent) -> Finished:
    try:
        answer = answers.MODELS[work.task].model_validate_json(reply.text)
    except ValidationError:
        return Finished("failed", spent, "answer_malformed")
    verdict = verify(answer.texts(), answer.claims, work.ledger)
    why = answers.check_suggestions(answer, work.ledger, work.subject_ids)
    if not verdict.ok or why is not None:
        problems = (*verdict.problems, *([why] if why else []))
        log.warning("answer withheld: %s", ", ".join(problems))
        return Finished("refused", spent, problems[0], verdict=verdict)
    return Finished("completed", spent, None, answers.render(answer, verdict), answers.actions(answer, verdict.texts), verdict)


def evidence_summary(ledger: Ledger) -> list[dict[str, object]]:
    """What was read, by code alone. It is what a person gets when there is no answer to show (WF-16)."""

    def row(seq: int, f: Fact) -> dict[str, object]:
        return {"tool_call": seq, "kind": f.kind, "record_id": f.record_id, "field": f.field, "shown": f.shown()}

    facts = [(seq, f) for seq, f in ledger.facts() if f.type is not FactType.ID]
    facts.sort(key=lambda x: x[1].type is not FactType.MONEY)  # amounts first, otherwise in the order read
    return [row(seq, f) for seq, f in facts[:MAX_SUMMARY]]
