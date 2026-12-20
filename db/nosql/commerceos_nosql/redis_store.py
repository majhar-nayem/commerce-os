"""Redis adapters (self-hosted deployments) for the edge and cart ports, plus the Redis-only rate limiter
and leader election (Part 08 §8.19).

Every read-decide-write runs as one Lua script, which Redis executes atomically, so concurrent callers
cannot interleave between the read and the write. Keys carry a {tenant} hash tag, so a cart merge touches
two keys in one cluster slot.

Expiry has two parts: a logical ``expires_at`` checked against the caller's clock (as on DynamoDB, so the
contract is identical), and a real PEXPIRE so Redis reclaims the memory. Every key has a TTL, except
fencing counters (see ``Leader``).
"""

from __future__ import annotations

import uuid

from .ports import (
    ANON_TTL_MS, CUSTOMER_TTL_MS, IDEMPOTENCY_TTL_MS, MAX_LINES, MAX_QTY, WEBHOOK_TTL_MS,
    Cart, CartClosed, CartError, CartFull, CartNotFound, Clock, LockLost, QuantityOutOfRange, Reservation,
    VersionMismatch, system_clock,
)


def _s(v) -> str:
    return v.decode() if isinstance(v, bytes) else str(v)


# ---------------------------------------------------------------------------
# Edge idempotency and webhook de-duplication (§8.18, self-hosted adapter)
# ---------------------------------------------------------------------------
RESERVE = """
local k = KEYS[1]
local now, lock, h, tok, ttl = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], ARGV[4], tonumber(ARGV[5])
local check_lock = ARGV[6] == '1'
local cur = redis.call('HMGET', k, 'status', 'request_hash', 'lock_expires_at', 'expires_at',
                       'response_status', 'response_body')
local absent = (not cur[1]) or tonumber(cur[4]) < now
local takeover = (not absent) and cur[1] == 'IN_PROGRESS' and cur[2] == h
                 and ((not check_lock) or tonumber(cur[3]) < now)
if absent or takeover then
  redis.call('DEL', k)
  redis.call('HSET', k, 'status', 'IN_PROGRESS', 'request_hash', h, 'token', tok,
             'lock_expires_at', now + lock, 'expires_at', now + ttl)
  redis.call('PEXPIRE', k, ttl)
  return {'reserved'}
end
if cur[2] ~= h then return {'conflict'} end
if cur[1] == 'COMPLETED' then return {'replay', cur[5], cur[6]} end
return {'in_progress'}
"""

COMPLETE = """
local cur = redis.call('HMGET', KEYS[1], 'status', 'token')
if cur[1] ~= 'IN_PROGRESS' or cur[2] ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'status', 'COMPLETED', 'response_status', ARGV[2], 'response_body', ARGV[3])
redis.call('HDEL', KEYS[1], 'lock_expires_at')
return 1
"""

FIRST_SEEN = """
local exp = redis.call('GET', KEYS[1])
if exp and tonumber(exp) >= tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], tonumber(ARGV[1]) + tonumber(ARGV[2]), 'PX', ARGV[2])
return 1
"""


class RedisEdge:
    # Mirrors DynamoEdge: the race tests' negative control swaps in the unsafe variant, which takes over an
    # in-progress key without checking that its lock has expired.
    RESERVE_CONDITION = "check-lock-expiry"
    UNSAFE_RESERVE_CONDITION = "skip-lock-expiry"

    def __init__(self, client, clock: Clock = system_clock):
        self.r, self.clock = client, clock
        self._reserve = client.register_script(RESERVE)
        self._complete = client.register_script(COMPLETE)
        self._first_seen = client.register_script(FIRST_SEEN)

    def reserve(self, tenant, scope, key, request_hash, lock_ms):
        token = uuid.uuid4().hex
        check = "1" if self.RESERVE_CONDITION == "check-lock-expiry" else "0"
        out = self._reserve(keys=[f"idem:{{{tenant}}}:{scope}:{key}"],
                            args=[self.clock(), lock_ms, request_hash, token, IDEMPOTENCY_TTL_MS, check])
        outcome = _s(out[0])
        if outcome == "reserved":
            return Reservation("reserved", token=token)
        if outcome == "replay":
            return Reservation("replay", response_status=int(out[1]), response_body=bytes(out[2]))
        return Reservation(outcome)

    def complete(self, tenant, scope, key, token, status, body):
        if not self._complete(keys=[f"idem:{{{tenant}}}:{scope}:{key}"], args=[token, status, body]):
            raise LockLost(key)

    def first_seen_webhook(self, tenant, provider, event_id):
        return bool(self._first_seen(keys=[f"wh:{{{tenant}}}:{provider}:{event_id}"],
                                     args=[self.clock(), WEBHOOK_TTL_MS]))


