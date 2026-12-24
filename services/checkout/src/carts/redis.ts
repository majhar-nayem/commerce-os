// The self-hosted cart adapter (Part 08 §8.24.6), the TypeScript twin of db/nosql's RedisCarts: one hash
// per cart, every read-decide-write in one Lua script, which Redis runs atomically, so concurrent edits
// cannot interleave between the read and the write. Keys carry a {tenant} hash tag, so a merge's two
// carts and the customer index sit in one cluster slot.
//
// Fields: _v version, _n line count, _mid merchant, _cur currency, _c customer, _t token hash,
// _m merged into; l:<variant> quantity. custcarts:{tenant}:<customer> is a sorted set of the customer's
// carts by last change (the clock is the caller's: Redis scripts may not read the time in replicas).
// Every key has a TTL, refreshed on write.
import { createClient, type RedisClientType } from "redis";
import { ANON_TTL_MS, CartError, checkDelta, CUSTOMER_TTL_MS, MAX_LINES, MAX_QTY, type Cart, type CartErrorCode, type CartStore, type NewCart } from "./port.js";

const CREATE = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], '_v', 0, '_n', 0, '_mid', ARGV[1], '_cur', ARGV[2])
if ARGV[3] ~= '' then
  redis.call('HSET', KEYS[1], '_c', ARGV[3])
  redis.call('ZADD', KEYS[2], ARGV[5], ARGV[7])
  redis.call('PEXPIRE', KEYS[2], ARGV[6])
end
if ARGV[4] ~= '' then redis.call('HSET', KEYS[1], '_t', ARGV[4]) end
redis.call('PEXPIRE', KEYS[1], ARGV[6])
return 1
`;

const ADD = `
local k = KEYS[1]
local var, delta, ev = 'l:' .. ARGV[1], tonumber(ARGV[2]), ARGV[3]
local now, ttl, max_lines, max_qty, cart_id = ARGV[4], ARGV[5], tonumber(ARGV[6]), tonumber(ARGV[7]), ARGV[8]
if redis.call('EXISTS', k) == 0 then return {'cart_not_found'} end
if redis.call('HEXISTS', k, '_m') == 1 then return {'cart_closed'} end
local v = tonumber(redis.call('HGET', k, '_v'))
if ev ~= '' and tonumber(ev) ~= v then return {'version_mismatch', v} end
local seen = tonumber(redis.call('HGET', k, var))
local new = (seen or 0) + delta
if new < 0 or new > max_qty or (seen == nil and new == 0) then return {'quantity_out_of_range', seen or 0} end
local n = tonumber(redis.call('HGET', k, '_n'))
if seen == nil then
  if n >= max_lines then return {'cart_full', n} end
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
if redis.call('HEXISTS', k, '_c') == 1 then
  redis.call('ZADD', KEYS[2], now, cart_id)
  redis.call('PEXPIRE', KEYS[2], ttl)
end
return {'ok', v + 1}
`;

const MERGE = `
local a, c = KEYS[1], KEYS[2]
local max_lines, max_qty, into, ttl, now = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], ARGV[4], ARGV[5]
if redis.call('EXISTS', a) == 0 or redis.call('EXISTS', c) == 0 then return {'cart_not_found'} end
if redis.call('HEXISTS', a, '_m') == 1 or redis.call('HEXISTS', c, '_m') == 1 then return {'cart_closed'} end
if redis.call('HEXISTS', a, '_c') == 1 or redis.call('HGET', a, '_mid') ~= redis.call('HGET', c, '_mid')
   or redis.call('HGET', a, '_cur') ~= redis.call('HGET', c, '_cur') then return {'cart_mismatch'} end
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
if n > max_lines then return {'cart_full', n} end
if #adds > 0 then redis.call('HSET', c, unpack(adds)) end
local v = tonumber(redis.call('HGET', c, '_v')) + 1
redis.call('HSET', c, '_v', v, '_n', n)
redis.call('HSET', a, '_m', into, '_v', tonumber(redis.call('HGET', a, '_v')) + 1)
redis.call('PEXPIRE', c, ttl)
local cust = redis.call('HGET', c, '_c')
if cust then
  redis.call('ZADD', KEYS[3], now, into)
  redis.call('PEXPIRE', KEYS[3], ttl)
