"""INV-AI-1: no unverified figure gets through, however it is written."""

from __future__ import annotations

from typing import Any

import pytest

from ai_service.evidence import Ledger, Record, result
from ai_service.money import render
from ai_service.verifier import Claim, Verdict, figure_in, verify

REC = "00000000-0000-7000-8000-000000000001"


@pytest.fixture
def ledger() -> Ledger:
    r = Record("order", REC).money("total", "125050", "BDT").code("status", "open").count("age", 9, "days")
    out = Ledger()
    out.record(1, result("t", [r.time("placed_at", "2026-12-01T10:00:00Z").money("other", 500, "BDT")]))
    return out


def claim(**over: Any) -> Claim:
    base: dict[str, Any] = {
        "id": "c1",
        "tool_call": 1,
        "kind": "order",
        "record_id": REC,
        "field": "total",
        "amount_minor": "125050",
        "currency": "BDT",
    }
    return Claim.model_validate(base | {"value": None} | over)


def check(text: str, ledger: Ledger, *claims: Claim) -> Verdict:
    return verify({"t": text}, claims or [claim()], ledger)


def test_shows_the_recorded_value(ledger: Ledger) -> None:
    v = check("The total is {{c1}}, and it is open.", ledger)
    assert v.ok
    assert v.texts["t"] == "The total is BDT 1,250.50, and it is open."
    assert v.citations[0].verified


def test_other_facts(ledger: Ledger) -> None:
    age = claim(id="c2", field="age", amount_minor=None, currency=None, value="9")
    at = claim(id="c3", field="placed_at", amount_minor=None, currency=None, value="2026-12-01T10:00:00+00:00")
    v = check("Placed {{c3}}, so {{c2}} ago; total {{c1}}.", ledger, claim(), age, at)
    assert v.texts["t"] == "Placed 2026-12-01 10:00 UTC, so 9 days ago; total BDT 1,250.50."


@pytest.mark.parametrize(
    "over",
    [
        {"amount_minor": "125051"},
        {"amount_minor": "0125050"},
        {"amount_minor": "+125050"},
        {"amount_minor": "125050.0"},
        {"amount_minor": "\u09e7\u09e8\u09eb\u09e6\u09eb\u09e6"},
        {"amount_minor": None},
        {"currency": "USD"},
        {"currency": "bdt"},
        {"currency": None},
        {"record_id": "00000000-0000-7000-8000-000000000002"},
        {"field": "other"},
        {"field": "refund"},
        {"kind": "payout"},
        {"tool_call": 2},
        {"value": "125050"},
        {"field": "status", "amount_minor": None, "currency": None, "value": "closed"},
        {"field": "status", "value": "open"},
    ],
)
def test_a_claim_that_differs_in_anything_withholds_everything(ledger: Ledger, over: dict[str, Any]) -> None:
    v = check("The total is {{c1}}.", ledger, claim(**over))
    assert not v.ok
    assert not v.texts
    assert not v.citations[0].verified


def test_one_bad_claim_withholds_the_good_ones(ledger: Ledger) -> None:
    assert not check("The total is {{c1}}.", ledger, claim(), claim(id="c2", amount_minor="1")).ok


