"""Cart store (Part 08 §8.24.6), for every key-value backend."""

from __future__ import annotations

import time

import pytest

from commerceos_nosql.ports import (
    MAX_LINES, MAX_QTY, CartClosed, CartError, CartFull, CartNotFound, QuantityOutOfRange, VersionMismatch,
)
from conftest import race


def test_a_new_cart_is_empty_at_version_zero(carts, tenant):
    carts.create(tenant, "c1")
    c = carts.read(tenant, "c1")
    assert (c.version, c.lines, c.customer_id) == (0, {}, None)
    with pytest.raises(CartError):
        carts.create(tenant, "c1")
    assert carts.read(tenant, "nope") is None


def test_every_edit_raises_the_version(carts, tenant):
    carts.create(tenant, "c1")
    assert carts.add(tenant, "c1", "v1", 2) == 1
    assert carts.add(tenant, "c1", "v1", 3) == 2
    assert carts.read(tenant, "c1").lines == {"v1": 5}
    assert carts.add(tenant, "c1", "v1", -5) == 3
    assert carts.read(tenant, "c1").lines == {}


@pytest.mark.parametrize("delta", [0, MAX_QTY + 1, -1])
def test_quantities_stay_between_1_and_999(carts, tenant, delta):
    carts.create(tenant, "c1")
    with pytest.raises(QuantityOutOfRange):
        carts.add(tenant, "c1", "v1", delta)            # -1 on a line that does not exist
    carts.add(tenant, "c1", "v1", MAX_QTY)
    with pytest.raises(QuantityOutOfRange):
        carts.add(tenant, "c1", "v1", 1)
    with pytest.raises(QuantityOutOfRange):
        carts.add(tenant, "c1", "v1", -MAX_QTY - 1)
    assert carts.read(tenant, "c1").lines == {"v1": MAX_QTY}


def test_a_cart_holds_at_most_50_lines(carts, tenant):
    carts.create(tenant, "c1")
    for i in range(MAX_LINES):
        carts.add(tenant, "c1", f"v{i}", 1)
    with pytest.raises(CartFull):
        carts.add(tenant, "c1", "one-more", 1)
    carts.add(tenant, "c1", "v0", 4)                    # existing lines can still change
    assert len(carts.read(tenant, "c1").lines) == MAX_LINES


def test_a_stale_version_is_refused(carts, tenant):
    carts.create(tenant, "c1")
    carts.add(tenant, "c1", "v1", 1)
    with pytest.raises(VersionMismatch):
        carts.add(tenant, "c1", "v1", 1, expected_version=0)
    assert carts.add(tenant, "c1", "v1", 1, expected_version=1) == 2


def test_an_unknown_cart_takes_no_edits(carts, tenant):
    with pytest.raises(CartNotFound):
        carts.add(tenant, "missing", "v1", 1)


def _current(carts, tenant, customer, want, timeout=3.0):
    # GSI reads are eventually consistent on DynamoDB, so poll briefly.
    deadline = time.monotonic() + timeout
    while True:
        got = carts.current_cart(tenant, customer)
        if got == want or time.monotonic() > deadline:
            return got
        time.sleep(0.05)


def test_a_shoppers_current_cart_is_the_one_edited_last(carts, tenant, clock):
    carts.create(tenant, "old", customer_id="u1")
    clock.advance(1000)
    carts.create(tenant, "new", customer_id="u1")
    carts.create(tenant, "anon")                         # anonymous carts are never found by customer
    assert _current(carts, tenant, "u1", "new") == "new"
    clock.advance(1000)
    carts.add(tenant, "old", "v1", 1)
    assert _current(carts, tenant, "u1", "old") == "old"
    assert carts.current_cart(tenant, "u2") is None


