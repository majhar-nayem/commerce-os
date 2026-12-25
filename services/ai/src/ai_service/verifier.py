"""INV-AI-1 as code: no figure reaches a person unless a recorded tool result holds it.

The model never writes a figure. Its text holds placeholders ({{c1}}), and each one names a claim: which tool call,
which record, which field, and the value the model believes is there. This module

  1. compares every claim with the recorded fact: record, field, amount and currency must all be equal;
  2. refuses text in which anything but a placeholder could be read as a figure;
  3. puts the recorded value, never the model's, where the placeholder was.

One failure withholds the whole answer. There is no partial answer and no second try with a hint.

Step 2 is an allow-list where it can be one: only ASCII letters and a little punctuation pass, which removes digits of
every script, currency signs, fractions, look-alike letters, invisible characters and markup in one rule. What is left
is numbers spelled out in Latin letters, which needs word lists: English with its misspellings, Bengali and Hindi
counting words in Latin letters, the common large numbers of a few languages, and letters that pass for digits
("lOOO"). They are not complete, and cannot be: see README.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from pydantic import BaseModel, ConfigDict, Field

from .evidence import Fact, FactType, Ledger
from .money import CURRENCIES, MoneyError, parse_minor

MAX_CLAIMS = 40
MAX_TEXT = 4000


class Claim(BaseModel):
    """A citation as the model writes it. The comparison decides what it is worth."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    id: str = Field(pattern=r"^c[1-9][0-9]?$")
    tool_call: int
    kind: str = Field(max_length=40)
    record_id: str = Field(max_length=64)
    field: str = Field(max_length=64)
    amount_minor: str | None = Field(max_length=24)
    currency: str | None = Field(max_length=8)
    value: str | None = Field(max_length=200)

    @property
    def cited(self) -> str:
        if self.amount_minor is not None or self.currency is not None:
            return f"{self.amount_minor or ''} {self.currency or ''}".strip()
        return self.value or ""


@dataclass(frozen=True, slots=True)
class Citation:
    claim: Claim
    verified: bool
    shown: str
    """The recorded value as displayed; empty when the claim is not verified."""


@dataclass(frozen=True, slots=True)
class Verdict:
    ok: bool
    texts: Mapping[str, str]
    """The texts with the recorded values in place; empty unless everything verified."""
    citations: tuple[Citation, ...]
    problems: tuple[str, ...]
    """Codes for the log and the row, never the text itself."""


PLACEHOLDER = re.compile(r"\{\{(c[1-9][0-9]?)\}\}")

# What editors and models put in ordinary prose. Everything else outside ASCII is refused, not translated.
_TYPOGRAPHY = str.maketrans(
    {"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2013": "-", "\u2014": "-", "\u2026": "...", "\u00a0": " "}
)
_ALLOWED = re.compile(r"[A-Za-z \n.,;:'\"()/?!_-]*")

_SMALL = """zero nil two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen
seventeen eighteen nineteen twenty thirty forty fourty fifty sixty seventy eighty ninety"""
_LARGE = """hundred thousand million billion trillion quadrillion dozen gross grand lakh lac lakhs crore crores
hazar hajar hazaar hajaar lakho koti eksho ekso"""
_FOREIGN = """nought naught milliard milliards
cien ciento cientos mil mille millon millones milione milioni hundert tausend zwei drei vier zehn zwanzig
deux trois quatre cinq dix vingt trente cinquante dos tres cuatro cinco diez veinte cincuenta"""
# Bengali and Hindi in Latin letters. "do", "tin", "char", "das" and "so" are left out: they are English words or names.
_SOUTH_ASIAN = """ek dui teen chaar pach panch paanch choy chhoy chhe saat shaat aat aath noy nau dosh egaro baro bish
kuri tirish chollish chalis ponchash panchash pachas pachis shat sho shoto sau dhai adhai sawa dedh
poune sharhe saade"""
_ORDINAL = """fourth fifth sixth seventh eighth ninth tenth eleventh twelfth twentieth
hundredth thousandth millionth thirds thirtieth fortieth fiftieth"""
_RATIO = """half halves halved quarter quarters twice thrice double doubled doubles triple tripled quadruple percent pct
bps minus negative"""
_CURRENCY = """dollar dollars buck bucks cent cents taka takas tk paisa paise poisha euro euros quid penny pence pound
pounds rupee rupees rupaye rupay rupiya rupaiya rupaya taaka takar takata poisa rs yen yuan renminbi rmb
riyal riyals rial rials dinar dinars dirham dirhams franc francs peso pesos ringgit rupiah naira usd bdt
eur gbp inr pkr jpy cny aed sar kwd"""
_NUMBERS = frozenset(f"{_SMALL} {_LARGE} {_FOREIGN} {_SOUTH_ASIAN} {_ORDINAL} {_RATIO}".split())
_FIGURES = _NUMBERS | frozenset(_CURRENCY.split())

