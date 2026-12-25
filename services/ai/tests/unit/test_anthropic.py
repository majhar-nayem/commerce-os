"""The Anthropic adapter against a local fake of the Messages API. No test here, or anywhere, calls the real one."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

import pytest

from ai_service.anthropic_provider import PRICES, AnthropicProvider
from ai_service.provider import ProviderError, Reply, Request, Stop, ToolAnswer, ToolDef, Usage, UserText

type Answer = Callable[[dict[str, Any]], tuple[int, dict[str, Any]]]


class FakeApi:
    """HTTP/1.1 on 127.0.0.1, one request per connection."""

    def __init__(self, answers: list[Answer | None]) -> None:
        self.answers = answers
        self.bodies: list[dict[str, Any]] = []
        self.paths: list[str] = []

    async def __call__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        head = (await reader.readuntil(b"\r\n\r\n")).decode().lower()
        self.paths.append(head.split()[1])
        length = next(int(x.split(":")[1]) for x in head.splitlines() if x.startswith("content-length"))
        self.bodies.append(json.loads(await reader.readexactly(length)))
        step = self.answers.pop(0)
        if step is not None:  # None: hang up without an answer
            status, body = step(self.bodies[-1])
            data = json.dumps(body).encode()
            writer.write(f"HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {len(data)}\r\n".encode())
            writer.write(b"connection: close\r\n\r\n" + data)
            await writer.drain()
        writer.close()


@asynccontextmanager
async def api(*answers: Answer | None) -> AsyncIterator[tuple[FakeApi, AnthropicProvider]]:
    fake = FakeApi(list(answers))
    server = await asyncio.start_server(fake, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    provider = AnthropicProvider(api_key="not-a-real-key", base_url=f"http://127.0.0.1:{port}")
    try:
        yield fake, provider
    finally:
        await provider.close()
        server.close()


def message(stop: str, *content: dict[str, Any], **usage: int) -> Answer:
    u = {"input_tokens": 100, "output_tokens": 20, "cache_creation_input_tokens": 7, "cache_read_input_tokens": 5} | usage
    m: dict[str, Any] = {"id": "msg_1", "type": "message", "role": "assistant", "model": "claude-opus-5-6", "content": list(content)}
    return lambda _: (200, m | {"stop_reason": stop, "stop_sequence": None, "usage": u})


def error(status: int) -> Answer:
    return lambda _: (status, {"type": "error", "error": {"type": "x", "message": "contains the prompt"}})


THINKING: dict[str, Any] = {"type": "thinking", "thinking": "", "signature": "sig=="}
TOOL: dict[str, Any] = {"type": "tool_use", "id": "toolu_1", "name": "get_order", "input": {"order_id": "x"}}
SCHEMA: dict[str, Any] = {"type": "object", "properties": {}, "required": [], "additionalProperties": False}


def request(*messages: Any, must_answer: bool = False, timeout_s: float = 5.0) -> Request:
    tools = [ToolDef("get_order", "Read an order", SCHEMA)]
    return Request("exception", "You help.", messages or (UserText("hi"),), SCHEMA, 1000, timeout_s, tools, must_answer)


async def test_a_tool_turn_goes_back_unchanged() -> None:
    async with api(message("tool_use", THINKING, TOOL), message("end_turn", THINKING, {"type": "text", "text": "{}"})) as (fake, p):
        first = await p.complete(request())
        assert first.stop is Stop.TOOLS
        assert [(c.id, c.name, c.arguments) for c in first.calls] == [("toolu_1", "get_order", {"order_id": "x"})]
        assert first.usage == Usage(100, 20, 7, 5)
        last = await p.complete(request(UserText("hi"), first, (ToolAnswer("toolu_1", "{}", is_error=True),), must_answer=True))
        assert (last.stop, last.text) == (Stop.END, "{}")
    one, two = fake.bodies
    assert fake.paths == ["/v1/messages"] * 2
    assert one["model"] == "claude-opus-5-6"
    assert one["output_config"] == {"effort": "medium", "format": {"type": "json_schema", "schema": SCHEMA}}
    assert one["tools"][0]["strict"] is True
    assert (one["tool_choice"], two["tool_choice"]) == ({"type": "auto"}, {"type": "none"})
    assert not {"temperature", "top_p", "top_k", "thinking", "metadata"} & set(one)  # refused by the model, or personal data
    assert two["messages"][:1] == one["messages"]  # append-only
    sent = two["messages"][1]["content"]
    assert [{k: b[k] for k in want} for b, want in zip(sent, (THINKING, TOOL), strict=True)] == [THINKING, TOOL]
    assert two["messages"][2]["content"][0] == {"type": "tool_result", "tool_use_id": "toolu_1", "content": "{}", "is_error": True}


@pytest.mark.parametrize(
    ("stop", "expected"),
    [
        ("max_tokens", Stop.LENGTH),
        ("refusal", Stop.REFUSAL),
        ("schema_enforcement_failed", Stop.INVALID),
        ("something_new", Stop.INVALID),
        ("tool_use", Stop.INVALID),
    ],
)
async def test_other_stops_run_nothing_and_answer_nothing(stop: str, expected: Stop) -> None:
    half = {"type": "text", "text": '{"summary": "half'}
    content = (half,) if stop == "tool_use" else (half, TOOL)
    async with api(message(stop, *content)) as (_, p):
        r: Reply = await p.complete(request())
    assert (r.stop, r.calls, r.text) == (expected, (), "")


@pytest.mark.parametrize(
    ("status", "code", "billed"),
    [
        (400, "provider_rejected", False),
        (401, "provider_rejected", False),
        (429, "provider_busy", False),
        (529, "provider_unavailable", False),
        (500, "provider_unavailable", True),
    ],
)
async def test_errors_are_not_repeated_and_not_quoted(status: int, code: str, billed: bool) -> None:
    async with api(error(status)) as (fake, p):
        with pytest.raises(ProviderError) as err:
            await p.complete(request())
    assert (str(err.value), err.value.billed, len(fake.bodies)) == (code, billed, 1)


async def test_an_unknown_outcome_counts_as_billed() -> None:
    async with api(None) as (fake, p):
        with pytest.raises(ProviderError) as err:
            await p.complete(request())
    assert (err.value.code, err.value.billed, len(fake.bodies)) == ("provider_unavailable", True, 1)


async def test_the_size_is_an_upper_bound() -> None:
    async with api(message("end_turn", {"type": "text", "text": "{}"})) as (fake, p):
        req = request(UserText("\u09e7" * 100 + "<x>"))
        size = p.size(req)
        await p.complete(req)
    assert size > len(json.dumps(fake.bodies[0], ensure_ascii=False).encode())


def test_prices() -> None:
    opus = PRICES["claude-opus-5-6"]
    assert opus.cost(Usage(1_000_000, 1_000_000)) == 24_000_000  # USD 4 + USD 20
    assert opus.cost(Usage(cache_read_tokens=1)) == 1  # rounded up
    assert opus.ceiling(1000, 100) == 7_000
    with pytest.raises(ValueError, match="no price"):
        AnthropicProvider(api_key="x", model="claude-next")