# ---------------------------------------------------------------------------
# Carts (§8.24.6, self-hosted adapter): one hash per cart. Fields: _v version, _n line count, _c customer,
# _m merged into; l:<variant> quantity. custcarts:{tenant}:<customer> is a sorted set of the customer's
# carts by last update.
# ---------------------------------------------------------------------------
CREATE = """
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], '_v', 0, '_n', 0)
if ARGV[1] ~= '' then
  redis.call('HSET', KEYS[1], '_c', ARGV[1])
  redis.call('ZADD', KEYS[2], ARGV[2], ARGV[4])
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
end
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1
"""

ADD = """
local k = KEYS[1]
local var, delta, ev = 'l:' .. ARGV[1], tonumber(ARGV[2]), ARGV[3]
local now, ttl, max_lines, max_qty, cart_id = ARGV[4], ARGV[5], tonumber(ARGV[6]), tonumber(ARGV[7]), ARGV[8]
if redis.call('EXISTS', k) == 0 then return {'not_found'} end
if redis.call('HEXISTS', k, '_m') == 1 then return {'closed'} end
local v = tonumber(redis.call('HGET', k, '_v'))
if ev ~= '' and tonumber(ev) ~= v then return {'version', v} end
local seen = tonumber(redis.call('HGET', k, var))
local new = (seen or 0) + delta
if new < 0 or new > max_qty or (seen == nil and new == 0) then return {'qty', seen or 0} end
local n = tonumber(redis.call('HGET', k, '_n'))
if seen == nil then
  if n >= max_lines then return {'full', n} end
  n = n + 1
end
if new == 0 then
  redis.call('HDEL', k, var)
  n = n - 1
else
  redis.call('HSET', k, var, new)
end
redis.call('HSET', k, '_v', v + 1, '_n', n)
redis.call('PEXPIRE', k, ttl)
local c = redis.call('HGET', k, '_c')
if c then
  redis.call('ZADD', KEYS[2], now, cart_id)
  redis.call('PEXPIRE', KEYS[2], ttl)
end
return {'ok', v + 1}
"""

MERGE = """
local a, c = KEYS[1], KEYS[2]
local max_lines, max_qty, into, ttl, now, cust_id = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], ARGV[4], ARGV[5], ARGV[6]
if redis.call('EXISTS', a) == 0 or redis.call('EXISTS', c) == 0 then return {'not_found'} end
if redis.call('HEXISTS', a, '_m') == 1 or redis.call('HEXISTS', c, '_m') == 1 then return {'closed'} end
local anon = redis.call('HGETALL', a)
local n = tonumber(redis.call('HGET', c, '_n'))
local adds = {}
for i = 1, #anon, 2 do
  local f = anon[i]
  if string.sub(f, 1, 2) == 'l:' then
    local cur = tonumber(redis.call('HGET', c, f))
    if cur == nil then n = n + 1 end
    table.insert(adds, f)
    table.insert(adds, math.min(max_qty, (cur or 0) + tonumber(anon[i + 1])))
  end
end
if n > max_lines then return {'full', n} end
if #adds > 0 then redis.call('HSET', c, unpack(adds)) end
local v = tonumber(redis.call('HGET', c, '_v')) + 1
redis.call('HSET', c, '_v', v, '_n', n)
redis.call('HSET', a, '_m', into, '_v', tonumber(redis.call('HGET', a, '_v')) + 1)
redis.call('PEXPIRE', c, ttl)
if redis.call('HGET', c, '_c') then
  redis.call('ZADD', KEYS[3], now, cust_id)
  redis.call('PEXPIRE', KEYS[3], ttl)
end
return {'ok', v}
"""