def test_sign_in_merges_the_anonymous_cart(carts, tenant):
    carts.create(tenant, "anon")
    carts.add(tenant, "anon", "a", 2)
    carts.add(tenant, "anon", "b", 1)
    carts.create(tenant, "mine", customer_id="u1")
    carts.add(tenant, "mine", "b", 3)
    carts.add(tenant, "mine", "c", 1)
    assert carts.merge(tenant, "anon", "mine") == 3
    assert carts.read(tenant, "mine").lines == {"a": 2, "b": 4, "c": 1}
    anon = carts.read(tenant, "anon")
    assert (anon.merged_into, anon.lines) == ("mine", {})
    with pytest.raises(CartClosed):
        carts.add(tenant, "anon", "a", 1)
    with pytest.raises(CartClosed):
        carts.merge(tenant, "anon", "mine")


def test_merged_quantities_are_capped(carts, tenant):
    carts.create(tenant, "anon")
    carts.add(tenant, "anon", "a", 900)
    carts.create(tenant, "mine", customer_id="u1")
    carts.add(tenant, "mine", "a", 900)
    carts.merge(tenant, "anon", "mine")
    assert carts.read(tenant, "mine").lines == {"a": MAX_QTY}


def test_a_merge_past_the_line_limit_changes_nothing(carts, tenant):
    carts.create(tenant, "anon")
    carts.create(tenant, "mine", customer_id="u1")
    for i in range(30):
        carts.add(tenant, "anon", f"a{i}", 1)
        carts.add(tenant, "mine", f"m{i}", 1)
    with pytest.raises(CartFull):
        carts.merge(tenant, "anon", "mine")
    assert len(carts.read(tenant, "mine").lines) == 30
    assert carts.read(tenant, "anon").merged_into is None


def test_a_full_merge_fits_one_transaction(carts, tenant):
    carts.create(tenant, "anon")
    carts.create(tenant, "mine", customer_id="u1")
    for i in range(MAX_LINES):
        carts.add(tenant, "anon", f"v{i}", 1)
    carts.merge(tenant, "anon", "mine")
    assert len(carts.read(tenant, "mine").lines) == MAX_LINES


@pytest.mark.race
def test_race_concurrent_adds_to_one_line_are_all_counted(carts, tenant):
    carts.create(tenant, "hot")
    out = race(lambda i: carts.add(tenant, "hot", "v1", 1))
    assert not [e for e in out if isinstance(e, Exception)], out
    c = carts.read(tenant, "hot")
    assert (c.lines["v1"], c.version) == (len(out), len(out))
    assert sorted(out) == list(range(1, len(out) + 1))      # every caller got a distinct new version


@pytest.mark.race
def test_race_the_line_limit_holds_under_concurrent_new_lines(carts, tenant):
    carts.create(tenant, "hot")
    for i in range(MAX_LINES - 5):
        carts.add(tenant, "hot", f"base{i}", 1)
    out = race(lambda i: carts.add(tenant, "hot", f"new{i}", 1))
    assert sum(not isinstance(r, Exception) for r in out) == 5, out
    assert all(isinstance(r, CartFull) for r in out if isinstance(r, Exception)), out
    assert len(carts.read(tenant, "hot").lines) == MAX_LINES


@pytest.mark.race
def test_race_a_merge_and_edits_to_the_anonymous_cart_lose_nothing(carts, tenant):
    """Edits racing the merge either land before it (and are merged) or are refused (cart closed)."""
    carts.create(tenant, "anon")
    carts.create(tenant, "mine", customer_id="u1")

    def act(i):
        return carts.merge(tenant, "anon", "mine") if i == 0 else carts.add(tenant, "anon", "v1", 1)

    out = race(act)
    landed = sum(1 for r in out[1:] if not isinstance(r, Exception))
    assert all(isinstance(r, CartClosed) for r in out[1:] if isinstance(r, Exception)), out
    assert carts.read(tenant, "mine").lines.get("v1", 0) == landed


@pytest.mark.race
def test_race_negative_control_unguarded_writes_lose_updates(backend, carts, tenant):
    """The race test must be able to fail: without the version guard, concurrent adds overwrite each other."""
    carts.GUARDED = False
    lost = 0
    for attempt in range(3):                   # a lost update is likely, not certain, in any single run
        cart = f"neg{attempt}"
        carts.create(tenant, cart)
        out = race(lambda i: carts.add(tenant, cart, "v1", 1))
        lost = len(out) - carts.read(tenant, cart).lines["v1"]
        if lost:
            break
    assert lost > 0
