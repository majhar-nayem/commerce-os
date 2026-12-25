"""The port to a language model. The rest of the service knows this file, never a vendor's API."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Protocol


@dataclass(frozen=True, slots=True)
class ToolDef:
    name: str
    description: str
    schema: Mapping[str, object]


@dataclass(frozen=True, slots=True)
class ToolCall:
    id: str
    name: str
    arguments: object


@dataclass(frozen=True, slots=True)
class UserText:
    text: str


@dataclass(frozen=True, slots=True)
class ToolAnswer:
    call_id: str
    content: str
    is_error: bool = False


@dataclass(frozen=True, slots=True)
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    cache_write_tokens: int = 0
    cache_read_tokens: int = 0


class Stop(StrEnum):
    TOOLS = "tools"
    END = "end"
    LENGTH = "length"
    REFUSAL = "refusal"
    INVALID = "invalid"
    """The provider could not make the output fit the schema, or stopped for a reason this service does not know."""


@dataclass(frozen=True, slots=True)
class Reply:
    stop: Stop
    usage: Usage
    text: str = ""
    """The JSON of the answer, when stop is END."""
    calls: tuple[ToolCall, ...] = ()
    """The tools asked for, when stop is TOOLS; empty at any other stop, so nothing half-written runs."""
    raw: object = None
    """The provider's own form of this turn, sent back to it unchanged on the next request."""


type Message = UserText | Reply | tuple[ToolAnswer, ...]


@dataclass(frozen=True, slots=True)
class Request:
    task: str
    """What the request is for, e.g. "support_draft"."""
    system: str
    messages: Sequence[Message]
    schema: Mapping[str, object]
    max_output_tokens: int
    timeout_s: float
    tools: Sequence[ToolDef] = field(default=())
    must_answer: bool = False
    """No more tools: the limit on steps is reached."""


class ProviderError(Exception):
    """No reply. `billed` says whether the provider may have charged for the request all the same."""

    def __init__(self, code: str, *, billed: bool) -> None:
        super().__init__(code)
        self.code = code
        self.billed = billed


@dataclass(frozen=True, slots=True)
class Price:
    """Nano-USD per token, so that every published price is a whole number."""

    input: int
    output: int
    cache_write: int
    cache_read: int

    def cost(self, u: Usage) -> int:
        """Micro-USD, rounded up."""
        nano = u.input_tokens * self.input + u.output_tokens * self.output
        nano += u.cache_write_tokens * self.cache_write + u.cache_read_tokens * self.cache_read
        return -(-nano // 1000)

    def ceiling(self, input_bytes: int, max_output_tokens: int) -> int:
        """The most a request can cost: a token is at least one byte, and a cache write is the dearest input."""
        return self.cost(Usage(cache_write_tokens=input_bytes, output_tokens=max_output_tokens))


class ModelProvider(Protocol):
    @property
    def model(self) -> str: ...
    @property
    def price(self) -> Price: ...
    def size(self, req: Request) -> int:
        """An upper bound of the request's size in bytes, for the cost limit."""
        ...

    async def complete(self, req: Request) -> Reply: ...
    async def close(self) -> None: ...
