"""Edge idempotency and webhook de-duplication (Part 08 §8.18), for every key-value backend."""

from __future__ import annotations

import pytest

from commerceos_nosql.ports import IDEMPOTENCY_TTL_MS, WEBHOOK_TTL_MS, LockLost, Reservation
from conftest import race

LOCK = 30_000


def test_first_reservation_owns_the_key(edge, tenant):
    r = edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    assert r.outcome == "reserved" and r.token


def test_a_held_key_is_in_progress_for_others(edge, tenant):
    edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    assert edge.reserve(tenant, "orders.create", "k1", "h1", LOCK).outcome == "in_progress"


def test_a_key_reused_with_another_body_is_a_conflict(edge, tenant):
    edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    assert edge.reserve(tenant, "orders.create", "k1", "h2", LOCK).outcome == "conflict"


def test_a_completed_key_replays_the_stored_response(edge, tenant):
    r = edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    edge.complete(tenant, "orders.create", "k1", r.token, 201, b'{"id":"o1"}')
    assert edge.reserve(tenant, "orders.create", "k1", "h1", LOCK) == Reservation(
        "replay", response_status=201, response_body=b'{"id":"o1"}')
    assert edge.reserve(tenant, "orders.create", "k1", "h2", LOCK).outcome == "conflict"


def test_an_expired_lock_is_taken_over_and_the_old_owner_cannot_complete(edge, tenant, clock):
    old = edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    clock.advance(LOCK + 1)
    new = edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    assert new.outcome == "reserved" and new.token != old.token
    with pytest.raises(LockLost):
        edge.complete(tenant, "orders.create", "k1", old.token, 201, b"stale")
    edge.complete(tenant, "orders.create", "k1", new.token, 201, b"fresh")
    assert edge.reserve(tenant, "orders.create", "k1", "h1", LOCK).response_body == b"fresh"


def test_a_completed_key_is_never_taken_over(edge, tenant, clock):
    r = edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    edge.complete(tenant, "orders.create", "k1", r.token, 200, b"ok")
    clock.advance(LOCK * 10)
    assert edge.reserve(tenant, "orders.create", "k1", "h1", LOCK).outcome == "replay"


def test_an_expired_key_reads_as_absent_even_before_it_is_deleted(edge, tenant, clock):
    # DynamoDB deletes expired items lazily (hours to days); a stale item must not answer for a new request.
    r = edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    edge.complete(tenant, "orders.create", "k1", r.token, 200, b"ok")
    clock.advance(IDEMPOTENCY_TTL_MS + 1000)
    assert edge.reserve(tenant, "orders.create", "k1", "h2", LOCK).outcome == "reserved"


def test_keys_are_per_tenant_and_scope(edge, tenant):
    edge.reserve(tenant, "orders.create", "k1", "h1", LOCK)
    assert edge.reserve(tenant, "refunds.create", "k1", "h9", LOCK).outcome == "reserved"
    assert edge.reserve(tenant + "-b", "orders.create", "k1", "h9", LOCK).outcome == "reserved"


def test_a_webhook_is_passed_on_once(edge, tenant, clock):
    assert edge.first_seen_webhook(tenant, "stripe", "evt_1") is True
    assert edge.first_seen_webhook(tenant, "stripe", "evt_1") is False
    assert edge.first_seen_webhook(tenant, "paypal", "evt_1") is True
    clock.advance(WEBHOOK_TTL_MS + 1000)
    assert edge.first_seen_webhook(tenant, "stripe", "evt_1") is True     # past retention: Postgres inbox decides


@pytest.mark.race
def test_race_one_owner_among_concurrent_reservations(edge, tenant):
    out = race(lambda i: edge.reserve(tenant, "orders.create", "hot", "h1", LOCK).outcome)
    assert out.count("reserved") == 1, out
    assert out.count("in_progress") == len(out) - 1, out


@pytest.mark.race
def test_race_one_owner_takes_over_an_expired_lock(edge, tenant, clock):
    edge.reserve(tenant, "orders.create", "hot", "h1", LOCK)
    clock.advance(LOCK + 1)
    out = race(lambda i: edge.reserve(tenant, "orders.create", "hot", "h1", LOCK).outcome)
    assert out.count("reserved") == 1, out


@pytest.mark.race
def test_race_one_webhook_passes(edge, tenant):
    out = race(lambda i: edge.first_seen_webhook(tenant, "stripe", "evt_hot"))
    assert out.count(True) == 1, out


@pytest.mark.race
def test_race_negative_control_without_the_condition_many_callers_own_the_key(backend, edge, tenant):
    """The race test must be able to fail: with the reservation condition removed, more than one caller
    believes it owns the key."""
    edge.RESERVE_CONDITION = edge.UNSAFE_RESERVE_CONDITION
    out = race(lambda i: edge.reserve(tenant, "orders.create", "hot", "h1", LOCK).outcome)
    assert out.count("reserved") > 1, out
