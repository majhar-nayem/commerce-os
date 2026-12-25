"""Amounts as integer minor units, and how they are shown (money-and-rounding M1, M2).

Nothing here adds, converts or rounds: this service only repeats amounts another service returned.
"""

from __future__ import annotations

import re

# ISO 4217 minor-unit exponents. A copy of contracts/money/iso4217.json; a test fails if they differ.
_EXPONENTS = {
    0: "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF",
    2: (
        "AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CNY COP "
        "CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR "
        "IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN "
        "NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP "
        "STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD UYU UZS VES WST XCD YER ZAR ZMW ZWG"
    ),
    3: "BHD IQD JOD KWD LYD OMR TND",
    4: "CLF UYW",
}
CURRENCIES: dict[str, int] = {code: exp for exp, codes in _EXPONENTS.items() for code in codes.split()}

_MINOR = re.compile(r"(0|-?[1-9][0-9]{0,18})", re.ASCII)
_INT64 = 2**63


class MoneyError(ValueError):
    """An amount that is not one: never guessed at, never repaired."""


def parse_minor(value: object) -> int:
    """Minor units as the services send them: a canonical decimal string (M2.3), or recon's JSON integer."""
    if isinstance(value, str) and _MINOR.fullmatch(value):
        value = int(value)
    if not isinstance(value, int) or isinstance(value, bool) or not -_INT64 <= value < _INT64:
        raise MoneyError("not an amount in minor units")
    return value


def check_currency(value: object) -> str:
    if not isinstance(value, str) or value not in CURRENCIES:
        raise MoneyError("not a known currency")
    return value


def render(minor: int, currency: str) -> str:
    """For display only: "BDT 1,250.50", "BDT -0.05", "JPY 500"."""
    exponent = CURRENCIES[currency]
    whole, fraction = divmod(abs(minor), 10**exponent)
    tail = f".{fraction:0{exponent}d}" if exponent else ""
    return f"{currency} {'-' if minor < 0 else ''}{whole:,}{tail}"