end
return {'ok', v}
`;

type Reply = string | number | null | Reply[];

const MESSAGES: Record<CartErrorCode, string> = {
  cart_exists: "the cart already exists",
  cart_not_found: "the cart does not exist",
  cart_closed: "the cart was merged into another",
  version_mismatch: "the cart changed meanwhile: reload it",
  quantity_out_of_range: `a line holds 1 to ${MAX_QTY}`,
  cart_full: `a cart holds at most ${MAX_LINES} lines`,
  cart_mismatch: "only an anonymous cart of the same merchant and currency merges",
};

function refusal(out: Reply[]): CartError {
  const code = String(out[0]) as CartErrorCode;
  return new CartError(code, MESSAGES[code] ?? "the cart change was refused", code === "version_mismatch" ? Number(out[1]) : undefined);
}

export class RedisCarts implements CartStore {
  private readonly shas = new Map<string, string>();

  private constructor(private readonly r: RedisClientType) {}

  static async connect(url: string, onError: (err: Error) => void): Promise<RedisCarts> {
    const r: RedisClientType = createClient({ url, socket: { connectTimeout: 5_000 } });
    r.on("error", onError);
    await r.connect();
    return new RedisCarts(r);
  }

  private static key(tenantID: string, cartID: string) {
    return `cart:{${tenantID}}:${cartID}`;
  }

  private static index(tenantID: string, customerID: string | null) {
    return `custcarts:{${tenantID}}:${customerID ?? "-"}`;
  }

  /** EVALSHA, loading the script on first use and again after a SCRIPT FLUSH or failover. */
  private async run(script: string, keys: string[], args: (string | number)[]): Promise<Reply> {
    const argv = args.map(String);
    for (let attempt = 0; attempt < 2; attempt++) {
      let sha = this.shas.get(script);
      if (sha === undefined) {
        sha = String(await this.r.sendCommand(["SCRIPT", "LOAD", script]));
        this.shas.set(script, sha);
      }
      try {
        return (await this.r.sendCommand(["EVALSHA", sha, String(keys.length), ...keys, ...argv])) as Reply;
      } catch (err) {
        if (attempt === 0 && String((err as Error).message).startsWith("NOSCRIPT")) {
          this.shas.delete(script);
          continue;
        }
        throw err;
      }
    }
    throw new Error("unreachable");
  }

  async create(tenantID: string, n: NewCart): Promise<Cart> {
    const ttl = n.customerID === null ? ANON_TTL_MS : CUSTOMER_TTL_MS;
    const out = await this.run(CREATE, [RedisCarts.key(tenantID, n.id), RedisCarts.index(tenantID, n.customerID)], [
      n.merchantID,
      n.currency,
      n.customerID ?? "",
      n.tokenHash ?? "",
      Date.now(),
      ttl,
      n.id,
    ]);
    if (Number(out) !== 1) {
      throw new CartError("cart_exists", MESSAGES.cart_exists);
    }
    return { ...n, version: 0, lines: new Map(), mergedInto: null };
  }

  async read(tenantID: string, cartID: string): Promise<Cart | null> {
    const h = await this.r.hGetAll(RedisCarts.key(tenantID, cartID));
    if (h._v === undefined || h._mid === undefined || h._cur === undefined) {
      return null;
    }
    const merged = h._m ?? null;
    const lines = new Map<string, number>();
    if (merged === null) {
      for (const [k, v] of Object.entries(h)) {
        if (k.startsWith("l:")) {
          lines.set(k.slice(2), Number(v));
        }
      }
    }
    return {
      id: cartID,
      merchantID: h._mid,
      currency: h._cur,
      version: Number(h._v),
      customerID: h._c ?? null,
      tokenHash: h._t ?? null,
      lines,
      mergedInto: merged,
    };
  }

  async add(tenantID: string, cartID: string, variantID: string, delta: number, expectedVersion?: number): Promise<number> {
    checkDelta(delta);
    const key = RedisCarts.key(tenantID, cartID);
    const customer = await this.r.hGet(key, "_c");
    const ttl = customer === null || customer === undefined ? ANON_TTL_MS : CUSTOMER_TTL_MS;
    const out = (await this.run(ADD, [key, RedisCarts.index(tenantID, customer ?? null)], [
      variantID,
      delta,
      expectedVersion === undefined ? "" : expectedVersion,
      Date.now(),
      ttl,
      MAX_LINES,
      MAX_QTY,
      cartID,
    ])) as Reply[];
    if (out[0] !== "ok") {
      throw refusal(out);
    }
    return Number(out[1]);
  }

  async current(tenantID: string, customerID: string): Promise<string | null> {
    // Newest first; a merged cart never enters the index (only customer carts do, and they are never merged away).
    const top = await this.r.zRange(RedisCarts.index(tenantID, customerID), 0, 0, { REV: true });
    return top[0] ?? null;
  }

  async merge(tenantID: string, anonID: string, intoID: string): Promise<number> {
    if (anonID === intoID) {
      throw new CartError("cart_mismatch", "a cart is not merged into itself");
    }
    const into = RedisCarts.key(tenantID, intoID);
    const customer = await this.r.hGet(into, "_c");
    const out = (await this.run(MERGE, [RedisCarts.key(tenantID, anonID), into, RedisCarts.index(tenantID, customer ?? null)], [
      MAX_LINES,
      MAX_QTY,
      intoID,
      CUSTOMER_TTL_MS,
      Date.now(),
    ])) as Reply[];
    if (out[0] !== "ok") {
      throw refusal(out);
    }
    return Number(out[1]);
  }

  async ping(): Promise<void> {
    await this.r.ping();
  }

  async close(): Promise<void> {
    await this.r.close();
  }
}
