// Unit tests for the parts of checkout that need no database: sealing personal data, guest access
// tokens, the downstream client's three outcomes and its breaker, configuration, the StartCheckout
// body, and the in-memory cart store (the contract the Redis store shares; the Redis store itself runs
// in the integration suite).
import { randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { MemoryCarts } from "../../src/carts/memory.js";
import { CartError, MAX_LINES } from "../../src/carts/port.js";
import { Breaker, Downstream } from "../../src/clients/http.js";
import { decodeKey, loadConfig, parseDuration, parseKeys } from "../../src/config.js";
import { accessToken, accessTokenMatches, open, seal } from "../../src/pii.js";
import { StartCheckout } from "../../src/schemas.js";

const T = "0193f000-0000-7000-8000-000000000001";
const C = "0193f000-0000-7000-8000-000000000002";
const key = () => randomBytes(32);

describe("pii sealing", () => {
  const keys = [
    { ref: "k2", key: key() },
    { ref: "k1", key: key() },
  ];

  it("opens what it sealed, with the current key", () => {
    const s = seal(keys, T, C, "contact", { email: "a@example.test" });
    expect(s.keyRef).toBe("k2");
    expect(open(keys, s.keyRef, T, C, "contact", s.sealed)).toEqual({ email: "a@example.test" });
  });

  it("opens data sealed before a rotation with the older key", () => {
    const old = seal(keys.slice(1), T, C, "contact", "x");
    expect(open(keys, old.keyRef, T, C, "contact", old.sealed)).toBe("x");
  });

  it("refuses another tenant, checkout or purpose, a tampered byte and a missing key", () => {
    const s = seal(keys, T, C, "gift_cards", [{ code: "GC-1" }]);
    expect(() => open(keys, s.keyRef, C, C, "gift_cards", s.sealed)).toThrow();
    expect(() => open(keys, s.keyRef, T, T, "gift_cards", s.sealed)).toThrow();
    expect(() => open(keys, s.keyRef, T, C, "contact", s.sealed)).toThrow();
    const bad = Buffer.from(s.sealed);
    bad[20] = (bad[20] ?? 0) ^ 1;
    expect(() => open(keys, s.keyRef, T, C, "gift_cards", bad)).toThrow();
    expect(() => open(keys, "k9", T, C, "gift_cards", s.sealed)).toThrow(/not configured/);
  });

  it("uses a fresh IV every time", () => {
    expect(seal(keys, T, C, "contact", "same").sealed.equals(seal(keys, T, C, "contact", "same").sealed)).toBe(false);
  });
});

describe("guest access tokens", () => {
  const k = key();
  it("match only their own tenant and checkout", () => {
    const t = accessToken(k, T, C);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(accessTokenMatches(k, T, C, t)).toBe(true);
    expect(accessTokenMatches(k, C, C, t)).toBe(false);
    expect(accessTokenMatches(key(), T, C, t)).toBe(false);
    expect(accessTokenMatches(k, T, C, null)).toBe(false);
    expect(accessTokenMatches(k, T, C, `${t}x`)).toBe(false);
  });
});

describe("the breaker", () => {
  it("opens after the threshold, lets one trial through after the cool-down, and closes on success", () => {
    let now = 0;
    const b = new Breaker(3, 1000, () => now);
    for (let i = 0; i < 3; i++) {
      expect(b.allow()).toBe(true);
      b.failure();
    }
    expect(b.open).toBe(true);
    expect(b.allow()).toBe(false);
    now = 1500;
    expect(b.allow()).toBe(true); // the trial
    expect(b.allow()).toBe(false); // only one
    b.failure();
    expect(b.allow()).toBe(false); // open again from now
    now = 3000;
    expect(b.allow()).toBe(true);
    b.success();
    expect(b.open).toBe(false);
    expect(b.allow()).toBe(true);
  });
});

describe("the downstream client", () => {
  let server: Server;
  let url = "";
  const answers: ((res: ServerResponse) => void)[] = [];
  const seen: Record<string, string | string[] | undefined>[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(req.headers);
      const a = answers.shift();
      if (a === undefined) {
        res.statusCode = 500;
        res.end();
        return;
      }
      a(res);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const json = (status: number, body: unknown) => (res: ServerResponse) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  };
  const schema = z.object({ id: z.string() });
  const ctx = { tenantID: T, correlationID: C };
  const client = (timeout = 300) => new Downstream("svc", { url, token: "t".repeat(32) }, timeout, new Breaker(100, 1000));

  it("returns ok for a 2xx it can read, with the caller's headers", async () => {
    answers.push(json(201, { id: "x" }));
    const r = await client().call(ctx, "POST", "/a", schema, { body: { a: 1 }, idempotencyKey: "k-1" });
    expect(r).toEqual({ kind: "ok", status: 201, body: { id: "x" } });
    expect(seen.at(-1)).toMatchObject({ authorization: `Bearer ${"t".repeat(32)}`, "x-tenant-id": T, "x-caller-service": "checkout", "idempotency-key": "k-1" });
  });

  it("treats a 2xx it cannot read as unknown, never as success", async () => {
    answers.push(json(200, { nope: true }));
    expect((await client().call(ctx, "GET", "/a", schema)).kind).toBe("unknown");
  });

  it("refuses definitely on 4xx with the problem's code, and hides credential failures behind one code", async () => {
    answers.push(json(409, { code: "out_of_stock", detail: "VA" }));
    expect(await client().call(ctx, "GET", "/a", schema)).toEqual({ kind: "refused", status: 409, code: "out_of_stock", detail: "VA" });
    answers.push(json(403, { code: "whatever" }));
    expect(await client().call(ctx, "GET", "/a", schema)).toMatchObject({ kind: "refused", code: "dependency_auth" });
    answers.push(json(422, { code: "Not A Code!" }));
    expect(await client().call(ctx, "GET", "/a", schema)).toMatchObject({ kind: "refused", code: "http_422" });
  });

  it("treats 5xx, 429 and a timeout as unknown", async () => {
    answers.push(json(503, {}));
    expect((await client().call(ctx, "GET", "/a", schema)).kind).toBe("unknown");
    answers.push(json(429, {}));
    expect((await client().call(ctx, "GET", "/a", schema)).kind).toBe("unknown");
    answers.push(() => undefined); // never answers
    expect(await client(150).call(ctx, "GET", "/a", schema)).toEqual({ kind: "unknown", reason: "svc: timed out" });
  });

  it("short-circuits while the breaker is open", async () => {
    const d = new Downstream("svc", { url, token: "" }, 300, new Breaker(1, 60_000));
    answers.push(json(500, {}));
    await d.call(ctx, "GET", "/a", schema);
    const before = seen.length;
    expect(await d.call(ctx, "GET", "/a", schema)).toEqual({ kind: "unknown", reason: "svc: circuit open" });
    expect(seen.length).toBe(before);
  });
});

describe("configuration", () => {
  const hex = () => randomBytes(32).toString("hex");
  const base = (): Record<string, string> => ({
    NODE_ENV: "production",
    CHECKOUT_DATABASE_URL: "postgres://a",
    CHECKOUT_MAINT_DATABASE_URL: "postgres://b",
    CHECKOUT_GATEWAY_TOKEN: "g".repeat(32),
    CHECKOUT_SERVICE_TOKEN: "s".repeat(32),
    CHECKOUT_REDIS_URL: "redis://r:6379",
    ...Object.fromEntries(
      ["PRICING", "INVENTORY", "PAYMENTS", "ORDERS"].flatMap((n) => [
        [`CHECKOUT_${n}_URL`, `http://${n.toLowerCase()}:8080`],
        [`CHECKOUT_${n}_TOKEN`, "d".repeat(32)],
      ]),
    ),
    CHECKOUT_PII_KEYS: `k1=${hex()}`,
    CHECKOUT_ACCESS_KEY: hex(),
  });

  it("loads a production configuration with safe defaults", () => {
    expect(loadConfig(base())).toMatchObject({ mode: "all", cartStore: "redis", checkoutTtlMs: 900_000, callTimeoutMs: 5_000, leaseMs: 30_000, httpHost: "0.0.0.0" });
  });

  it("refuses unsafe settings outside development", () => {
    expect(() => loadConfig({ ...base(), CHECKOUT_CART_STORE: "memory" })).toThrow(/memory/);
    expect(() => loadConfig({ ...base(), CHECKOUT_INSECURE_NO_GATEWAY_TOKEN: "true" })).toThrow(/NODE_ENV/);
    expect(() => loadConfig({ ...base(), CHECKOUT_SERVICE_TOKEN: "g".repeat(32) })).toThrow(/differ/);
    expect(() => loadConfig({ ...base(), CHECKOUT_GATEWAY_TOKEN: "short" })).toThrow(/32/);
    expect(() => loadConfig({ ...base(), CHECKOUT_LEASE: "10s" })).toThrow(/LEASE/);
    expect(() => loadConfig({ ...base(), CHECKOUT_TTL: "2m" })).toThrow(/TTL/);
    expect(() => loadConfig({ ...base(), CHECKOUT_PRICING_URL: "http://p/?x=1" })).toThrow(/PRICING_URL/);
    expect(() => loadConfig({ ...base(), CHECKOUT_PRICING_URL: "http://user:pw@p:8080" })).toThrow(/credentials/);
  });

  it("parses durations and keys strictly", () => {
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(() => parseDuration("5 minutes")).toThrow();
    expect(() => decodeKey("K", "a".repeat(64))).toThrow(/random/);
    expect(() => decodeKey("K", randomBytes(16).toString("hex"))).toThrow();
    expect(() => parseKeys("K", `a=${hex()},a=${hex()}`)).toThrow(/twice/);
    expect(parseKeys("K", `new=${hex()},old=${randomBytes(32).toString("base64")}`).map((k) => k.ref)).toEqual(["new", "old"]);
  });
});

describe("the StartCheckout body", () => {
  const ok = { cart_id: C, cart_version: 1, contact: { email: "a@example.test", name: "A" } };
  it("accepts the minimal body and turns gift-card amounts into bigints", () => {
    const b = StartCheckout.parse({ ...ok, gift_cards: [{ code: "GC-12", amount_minor: "500" }] });
    expect(b.gift_cards[0]?.amount_minor).toBe(500n);
    expect(b.codes).toEqual([]);
  });
  it("refuses unknown fields, a rate without a destination, a destination without an address, and a card twice", () => {
    expect(StartCheckout.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(StartCheckout.safeParse({ ...ok, shipping_rate_id: C }).success).toBe(false);
    expect(StartCheckout.safeParse({ ...ok, ship_to: { country: "AU" } }).success).toBe(false);
    const to = { ship_to: { country: "AU" }, contact: { ...ok.contact, address: { line1: "1 Test St", city: "Adelaide", country: "AU" } } };
    expect(StartCheckout.safeParse({ ...ok, ...to, fulfilment_method: "ship" }).success).toBe(true);
    expect(StartCheckout.safeParse({ ...ok, ...to, fulfilment_method: "pickup" }).success).toBe(false);
    expect(StartCheckout.safeParse({ ...ok, fulfilment_method: "pickup" }).success).toBe(true);
    expect(StartCheckout.safeParse({ ...ok, fulfilment_method: "ship" }).success).toBe(false);
    const g = { code: "GC-12", amount_minor: "1" };
    expect(StartCheckout.safeParse({ ...ok, gift_cards: [g, g] }).success).toBe(false);
    expect(StartCheckout.safeParse({ ...ok, gift_cards: [{ code: "GC-12", amount_minor: "0" }] }).success).toBe(false);
  });
});

describe("the memory cart store", () => {
  it("versions every change and refuses stale, out-of-range, duplicate and overfull writes", async () => {
    const s = new MemoryCarts();
    const c = await s.create(T, { id: C, merchantID: T, currency: "AUD", customerID: null, tokenHash: null });
    const v1 = await s.add(T, C, T, 2);
    expect(v1).toBe(c.version + 1);
    await expect(s.add(T, C, T, 1, c.version)).rejects.toMatchObject({ code: "version_mismatch", current: v1 });
    await expect(s.add(T, C, T, -3)).rejects.toBeInstanceOf(CartError);
    await expect(s.create(T, { id: C, merchantID: T, currency: "AUD", customerID: null, tokenHash: null })).rejects.toMatchObject({ code: "cart_exists" });
    for (let i = 0; i < MAX_LINES - 1; i++) {
      await s.add(T, C, `0193f000-0000-7000-9000-${String(i).padStart(12, "0")}`, 1);
    }
    await expect(s.add(T, C, "0193f000-0000-7000-8000-ffffffffffff", 1)).rejects.toMatchObject({ code: "cart_full" });
    expect(await s.read(C, C)).toBeNull(); // another tenant sees nothing
  });

  it("merges an anonymous cart into a customer's and closes it", async () => {
    const s = new MemoryCarts();
    const anon = "0193f000-0000-7000-8000-00000000000a";
    const mine = "0193f000-0000-7000-8000-00000000000b";
    await s.create(T, { id: anon, merchantID: T, currency: "AUD", customerID: null, tokenHash: "h" });
    await s.create(T, { id: mine, merchantID: T, currency: "AUD", customerID: C, tokenHash: null });
    await s.add(T, anon, T, 2);
    await s.add(T, mine, T, 1);
    await s.merge(T, anon, mine);
    expect((await s.read(T, mine))?.lines.get(T)).toBe(3);
    expect((await s.read(T, anon))?.mergedInto).toBe(mine);
    await expect(s.merge(T, mine, anon)).rejects.toBeInstanceOf(CartError);
  });
});