@pytest.mark.parametrize(
    "text",
    [
        "It is 1250.50 taka.",
        "It is \u09e7\u09e8\u09eb\u09e6.",
        "It is \u0661\u0662\u0665.",
        "It is \u0967\u0968.",
        "It is \uff11\uff12.",
        "About \u00bd of it.",
        "It is \u2167.",
        "It is \u00b2.",
        "It is \u4e94\u767e.",
        "It is \u09aa\u09be\u0981\u099a\u09b6\u09cb.",
        "It is twelve hundred taka.",
        "It is Twelve.",
        "It is twenty-five.",
        "It is twentyfive.",
        "It is fivehundred.",
        "It is twohundredandfifty.",
        "It is one thousand.",
        "It is one.",
        "One was lost.",
        "It is t w e l v e.",
        "It is thou-sand.",
        "It is hun dred.",
        "It is f.i.v.e.",
        "It is panch hajar taka.",
        "It is two lakh.",
        "It is two crore.",
        "It is cinquenta y dos.",
        "It is mille.",
        "It is XII.",
        "It is MCCL.",
        "It is xii.",
        "It is Mccl.",
        "It is L.",
        "It costs dollars.",
        "It is in BDT.",
        "It is $ more.",
        "It is \u09f3.",
        "Half was returned.",
        "The amount doubled.",
        "Two thirds is missing.",
        "It is minus {{c1}}.",
        "It is a few hundred.",
        "Dozens of them.",
        "It is ten\u200bpercent.",
        "It is t\u0435n.",
        "It is <b>open</b>.",
        "It is {c1}.",
        "It is {{c1 }}.",
        "It is {{c0}}.",
        "It is {{c2}}.",
        "It is -{{c1}}.",
        "It is .{{c1}}.",
        "It is x{{c1}}.",
        "It is {{c1}}k.",
        "It is {{c1}}{{c1}}.",
        "It is {{c1}}.{{c1}}.",
        "It is {{c1}},{{c1}}.",
        "It is {{c1}}/{{c1}}.",
        "It is thou{{c1}}sand.",
        "It is thou {{c1}} sand.",
        # Letters that pass for digits.
        "Your refund is lOOO.",
        "Your refund is l,OOO.",
        "We will refund SOO today.",
        "Refund: IOOO/-",
        "Send TKlOOO now.",
        "Refund of TkSOO.",
        "Refund of USDlOO.",
        "It is BDTlOOO.",
        "The amount is lOk.",
        "The amount is lOOk.",
        "It is l O O.",
        "It is SOo.",
        "It is Tkfive.",
        "It is hundredtaka.",
        # Something after or before a verified value that changes it.
        "You get {{c1}} K.",
        "You get {{c1}} mn.",
        "You get {{c1}} bn.",
        "You get {{c1}} cr.",
        "You get {{c1}} mil.",
        "You get {{c1}} OOO.",
        "You get {{c1}}\nOOO.",
        "You get {{c1}} thsnd.",
        "You get - {{c1}}.",
        "You get ({{c1}}).",
        # Misspelled.
        "You get {{c1}} thousnd.",
        "You get {{c1}} milion.",
        "You get fivty back.",
        "You get ninty back.",
        "It is a hundered.",
        "It is fiv hundret.",
        "It is twenny.",
        "It is eigthy.",
        "On the thirtieth.",
        # Bengali and Hindi in Latin letters.
        "Apni pachsho ferot paben.",
        "Apnar refund ek hajaar.",
        "Aapko paanch sau milenge.",
        "Aapko do sau wapas milega.",
        "Dhai sau milega.",
        "Apni tinsho ferot paben.",
        "Refund dosh hajaar.",
        "Apni noy sho paben.",
        "Aapko pachas milenge.",
        "It is ek lakho.",
        "Aat sho rupaye.",
        # The words that are allowed elsewhere.
        "You get ( {{c1}} ).",
        "You get ({{c1}} ).",
        "You get -( {{c1}} ).",
        "You get {{c1}} (mn).",
        "You get {{c1}}, mn.",
        "You get {{c1}} milliard.",
        "The balance is nought.",
        "It is a gross.",
        "It is grand.",
        "It is double.",
        "It is double {{c1}}.",
        "It is twice the amount.",
        "It is negative {{c1}}.",
        "A quarter was returned.",
        "It is M.",
        "It is XL.",
    ],
)
def test_a_figure_in_disguise_is_refused(ledger: Ledger, text: str) -> None:
    v = check(text, ledger)
    assert not v.ok, text
    assert not v.texts


@pytest.mark.parametrize(
    "text",
    [
        "The capture has no counterpart in the last run. It may settle later.",
        "This is the one that failed; the other one did not.",
        "No one of them matched, and each one is open.",
        "A third party collects the payment.",
        "A mix of causes; did I miss it? A vivid, civil reply is a lid on it.",
        "First check the bank statement, then the payout.",
        "The customer's order isn't settled \u2013 \u201cpending\u201d\u2026",
        "I looked at it. If I am right, the refund is still under way.",
        "Hello,\n\nThank you for your message.\n\nKind regards",
        "The weight, height and often the tone of the note do not matter.",
        "We attend to it; the tenant and the tender are listed. Someone will listen.",
        "Is it a duplicate? The provider said so (in a note).",
        "The total ({{c1}} in all) is open. So is {{c1}} by the way, or {{c1}} as a whole.",
        "Ok, look at the lack of a match. Book it, or ask the bazaar.",
        "The difference is {{c1}} vs {{c2}} on the order, and {{c1}} v the bank.",
        'The total {{c1}} PSP fee was not listed; the text said "{{c1}}."',
        "The customer was double charged. The order was charged twice, it seems.",
        "The gross amount is {{c1}} . The grand total is {{c1}} .",
        "It left a negative balance in the last quarter.",
        "The SIM card came from IBM. Please cc the finance team about size M and size XL.",
        "It's even possible the payout was late. There isn't en route update.",
        "He bought it and thought it was right.",
        "A weighty point, and so forth: that's hat and coat, by the book, too.",
    ],
)
def test_ordinary_prose_passes(text: str, ledger: Ledger) -> None:
    v = check(text, ledger, claim(), claim(id="c2"))
    assert v.ok, v.problems


def test_limits(ledger: Ledger) -> None:
    assert "text_too_long" in check("a " * 3000, ledger).problems
    assert "duplicate_claim" in check("x {{c1}}", ledger, claim(), claim()).problems
    assert "too_many_claims" in check("x", ledger, *[claim(id=f"c{i}") for i in range(1, 60)]).problems


def test_nothing_to_cite_is_fine(ledger: Ledger) -> None:
    v = verify({"t": "Nothing was found."}, [], ledger)
    assert v.ok
    assert not v.citations


@pytest.mark.parametrize("minor", [0, 1, 99, 100, 125050, 10**9, -5])
@pytest.mark.parametrize("currency", ["BDT", "JPY", "KWD"])
def test_a_rendered_amount_never_passes_as_prose(minor: int, currency: str) -> None:
    """Whatever this service itself would show as an amount is refused when a model writes it."""
    shown = render(minor, currency)
    assert figure_in(shown)
    assert figure_in(shown.split()[1])
