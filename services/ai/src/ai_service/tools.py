"""The allow-list of tools (INV-AI-2). Every one reads; what a model may choose is which record to read next.

* Tenant, merchant and person come from the Scope, and no tool takes them as an argument.
* A tool reads only an ID that a service returned earlier in the same investigation. An ID that appears in a
  note, a title or a customer's message opens nothing.
* A payment is read by this service's own right, since payments does not check the person. So its ID must stand on an
  order that orders showed this person, for this merchant, in the same investigation.
* An answer about another merchant's record is treated as if the record did not exist.
"""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .clients import Denied, NotFound, Reader, ReadError, Scope
from .evidence import KINDS, UUID_RE, EvidenceError, Ledger, Quote, Record, ToolResult, result, uuid

log = logging.getLogger(__name__)

MAX_LIST = 50
MAX_CANDIDATES = 5
MAX_TENDERS = 10
_TENDER_SUMS = frozenset({"captured_minor", "captures_seen_minor", "refunded_minor", "refunds_seen_minor"})
_UUID = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
_PLAIN_CODE = re.compile(r"[a-z][a-z_]{0,63}", re.ASCII)


class _Args(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class RunArgs(_Args):
    run_id: str = Field(pattern=_UUID)


class RunItemArgs(RunArgs):
    record_id: str = Field(pattern=_UUID)


class RecordArgs(_Args):
    record_id: str = Field(pattern=_UUID)


class RunItemsArgs(RunArgs):
    outcome: Literal["matched", "matched_with_variance", "proposed", "unmatched", "duplicate", "excluded"]


class PayoutArgs(RunArgs):
    payout_id: str = Field(pattern=_UUID)


class OrderArgs(_Args):
    order_id: str = Field(pattern=_UUID)


class PaymentArgs(_Args):
    payment_intent_id: str = Field(pattern=_UUID)


@dataclass(frozen=True, slots=True)
class ToolSpec:
    name: str
    description: str
    args: type[_Args]

    def schema(self) -> dict[str, object]:
        """JSON Schema for the model. Only keywords strict tool use accepts; the pydantic model checks the rest."""
        props: dict[str, object] = {}
        for name, info in self.args.model_fields.items():
            values = getattr(info.annotation, "__args__", None)
            props[name] = (
                {"type": "string", "enum": list(values)} if values else {"type": "string", "description": "A UUID from an earlier result"}
            )
        return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


RECON_TOOLS = (
    ToolSpec("get_run", "Read one reconciliation run: its status, times and how many records had each outcome.", RunArgs),
    ToolSpec(
        "get_run_item",
        "Read how one record came out of a run and why: outcome, amount, reason, and the records it was matched or compared "
        "with. A candidate without a failed check fitted, but went to another record; "
        "an amount gap is as the matching rule compared the two.",
        RunItemArgs,
    ),
    ToolSpec("list_run_items", f"List up to {MAX_LIST} records of a run with one outcome, e.g. to look for a counterpart.", RunItemsArgs),
    ToolSpec("get_payout_decomposition", "Read what a payout is made of in a run: components, their sum and the residual.", PayoutArgs),
)
RECORD_TOOLS = (
    ToolSpec(
        "get_record",
        "Read a record as it was imported (order, provider transaction, payout or bank line): amounts, dates, status and references. "
        "A tender is read with the newest revision of its order, which can be later than the revision a run decided on.",
        RecordArgs,
    ),
)
COMMERCE_TOOLS = (
    ToolSpec("get_order", "Read an order placed in the store: totals, tenders, captures and refunds.", OrderArgs),
    ToolSpec("get_payment", "Read a payment of an order you have read: amounts authorised, captured and refunded.", PaymentArgs),
    ToolSpec(
        "get_payment_activity", "Read the captures and refunds of a payment of an order you have read, each with its status.", PaymentArgs
    ),
)
INVESTIGATION_TOOLS = RECON_TOOLS + RECORD_TOOLS + COMMERCE_TOOLS
SUPPORT_TOOLS = COMMERCE_TOOLS


@dataclass(frozen=True, slots=True)
class Outcome:
    """One call, as it is recorded. Arguments are kept only when they were well formed."""

    tool: str
    arguments: dict[str, str]
    result: ToolResult | None
    error: str | None
    authorized: bool
    duration_ms: int


_DIGITS = re.compile(r"\d(?:[\s.,/_|\u2010-\u2015-]{0,5}\d){12,}")
_EMAIL = re.compile(r"[^\s@<>\"']{1,64}@[^\s@<>\"']{1,255}")


def _holds_card(run: str) -> bool:
    """Whether any 13 to 19 digits in a row are a card number, whatever stands before or after: a CVV, an expiry date."""
    d = "".join(str(int(ch)) for ch in run if ch.isdecimal())
    return any(_luhn(d[i : i + n]) for n in range(13, 20) for i in range(len(d) - n + 1))


def _luhn(digits: str) -> bool:
    total = 0
    for i, ch in enumerate(reversed(digits)):
        n = int(ch) * (2 if i % 2 else 1)
        total += n - 9 if n > 9 else n
    return total % 10 == 0


def scrub(text: str, limit: int) -> str:
    """A second line behind the redactors of the services: no card number or email address goes to a provider."""
    whole, text = len(text) <= limit, text[: limit + 200]  # a little more, so a card number at the cut is still seen whole
    text = _DIGITS.sub(lambda m: "[removed]" if _holds_card(m[0]) else m[0], text)
    text = _EMAIL.sub("[removed]", text)
    return text if whole else text[:limit] + " [cut]"


_MEANING = {
    "forbidden": "Not read: no permission. The record may exist.",
    "not_found": "Not read: the service has no such record for this person here. It may exist.",
    "unavailable": "Not read: the service did not answer. The record may exist.",
    "refused": "Not read: the service has nothing to show yet.",
    "malformed_answer": "Not used: the service's answer could not be understood. The record may exist.",
    "unknown_id": "Not read: no record that was read names this ID. The record may exist.",
    "invalid_arguments": "Not read: the request for it was malformed. The record may exist.",
    "limit_reached": "Not read: the limit of this investigation was reached. The record may exist.",
    "order_not_read": "Not read: a payment is read only for an order this person was shown. The payment may exist.",
}


def missing(tool_call: int, tool: str, error: str | None) -> dict[str, object] | None:
    """What a person must know about a read that gave nothing. "Not read" never means "does not exist"."""
    return {"tool_call": tool_call, "tool": tool, "error": error, "meaning": _MEANING[error]} if error in _MEANING else None


def _obj(v: object) -> Mapping[str, Any]:
    if not isinstance(v, dict):
        raise EvidenceError("not an object")
    return v


def _list(v: object) -> list[Mapping[str, Any]]:
    if not isinstance(v, list):
        raise EvidenceError("not a list")
    return [_obj(x) for x in v]


def failure_code(v: object) -> object:
    """A provider's failure code is shown when it is a plain code, and left out otherwise."""
    return v if isinstance(v, str) and _PLAIN_CODE.fullmatch(v) else None


def exception_result(body: object, exception_id: str) -> tuple[ToolResult, str, str]:
    """The exception as evidence, with its merchant and reconciliation scope."""
    root = _obj(body)
    e = _obj(root.get("exception"))
    amount = _obj(e.get("amount"))
    rec = Record("exception", e.get("id"))
    if rec.id != exception_id:
        raise EvidenceError("another exception came back")
    rec.code("type", e.get("type")).code("severity", e.get("severity")).code("status", e.get("status"))
    rec.money("amount", amount.get("amount_minor"), amount.get("currency"))
    rec.code("finding_kind", e.get("finding_kind")).code("finding_reason", e.get("finding_reason"))
    rec.count("age", e.get("age_days"), "days").count("occurrences", e.get("occurrence_count"), "occurrences")
    rec.link("first_run_id", e.get("first_run_id")).link("last_run_id", e.get("last_run_id"))
    rec.time("first_seen_at", e.get("first_seen_at")).time("last_seen_at", e.get("last_seen_at"))
    records, quotes = [rec], []
    subjects, comments = _list(e.get("subjects")), _list(root.get("comments"))
    for s in subjects[:20]:
        kind = s.get("kind")
        if kind not in KINDS:
            continue
        r = Record(str(kind), s.get("id")).link("account_id", s.get("account_id")).link("group_id", s.get("group_id"))
        if s.get("related") is True:  # not the problem: what it was compared with
            r.code("relation", "compared_with")
        external = s.get("external_id")
        # An order of the first-party store is known outside by its own UUID; other references are free text from a file.
        if kind == "order" and isinstance(external, str) and UUID_RE.fullmatch(external):
            r.link("external_id", external)
        elif isinstance(external, str):
            quotes.append(Quote(f"external reference of {kind} {r.id}", scrub(external, 200)))
        records.append(r)
    for c in comments[-10:]:
        quotes.append(Quote("comment by a person", scrub(str(c.get("body", "")), 500)))
    res = result(f"exceptions:exception/{rec.id}", records, quotes, truncated=len(subjects) > 20 or len(comments) > 10)
    return res, uuid(e.get("merchant_id")), uuid(e.get("scope_id"))


class Toolbox:
    def __init__(
        self,
        reader: Reader,
        scope: Scope,
        ledger: Ledger,
        specs: tuple[ToolSpec, ...],
        authorized: Callable[[], Awaitable[bool]],
        recon_scope_id: str = "",
    ) -> None:
        self._reader = reader
        self._scope = scope
        self._ledger = ledger
        self._recon_scope = recon_scope_id
        self._authorized = authorized
        self._runs: set[str] = set()
        self.specs = {s.name: s for s in specs}

    async def allowed(self) -> bool:
        return await self._authorized()

    async def call(self, name: str, arguments: object) -> Outcome:
        """Never raises for what a model asked or a service answered: the outcome says what happened."""
        started = time.monotonic()

        def done(res: ToolResult | None, error: str | None, *, authorized: bool = True, tool: str = name) -> Outcome:
            return Outcome(tool, args, res, error, authorized, int((time.monotonic() - started) * 1000))

        args: dict[str, str] = {}
        spec = self.specs.get(name)
        if spec is None:
            return done(None, "unknown_tool", authorized=False, tool="unknown")
        try:
            args = spec.args.model_validate(arguments).model_dump()
        except ValidationError:
            return done(None, "invalid_arguments")
        if "payment_intent_id" in args and not self._ledger.ordered(args["payment_intent_id"]):
            return done(None, "order_not_read", authorized=False)
        if any(not self._ledger.knows(v) for k, v in args.items() if k.endswith("_id")):
            return done(None, "unknown_id", authorized=False)
        # The person's role can be taken away while this runs.
        if not await self._authorized():
            return done(None, "forbidden", authorized=False)
        try:
            handler: Callable[..., Awaitable[ToolResult]] = getattr(self, f"_{name}")
            return done(await handler(**args), None)
        except EvidenceError as err:
            log.warning("tool %s: malformed answer: %s", name, err)
            return done(None, "malformed_answer")
        except ReadError as err:
            if not isinstance(err, NotFound | Denied):
                log.warning("tool %s: %s", name, err)
            return done(None, err.code, authorized=err.authorized)

    # ------------------------------------------------------------------------------------- recon

    async def _run(self, run_id: str) -> Mapping[str, Any]:
        r = _obj(await self._reader.run(self._scope, run_id))
        if r.get("scope_id") != self._recon_scope:
            raise NotFound("a run of another scope")
        self._runs.add(run_id)
        return r

    async def _in_scope(self, run_id: str) -> None:
        """The person may see runs of other merchants too; this investigation may not."""
        if run_id not in self._runs:
            await self._run(run_id)

    async def _get_run(self, run_id: str) -> ToolResult:
        r = await self._run(run_id)
        rec = Record("run", r.get("id")).code("status", r.get("status")).code("mode", r.get("mode"))
        rec.time("as_of", r.get("as_of")).time("completed_at", r.get("completed_at")).link("base_run_id", r.get("base_run_id"))
        if r.get("counts") is not None:
            for key, n in _obj(r["counts"]).items():  # recon names them in Go's case: "Matched"
                if re.fullmatch(r"[A-Za-z]{1,20}", key):
                    rec.count(f"records_{key.lower()}", n, "records")
        return result(f"recon:run/{rec.id}", [rec])

    def _item(self, it: Mapping[str, Any]) -> Record | None:
        if it.get("kind") not in KINDS:
            return None
        rec = Record(str(it["kind"]), it.get("record_id")).code("outcome", it.get("outcome"))
        rec.count("revision", it.get("revision"), "")
        # What recon matches of a tender is what should have moved by now, not what the customer agreed to pay.
        name = "captured_less_refunded" if rec.kind == "order_tender" else "amount"
        rec.money(name, it.get("amount_minor"), it.get("currency")).money("variance", it.get("variance_minor"), it.get("currency"))
        return rec.count("age", it.get("age_days"), "days").link("group_id", it.get("group_id")).link("account_id", it.get("account_id"))

    async def _get_run_item(self, run_id: str, record_id: str) -> ToolResult:
        await self._in_scope(run_id)
        body = _obj(await self._reader.run_item(self._scope, run_id, record_id))
        it = _obj(body.get("item"))
        rec = self._item(it)
        if rec is None or rec.id != record_id:
            raise EvidenceError("another record came back")
        records, quotes = [rec], list[Quote]()
        cur, trace = it.get("currency"), body.get("trace")
        compared = _list(body.get("compared"))
        matched = body.get("counterpart_count")
        if trace is not None:
            t = _obj(trace)
            detail = _obj(t.get("detail"))
            why = Record("decision_trace", t.get("id")).link("explains_record_id", t.get("subject_record_id"))
            why.code("reason", t.get("reason")).count("matched_with", matched, "records")
            if detail.get("tolerance_minor") is not None:
                why.money("tolerance", detail["tolerance_minor"], cur)
            if detail.get("tender") is not None:
                for name, minor in _obj(detail["tender"]).items():
                    if name not in _TENDER_SUMS:
                        raise EvidenceError("an unknown sum")
                    why.money(name.removesuffix("_minor"), minor, cur)
            for i, c in enumerate(_list(detail.get("candidates") or [])[:MAX_CANDIDATES], 1):
                why.link(f"candidate_{i}_record_id", c.get("record_id")).code(f"candidate_{i}_failed_check", c.get("failed"))
                if c.get("amount_gap_minor") is not None:  # recon leaves it out where it compared no amounts
                    why.money(f"candidate_{i}_amount_gap", c["amount_gap_minor"], cur)
                why.count(f"candidate_{i}_time_apart", c.get("date_gap_hours"), "hours")
            # A person in the tenant named the rule, so its name is their text.
            if isinstance(t.get("rule_key"), str) and t["rule_key"]:
                quotes.append(Quote("name of the matching rule", scrub(t["rule_key"], 100)))
            records.append(why)
        if (group := body.get("group")) is not None and _obj(group).get("directive_id"):
            rec.code("matched_by", "decision_of_a_person")
        records += [r for x in compared[:MAX_LIST] if x.get("record_id") != record_id and (r := self._item(x)) is not None]
        more = len(compared) > MAX_LIST or (isinstance(matched, int) and matched > len(compared))
        return result(f"recon:run/{run_id}/item/{record_id}", records, quotes, truncated=more)

    async def _list_run_items(self, run_id: str, outcome: str) -> ToolResult:
        await self._in_scope(run_id)
        body = _obj(await self._reader.run_items(self._scope, run_id, outcome=outcome, after="", limit=MAX_LIST))
        records = [r for it in _list(body.get("items") or [])[:MAX_LIST] if (r := self._item(it)) is not None]
        return result(f"recon:run/{run_id}/items/{outcome}", records, truncated=bool(body.get("next_after")))

    async def _get_payout_decomposition(self, run_id: str, payout_id: str) -> ToolResult:
        await self._in_scope(run_id)
        rows = _list(_obj(await self._reader.decompositions(self._scope, run_id)).get("payout_decompositions") or [])
        d = next((x for x in rows if x.get("payout_id") == payout_id), None)
        if d is None:
            raise NotFound("no such payout in this run")
        cur = d.get("currency")
        rec = Record("payout_decomposition", payout_id).code("status", d.get("status"))
        rec.money("payout_amount", d.get("payout_amount_minor"), cur).money("components_sum", d.get("components_sum_minor"), cur)
        rec.money("residual", d.get("residual_minor"), cur)
        for c in _list(d.get("components") or []):
            name = c.get("component")
            if not isinstance(name, str) or not _PLAIN_CODE.fullmatch(name):
                raise EvidenceError("component is not a code")
            rec.money(f"component_{name}", c.get("amount_minor"), cur).count(f"component_{name}_records", c.get("record_count"), "records")
        return result(f"recon:run/{run_id}/payout/{payout_id}", [rec])

    # --------------------------------------------------------------------------------- ingestion

    async def _get_record(self, record_id: str) -> ToolResult:
        """The canonical record. Descriptions and counterparty names stay behind: they often name a customer."""
        body = _obj(await self._reader.record(self._scope, record_id))
        r = _obj(body.get("record"))
        if r.get("merchant_id") != self._scope.merchant_id:
            raise NotFound("a record of another merchant")
        tender_id = body.get("tender_id")
        kind, cur = r.get("kind"), r.get("currency")
        rec = Record(str(kind), r.get("id"))
        if record_id not in (rec.id, tender_id):
            raise EvidenceError("another record came back")
        rec.link("account_id", r.get("account_id")).code(
            "is_latest_revision", "yes" if r.get("revision") == body.get("current_revision") else "no"
        )
        rec.count("revision", r.get("revision"), "")
        quotes: list[Quote] = []
        records, more = [rec], False

        def quote(name: str, value: object) -> None:
            if isinstance(value, str) and value:
                quotes.append(Quote(f"{name} of {kind} {rec.id}", scrub(value, 200)))

        if r.get("identity") != "synthetic":  # that one is a hash made here, not a reference
            quote("external reference", r.get("external_id"))
        match kind:
            case "order":
                o = _obj(r.get("order"))
                rec.money("amount", o.get("amount_minor"), cur).time("ordered_at", o.get("ordered_at"))
                quote("status", o.get("merchant_status"))
                quote("payment reference", o.get("payment_reference"))
                tenders = _list(o.get("tenders") or [])
                more = len(tenders) > MAX_TENDERS
                tenders.sort(key=lambda t: t.get("id") != tender_id)  # the one asked for is always among them
                for t in tenders[:MAX_TENDERS]:
                    # Not a fact of the order: only an order that the orders service showed opens its payment.
                    tender = Record("order_tender", t.get("id")).link("in_order_record_id", rec.id).code("kind", t.get("kind"))
                    tender.link("payment_intent_id", t.get("payment_intent_id")).link("provider_account_id", t.get("provider_account_id"))
                    tender.money("tender_amount", t.get("amount_minor"), cur)
                    tender.money("captured", t.get("captured_minor"), cur).money("refunded", t.get("refunded_minor"), cur)
                    records.append(tender)
            case "provider_transaction":
                x = _obj(r.get("provider_transaction"))
                rec.code("kind", x.get("kind")).time("occurred_at", x.get("occurred_at"))
                for name in ("amount", "fee", "net"):
                    rec.money(name, x.get(f"{name}_minor"), cur)
                if x.get("source_amount_minor") is not None:
                    rec.money("source_amount", x["source_amount_minor"], x.get("source_currency"))
                rec.date("settlement_date", x.get("settlement_date"))
                for name in ("payout_external_id", "order_reference", "payment_reference"):
                    quote(name.replace("_", " "), x.get(name))
            case "payout":
                p = _obj(r.get("payout"))
                rec.money("amount", p.get("amount_minor"), cur).code("status", p.get("status")).time("initiated_at", p.get("initiated_at"))
                rec.date("arrival_date", p.get("arrival_date"))
                if p.get("reported_member_count") is not None:
                    rec.count("reported_members", p["reported_member_count"], "transactions")
            case "bank_statement_line":
                b = _obj(r.get("bank_statement_line"))
                rec.money("amount", b.get("amount_minor"), cur).date("booked_date", b.get("booked_date"))
                rec.date("value_date", b.get("value_date"))
                quote("bank reference", b.get("bank_reference"))
            case _:
                raise EvidenceError("unknown record kind")
        return result(f"ingestion:record/{rec.id}", records, quotes, truncated=more)

    # ---------------------------------------------------------------------------------- commerce

    async def _get_order(self, order_id: str) -> ToolResult:
        o = _obj(await self._reader.order(self._scope, order_id))
        rec = Record("order", o.get("id"))
        if rec.id != order_id or o.get("merchant_id") != self._scope.merchant_id:
            raise NotFound("an order of another merchant")
        cur = o.get("currency")
        for name in ("order_status", "payment_status", "fulfilment_status"):
            rec.code(name, o.get(name))
        rec.time("placed_at", o.get("placed_at")).time("cancelled_at", o.get("cancelled_at")).time("completed_at", o.get("completed_at"))
        for name in ("subtotal", "discount", "shipping", "tax", "total"):
            rec.money(name, o.get(f"{name}_minor"), cur)
        rec.money("refundable", o.get("refundable_minor"), cur)
        for i, t in enumerate(_list(o.get("tenders"))[:10], 1):
            rec.code(f"tender_{i}_kind", t.get("kind")).link(f"tender_{i}_payment_intent_id", t.get("payment_intent_id"))
            for name in ("amount", "captured", "refunded"):
                rec.money(f"tender_{i}_{name}", t.get(f"{name}_minor"), cur)
        records = [rec]
        refunds, captures = _list(o.get("refunds")), _list(o.get("captures"))
        for r in refunds[:MAX_LIST]:
            records.append(
                Record("order_refund", r.get("id")).code("status", r.get("status")).code("source", r.get("source"))
                .money("amount", r.get("amount_minor"), cur).time("created_at", r.get("created_at"))
            )  # fmt: skip
        for c in captures[:MAX_LIST]:
            records.append(
                Record("order_capture", c.get("shipment_id")).code("status", c.get("status")).time("created_at", c.get("created_at"))
                .money("amount", c.get("amount_minor"), cur).code("failure_code", failure_code(c.get("failure_code")))
            )  # fmt: skip
        titles = [Quote("title of an item in the order", scrub(str(ln.get("title", "")), 200)) for ln in _list(o.get("lines"))[:10]]
        return result(f"orders:order/{rec.id}", records, titles, truncated=max(len(refunds), len(captures)) > MAX_LIST)

    async def _get_payment(self, payment_intent_id: str) -> ToolResult:
        p = _obj(await self._reader.payment(self._scope, payment_intent_id))
        rec = Record("payment_intent", p.get("id"))
        if rec.id != payment_intent_id:
            raise EvidenceError("another payment came back")
        rec.code("status", p.get("status")).code("failure_code", failure_code(p.get("failure_code"))).link("order_id", p.get("order_id"))
        for name in ("amount", "authorised", "captured", "refunded"):
            rec.money(name, p.get(f"{name}_minor"), p.get("currency"))
        return result(f"payments:payment_intent/{rec.id}", [rec])

    async def _get_payment_activity(self, payment_intent_id: str) -> ToolResult:
        a = _obj(await self._reader.payment_activity(self._scope, payment_intent_id))
        records, more = [], False
        for kind, key in (("payment_capture", "captures"), ("payment_refund", "refunds")):
            rows = _list(a.get(key))
            more = more or len(rows) > MAX_LIST
            for r in rows[:MAX_LIST]:
                rec = Record(kind, r.get("id")).code("status", r.get("status")).code("failure_code", failure_code(r.get("failure_code")))
                records.append(
                    rec.money("amount", r.get("amount_minor"), r.get("currency")).link("payment_intent_id", r.get("payment_intent_id"))
                )
        return result(f"payments:payment_intent/{payment_intent_id}/activity", records, truncated=more)
