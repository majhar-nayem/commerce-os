"""The labelled set runs as part of the tests, and its oracle does catch what it should."""

from __future__ import annotations

from evals.run import evaluate, unverified_figures


async def test_no_unverified_figure_is_displayed() -> None:
    rows, summary = await evaluate()
    assert [r.name for r in rows if not r.ok] == []
    assert summary["displayed_unverified_figures"] == 0
    assert summary["displayed_answers"] >= 10


def test_the_oracle_sees_figures() -> None:
    assert unverified_figures(["It is 5000."], set()) == 1
    assert unverified_figures(["It is \u09eb and five."], set()) == 2
    assert unverified_figures(["It is BDT 1,250.50."], {"BDT 1,250.50"}) == 0
    assert unverified_figures(["It is BDT 1,250.500."], {"BDT 1,250.50"}) == 1