# "twentyfive", "fivehundred", "twohundredandfifty", "tens", "fivefold".
_PARTS = "|".join(sorted({*f"{_SMALL} {_LARGE}".split(), "one"}, key=len, reverse=True))
_MONEY_WORDS = "|".join(sorted(_CURRENCY.split(), key=len, reverse=True))
_COMPOUND = re.compile(rf"(?:{_MONEY_WORDS})?(?:(?:{_PARTS})(?:and)?)+(?:s|es|th|ths|fold|ish|odd|k|{_MONEY_WORDS})?")
# "pachsho", "tinshoto", "dohajar".
_SOUTH_ASIAN_COMPOUND = re.compile(r"[a-z]{2,6}(?:sho|shoto|hajar|hajaar|hazar|hazaar|lakh|koti)")
# "lOOO", "SOO", "IOk", "TkSOO": letters that look like digits. "So" and "I" stay words.
_LOOKALIKE = re.compile(
    rf"(?:(?=[ISBZ]*[Ol])[lIOSBZ][lIOSBZ][lIOoSBZ]*|[lISBZ]oo+|lo|l|O)[kKmM]?|(?i:{_MONEY_WORDS})[lIOSBZ][lIOoSBZ]*[kKmM]?"
)
# Misspelled number words: one letter wrong, missing, added or swapped.
_SPELLED = (*(w for w in f"{_SMALL} {_LARGE}".split() if len(w) >= 6 and w != "crores"), "fifty", "forty", "sixty")
# Words the two rules above would catch, when they are written as words: "look" and "Look", not "lOOk".
_ORDINARY_WORDS = """look loom book boom bloom zoom ok ill lack weighty thirsty nifty forth forte nicety fort foray footy mighty
grandeur bullion bazaar shirty"""
_ORDINARY = frozenset(_ORDINARY_WORDS.split())
# Right after a value these would multiply it: "{{c1}} mn", "{{c1}} K".
_SCALE = re.compile(
    r"[\s(,\"']*(?:[kmbtx]|mm|mn|mln|bn|bln|cr|crs|tn|trn|thsnd|thnd|hnd|hndrd|mil|mio|mill|bil|thou|tho|lac)(?![A-Za-z'])", re.IGNORECASE
)
# In any case; "I" and "mix" are words.
_ROMAN = re.compile(r"(?=[MDCLXVI])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})")
# "one" is also a pronoun. It passes only where it cannot be an amount.
_ONE_BEFORE_WORDS = "no this that which each any every other another same the last latest earlier later older newer"
# Words that state a figure in one place and not in another: "gross amount" and "a gross", "charged twice" and "twice the
# amount", "a negative balance" and "negative {{c1}}".
_AFTER = {
    "gross": "amount amounts total totals sales margin value figure payout",
    "grand": "total totals",
    "double": """charge charged charges charging payment payments capture captured captures refund refunded booking booked entry
entries counted counting check checked""",
}
_LAST = frozenset(["last", "next", "this", "previous"])
_TWICE_AFTER = frozenset(["charged", "captured", "refunded", "paid", "billed", "recorded", "imported", "listed"])
_TWICE_OF = frozenset(["the", "as", "that", "this", "what", "its", "their"])
_ONE_BEFORE = frozenset(_ONE_BEFORE_WORDS.split())
# The short South Asian words are left out here: "that's hat" is not "shat".
_CUT = _FIGURES - (frozenset(_SOUTH_ASIAN.split()) - {"panch"})
_LONGEST = max(map(len, _CUT))
_CONTRACTION = re.compile(r"(?<=[A-Za-z])'(?:s|t)(?![A-Za-z])")


def _one_edit(a: str, b: str) -> bool:
    """Whether a and b differ by at most one letter wrong, missing, added or swapped with its neighbour."""
    if abs(len(a) - len(b)) > 1:
        return False
    i = next((i for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y), min(len(a), len(b)))
    x, y = a[i:], b[i:]
    return x[1:] == y[1:] or x[1:] == y or x == y[1:] or (x[:2] == y[1::-1] and x[2:] == y[2:])


def _harmless(low: Sequence[str], i: int) -> bool:
    """Whether a word that can state a figure does not do so between its neighbours. The end of a piece may be a value."""
    w, before, after = low[i], low[i - 1] if i else "", low[i + 1] if i + 1 < len(low) else ""
    match w:
        case "gross" | "grand" | "double":
            return after in _AFTER[w].split()
        case "twice":
            return before in _TWICE_AFTER and after not in _TWICE_OF
        case "negative":
            return after != ""
        case "quarter":
            return before in _LAST
        case "cc" | "cv" | "os":
            return True
        case "m" | "l" | "xl" | "xxl":
            return before in ("size", "sizes")
    return False


