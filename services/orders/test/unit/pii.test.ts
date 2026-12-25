import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig, parseKeys } from "../../src/config.js";
import { open, seal } from "../../src/pii.js";

const T = "0190f3a2-0000-7000-8000-00000000000a";
const O = "0190f3a2-0000-7000-8000-0000000000a1";
const contact = { email: "shopper@example.test", name: "Test Shopper" };
const key = (ref: string) => ({ ref, key: randomBytes(32) });

describe("the sealed contact", () => {
  it("opens for its own tenant and order only", () => {
    const keys = [key("k/1")];
    const { keyRef, sealed } = seal(keys, T, O, contact);
    expect(sealed.includes(Buffer.from("shopper@example.test"))).toBe(false);
    expect(open(keys, keyRef, T, O, sealed)).toEqual(contact);
    expect(() => open(keys, keyRef, O, O, sealed)).toThrow();
    expect(() => open(keys, keyRef, T, T, sealed)).toThrow();
  });

  it("refuses a changed value and a missing key, and survives rotation", () => {
    const old = key("k/1");
    const { keyRef, sealed } = seal([old], T, O, contact);
    const bent = Buffer.from(sealed);
    bent[20] = (bent[20] ?? 0) ^ 1;
    expect(() => open([old], keyRef, T, O, bent)).toThrow();
    expect(() => open([key("k/2")], keyRef, T, O, sealed)).toThrow(/not configured/);
    expect(open([key("k/2"), old], keyRef, T, O, sealed)).toEqual(contact);
  });
});

describe("configuration", () => {
  const env = (over: Record<string, string | undefined> = {}) => ({
    ORDERS_DATABASE_URL: "postgres://a",
    ORDERS_MAINT_DATABASE_URL: "postgres://b",
    ORDERS_GATEWAY_TOKEN: "g".repeat(32),
    ORDERS_SERVICE_TOKEN: "s".repeat(32),
    ORDERS_PRICING_URL: "http://pricing:8080/",
    ORDERS_PRICING_TOKEN: "p".repeat(32),
    ORDERS_INVENTORY_URL: "http://inventory:8080",
    ORDERS_INVENTORY_TOKEN: "i".repeat(32),
    ORDERS_PAYMENTS_URL: "http://payments:8080",
    ORDERS_PAYMENTS_TOKEN: "y".repeat(32),
    ORDERS_PII_KEYS: `k/1=${randomBytes(32).toString("base64")}`,
    ...over,
  });

  it("loads, with a 30 day return window by default", () => {
    const c = loadConfig(env());
    expect(c.pricing.url).toBe("http://pricing:8080");
    expect(c.returnWindowMs).toBe(30 * 86_400_000);
  });

  it("refuses unsafe settings and never echoes a value", () => {
    expect(() => loadConfig(env({ ORDERS_SERVICE_TOKEN: "g".repeat(32) }))).toThrow(/must differ/);
    expect(() => loadConfig(env({ ORDERS_INSECURE_NO_GATEWAY_TOKEN: "true" }))).toThrow(/NODE_ENV/);
    expect(() => loadConfig(env({ ORDERS_PAYMENTS_URL: "http://user:secret@payments" }))).toThrow(/^(?!.*secret).*$/);
    expect(() => loadConfig(env({ ORDERS_PRICING_TOKEN: undefined }))).toThrow(/ORDERS_PRICING_TOKEN is required/);
    expect(() => parseKeys("K", `a=${"00".repeat(32)}`)).toThrow(/random/);
  });
});
