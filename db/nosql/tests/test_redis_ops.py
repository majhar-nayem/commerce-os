"""Redis-only designs (Part 08 §8.19): rate limiting, leader election with fencing, and key hygiene."""

from __future__ import annotations

import os
import time
import uuid

import pytest

from conftest import race

pytestmark = pytest.mark.skipif(not os.environ.get("REDIS_URL"), reason="Redis is not running")


@pytest.fixture
def r(request):
    return request.getfixturevalue("redis_client")


def test_a_burst_is_cut_at_the_bucket_size_and_refills_over_time(r, tenant, clock):
    from commerceos_nosql.redis_store import RateLimiter

    rl = RateLimiter(r, capacity=10, refill_per_second=5, clock=clock)
    assert [rl.allow(tenant, "key1") for _ in range(12)] == [True] * 10 + [False] * 2
    assert rl.allow(tenant, "key2")                       # buckets are per API key
    clock.advance(1000)                                   # 5 tokens back
    assert [rl.allow(tenant, "key1") for _ in range(6)] == [True] * 5 + [False]
    clock.advance(60_000)                                 # never above capacity
    assert sum(rl.allow(tenant, "key1") for _ in range(15)) == 10


def test_only_the_owner_renews_or_releases_a_lease(r):
    from commerceos_nosql.redis_store import Leader

    lead = Leader(r, f"sched-{uuid.uuid4()}")
    t1 = lead.acquire("a", 5000)
    assert t1 > 0 and lead.acquire("b", 5000) == 0
    assert not lead.renew("b", 5000) and not lead.release("b")
    assert lead.renew("a", 5000) and lead.release("a")
    t2 = lead.acquire("b", 5000)
    assert t2 > t1                                        # every new lease has a larger fencing token


def test_an_expired_lease_passes_to_a_new_leader_with_a_larger_token(r):
    from commerceos_nosql.redis_store import Leader

    lead = Leader(r, f"sched-{uuid.uuid4()}")
    t1 = lead.acquire("a", 150)
    time.sleep(0.3)                                       # real time: leases use Redis's own clock
    t2 = lead.acquire("b", 5000)
    assert t2 > t1
    assert not lead.renew("a", 5000)                      # the deposed leader cannot extend b's lease


def test_every_key_has_a_ttl_except_fencing_counters(r, tenant, clock):
    """Memory policy is volatile-lru, which evicts only keys with a TTL, so a key without one would grow
    forever. The only intended exception is the fencing counter, which must never go backwards."""
    from commerceos_nosql.redis_store import Leader, RateLimiter, RedisCarts, RedisEdge

    edge, carts = RedisEdge(r, clock=clock), RedisCarts(r, clock=clock)
    edge.reserve(tenant, "s", "k", "h", 1000)
    edge.first_seen_webhook(tenant, "stripe", "e1")
    carts.create(tenant, "anon")
    carts.add(tenant, "anon", "v", 1)
    carts.create(tenant, "mine", customer_id="u1")
    carts.merge(tenant, "anon", "mine")
    RateLimiter(r, 5, 1, clock=clock).allow(tenant, "k")
    name = f"sched-{tenant}"
    Leader(r, name).acquire("a", 5000)
    keys = [k.decode() for k in r.scan_iter(match=f"*{tenant}*")]
    assert len(keys) >= 7
    no_ttl = sorted(k for k in keys if r.pttl(k) < 0)
    assert no_ttl == [f"fence:{name}"], no_ttl


@pytest.mark.race
def test_race_a_burst_of_concurrent_requests_gets_exactly_the_bucket(r, tenant, clock):
    from commerceos_nosql.redis_store import RateLimiter

    rl = RateLimiter(r, capacity=10, refill_per_second=0.001, clock=clock)
    out = race(lambda i: rl.allow(tenant, "hot"))
    assert out.count(True) == 10, out


@pytest.mark.race
def test_race_one_leader_among_contenders(r):
    from commerceos_nosql.redis_store import Leader

    lead = Leader(r, f"sched-{uuid.uuid4()}")
    out = race(lambda i: lead.acquire(f"node-{i}", 5000))
    winners = [t for t in out if t]
    assert len(winners) == 1 and winners[0] > 0, out