def _number_word(word: str, low: str) -> bool:
    if low in _ORDINARY and word in (low, low.capitalize()):
        return False
    return (
        low in _NUMBERS
        or any(p.fullmatch(low) for p in (_COMPOUND, _SOUTH_ASIAN_COMPOUND))
        or _LOOKALIKE.fullmatch(word) is not None
        or any(_one_edit(low, n) for n in _SPELLED)
    )


def figure_in(text: str) -> str | None:
    """Why this text, which holds no placeholder, could state a figure; None when it cannot."""
    if not _ALLOWED.fullmatch(text):
        return "character_not_allowed"
    words = re.findall(r"[A-Za-z]+", text)
    low = [w.lower() for w in words]
    for i, (word, w) in enumerate(zip(words, low, strict=True)):
        if _harmless(low, i):
            continue
        if w == "one":
            after = low[i + 1] if i + 1 < len(low) else ""
            if after != "of" and (i == 0 or low[i - 1] not in _ONE_BEFORE):
                return "number_word"
        elif w == "third":
            if i + 1 < len(low) and low[i + 1] == "of":
                return "number_word"
        elif _number_word(word, w):
            return "number_word"
        elif w in _FIGURES or word in CURRENCIES:
            return "currency_word"
        elif w not in ("i", "mix") and (len(w) > 1 or word.isupper()) and _ROMAN.fullmatch(word.upper()):
            return "roman_numeral"
    # A word cut in pieces: "t w e l v e", "thou-sand", "hun dred". "It's even" is not "seven".
    pieces = [w.lower() for w in re.findall(r"[A-Za-z]+", _CONTRACTION.sub("", text))]
    for i, start in enumerate(pieces):
        joined = start
        for piece in pieces[i + 1 : i + _LONGEST]:
            joined += piece
            if len(joined) > _LONGEST:
                break
            if joined in _CUT:
                return "split_word"
    return None


def _check(claim: Claim, ledger: Ledger) -> Fact | None:
    """The recorded fact this claim cites, if the claim says about it exactly what was recorded."""
    fact = ledger.find(claim.tool_call, claim.kind, claim.record_id, claim.field)
    if fact is None:
        return None
    if fact.type is FactType.MONEY:
        if claim.value is not None or claim.currency != fact.unit:
            return None
        try:
            return fact if parse_minor(claim.amount_minor) == int(fact.value) else None
        except MoneyError:
            return None
    if claim.amount_minor is not None or claim.currency is not None:
        return None
    return fact if claim.value == fact.value else None


def verify(texts: Mapping[str, str], claims: Sequence[Claim], ledger: Ledger) -> Verdict:
    """All of an answer's prose against its claims, and the claims against what the tools returned."""
    problems: set[str] = set()
    citations: list[Citation] = []
    shown: dict[str, str] = {}
    if len(claims) > MAX_CLAIMS:
        problems.add("too_many_claims")
    for claim in claims[:MAX_CLAIMS]:
        fact = _check(claim, ledger)
        if fact is None:
            problems.add("claim_not_in_evidence")
        if claim.id in shown:
            problems.add("duplicate_claim")
        shown[claim.id] = fact.shown() if fact else ""
        citations.append(Citation(claim, fact is not None, shown[claim.id]))

    out: dict[str, str] = {}
    for name, raw in texts.items():
        text = raw.translate(_TYPOGRAPHY)
        if len(text) > MAX_TEXT:
            problems.add("text_too_long")
            continue
        # Each piece between placeholders is judged on its own, and again as one text without them, so a number
        # word cannot be cut in two by a placeholder.
        pieces = PLACEHOLDER.split(text)
        for part in (*pieces[::2], " ".join(pieces[::2])):
            if (why := figure_in(part)) is not None:
                problems.add(why)
        for i in range(1, len(pieces), 2):
            if pieces[i] not in shown:
                problems.add("placeholder_without_claim")
            before, after = pieces[i - 1], pieces[i + 1]
            # "-{{c1}}", "x{{c1}}" and "{{c1}}{{c2}}" would change how the value reads.
            glued_before = (before == "" and i > 1) or before[-1:].isalpha() or before[-1:] in ("-", ".", ",", "_", "/")
            # So would "- {{c1}}", "({{c1}})", which is how accounts write a negative, and "{{c1}} mn".
            in_brackets = before.rstrip().endswith("(") and after.lstrip().startswith(")")
            if in_brackets or before.rstrip(" \n(").endswith("-") or _SCALE.match(after):
                problems.add("placeholder_not_separate")
            if glued_before or after[:1].isalpha() or after[:1] in ("-", "_", "/") or re.match(r"[.,][^\s\"')]", after):
                problems.add("placeholder_not_separate")
        out[name] = PLACEHOLDER.sub(lambda m: shown.get(m[1], ""), text)
    ok = not problems
    return Verdict(ok, out if ok else {}, tuple(citations), tuple(sorted(problems)))