class RedisCarts:
    # Whether writes run as one atomic script. The race tests' negative control turns it off, which reads
    # and writes in separate round trips, the bug the script exists to prevent.
    GUARDED = True

    def __init__(self, client, clock: Clock = system_clock):
        self.r, self.clock = client, clock
        self._create = client.register_script(CREATE)
        self._add = client.register_script(ADD)
        self._merge = client.register_script(MERGE)

    @staticmethod
    def _key(tenant, cart_id):
        return f"cart:{{{tenant}}}:{cart_id}"

    @staticmethod
    def _idx(tenant, customer_id):
        return f"custcarts:{{{tenant}}}:{customer_id or '-'}"

    def create(self, tenant, cart_id, customer_id=None):
        ttl = CUSTOMER_TTL_MS if customer_id else ANON_TTL_MS
        if not self._create(keys=[self._key(tenant, cart_id), self._idx(tenant, customer_id)],
                            args=[customer_id or "", self.clock(), ttl, cart_id]):
            raise CartError(f"cart {cart_id} already exists")
        return Cart(cart_id, 0, customer_id)

    def read(self, tenant, cart_id):
        h = {_s(k): _s(v) for k, v in self.r.hgetall(self._key(tenant, cart_id)).items()}
        if not h:
            return None
        merged = h.get("_m")
        lines = {} if merged else {k[2:]: int(v) for k, v in h.items() if k.startswith("l:")}
        return Cart(cart_id, int(h["_v"]), h.get("_c"), lines, merged)

    def add(self, tenant, cart_id, variant_id, delta, expected_version=None):
        if delta == 0 or abs(delta) > MAX_QTY:
            raise QuantityOutOfRange(delta)
        if not self.GUARDED:
            return self._add_unguarded(tenant, cart_id, variant_id, delta)
        customer = self.r.hget(self._key(tenant, cart_id), "_c")
        ttl = CUSTOMER_TTL_MS if customer else ANON_TTL_MS
        out = self._add(keys=[self._key(tenant, cart_id), self._idx(tenant, _s(customer) if customer else None)],
                        args=[variant_id, delta, "" if expected_version is None else expected_version,
                              self.clock(), ttl, MAX_LINES, MAX_QTY, cart_id])
        kind = _s(out[0])
        if kind == "ok":
            return int(out[1])
        raise {"not_found": CartNotFound, "closed": CartClosed, "version": VersionMismatch,
               "qty": QuantityOutOfRange, "full": CartFull}[kind](f"cart {cart_id}: {kind}")

    def _add_unguarded(self, tenant, cart_id, variant_id, delta):
        k = self._key(tenant, cart_id)
        seen = int(self.r.hget(k, f"l:{variant_id}") or 0)        # read ...
        v = int(self.r.hget(k, "_v"))
        self.r.hset(k, mapping={f"l:{variant_id}": seen + delta, "_v": v + 1})   # ... then write: not atomic
        return v + 1

    def current_cart(self, tenant, customer_id):
        top = self.r.zrevrange(self._idx(tenant, customer_id), 0, 0)
        return _s(top[0]) if top else None

    def merge(self, tenant, anon_cart_id, customer_cart_id):
        if anon_cart_id == customer_cart_id:
            raise ValueError("a cart is not merged into itself")
        customer = self.r.hget(self._key(tenant, customer_cart_id), "_c")
        out = self._merge(keys=[self._key(tenant, anon_cart_id), self._key(tenant, customer_cart_id),
                                self._idx(tenant, _s(customer) if customer else None)],
                          args=[MAX_LINES, MAX_QTY, customer_cart_id, CUSTOMER_TTL_MS, self.clock(),
                                customer_cart_id])
        kind = _s(out[0])
        if kind == "ok":
            return int(out[1])
        raise {"not_found": CartNotFound, "closed": CartClosed, "full": CartFull}[kind](kind)


# ---------------------------------------------------------------------------
# Rate limiting (§8.19): a token bucket per tenant and API key.
# ---------------------------------------------------------------------------
TAKE = """
local k = KEYS[1]
local cap, per_ms, now, cost = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local b = redis.call('HMGET', k, 'tokens', 'at')
local tokens, at = tonumber(b[1]) or cap, tonumber(b[2]) or now
if now > at then tokens = math.min(cap, tokens + (now - at) * per_ms) end
local ok = 0
if tokens >= cost then tokens = tokens - cost; ok = 1 end
redis.call('HSET', k, 'tokens', tokens, 'at', math.max(now, at))
redis.call('PEXPIRE', k, math.ceil(cap / per_ms) + 1000)
return ok
"""


class RateLimiter:
    def __init__(self, client, capacity: int, refill_per_second: float, clock: Clock = system_clock):
        self.r, self.capacity, self.per_ms, self.clock = client, capacity, refill_per_second / 1000, clock
        self._take = client.register_script(TAKE)

    def allow(self, tenant: str, api_key: str, cost: int = 1) -> bool:
        return bool(self._take(keys=[f"rl:{{{tenant}}}:{api_key}"],
                               args=[self.capacity, self.per_ms, self.clock(), cost]))


# ---------------------------------------------------------------------------
# Leader election with fencing (§8.19). Leadership is a lease (SET NX PX); each new lease gets a strictly
# larger fencing token, which the leader passes with every write so a deposed leader's late writes can be
# refused downstream. Correctness still rests on PostgreSQL (unique index and CAS); this only avoids
# duplicate scheduling work.
#
# The fence counter has no TTL on purpose: it must never go backwards, and volatile-lru only evicts keys
# with a TTL. A FLUSHALL would reset it, which is why PostgreSQL, not the token, is the last line.
# ---------------------------------------------------------------------------
ACQUIRE = """
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return redis.call('INCR', KEYS[2])
end
return 0
"""

RENEW = """
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0
"""

RELEASE = """
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
"""


class Leader:
    def __init__(self, client, name: str):
        self.r, self.name = client, name
        self._acquire = client.register_script(ACQUIRE)
        self._renew = client.register_script(RENEW)
        self._release = client.register_script(RELEASE)

    def _keys(self):
        return [f"leader:{self.name}", f"fence:{self.name}"]

    def acquire(self, owner: str, lease_ms: int) -> int:
        """Returns a fencing token (> 0) if `owner` became leader, else 0."""
        return int(self._acquire(keys=self._keys(), args=[owner, lease_ms]))

    def renew(self, owner: str, lease_ms: int) -> bool:
        return bool(self._renew(keys=self._keys()[:1], args=[owner, lease_ms]))

    def release(self, owner: str) -> bool:
        return bool(self._release(keys=self._keys()[:1], args=[owner]))
