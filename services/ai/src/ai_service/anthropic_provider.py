"""The Anthropic adapter. Tested against a local fake of the Messages API only; it has never been run live.

* No automatic retries: a repeat after a timeout can be billed twice, and the cost limit would not see it. A failed
  investigation says so, and a person asks again.
* No fallback to another model on a refusal: it would run at another price and under another name than recorded.
* Only models with a known price can be configured, since the cost limit depends on it.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any

import anthropic

from .provider import Message, Price, ProviderError, Reply, Request, Stop, ToolCall, Usage, UserText

# Published first-party prices, in nano-USD per token [TO VERIFY before live use].
PRICES = {
    "claude-opus-5-6": Price(input=4_000, output=20_000, cache_write=5_000, cache_read=200),
    "claude-sonnet-5-6": Price(input=2_000, output=10_000, cache_write=2_500, cache_read=100),
}
DEFAULT_MODEL = "claude-opus-5-6"
# What the API adds around the request (the tool-use preamble and message framing), generously.
_FRAMING_BYTES = 4_096


class AnthropicProvider:
    def __init__(self, *, api_key: str, model: str = DEFAULT_MODEL, effort: str = "medium", base_url: str | None = None) -> None:
        if model not in PRICES:
            raise ValueError(f"no price is known for this model; use one of {', '.join(PRICES)}")
        self._model = model
        self._effort = effort
        self._client = anthropic.AsyncAnthropic(api_key=api_key, base_url=base_url, max_retries=0)

    @property
    def model(self) -> str:
        return self._model

    @property
    def price(self) -> Price:
        return PRICES[self._model]

    def _body(self, req: Request) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": self._model,
            "max_tokens": req.max_output_tokens,
            "system": req.system,
            "messages": _messages(req.messages),
            "output_config": {"effort": self._effort, "format": {"type": "json_schema", "schema": dict(req.schema)}},
            "cache_control": {"type": "ephemeral"},
        }
        if req.tools:
            body["tools"] = [
                {"name": t.name, "description": t.description, "input_schema": dict(t.schema), "strict": True} for t in req.tools
            ]
            body["tool_choice"] = {"type": "none" if req.must_answer else "auto"}
        return body

    def size(self, req: Request) -> int:
        return len(json.dumps(self._body(req), default=_plain, ensure_ascii=False).encode()) + _FRAMING_BYTES

    async def complete(self, req: Request) -> Reply:
        try:
            msg = await self._client.messages.create(**self._body(req), timeout=req.timeout_s)
        except anthropic.APITimeoutError:
            raise ProviderError("provider_timeout", billed=True) from None
        except anthropic.RateLimitError:
            raise ProviderError("provider_busy", billed=False) from None
        except anthropic.APIStatusError as err:
            # 4xx was refused before any work; a 5xx may have come after it.
            unclear = err.status_code >= 500 and err.status_code != 529
            raise ProviderError("provider_unavailable" if err.status_code >= 500 else "provider_rejected", billed=unclear) from None
        except anthropic.APIConnectionError:
            raise ProviderError("provider_unavailable", billed=True) from None
        except (anthropic.AnthropicError, ValueError):
            raise ProviderError("provider_malformed", billed=True) from None
        return _reply(msg)

    async def close(self) -> None:
        await self._client.close()


def _plain(value: object) -> object:
    dump = getattr(value, "model_dump", None)
    return dump(mode="json") if callable(dump) else str(value)


def _messages(messages: Sequence[Message]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for m in messages:
        if isinstance(m, UserText):
            out.append({"role": "user", "content": m.text})
        elif isinstance(m, Reply):
            out.append({"role": "assistant", "content": m.raw})
        else:  # every answer of one turn goes back in one message
            out.append(
                {
                    "role": "user",
                    "content": [{"type": "tool_result", "tool_use_id": a.call_id, "content": a.content, "is_error": a.is_error} for a in m],
                }
            )
    return out


_STOPS = {"tool_use": Stop.TOOLS, "end_turn": Stop.END, "max_tokens": Stop.LENGTH, "refusal": Stop.REFUSAL}


def _reply(msg: anthropic.types.Message) -> Reply:
    u = msg.usage
    usage = Usage(u.input_tokens, u.output_tokens, u.cache_creation_input_tokens or 0, u.cache_read_input_tokens or 0)
    stop = _STOPS.get(msg.stop_reason or "", Stop.INVALID)
    calls = tuple(ToolCall(b.id, b.name, b.input) for b in msg.content if b.type == "tool_use") if stop is Stop.TOOLS else ()
    if stop is Stop.TOOLS and not calls:
        stop = Stop.INVALID
    texts = [b.text for b in msg.content if b.type == "text"]
    return Reply(stop, usage, texts[-1] if stop is Stop.END and texts else "", calls, msg.content)
