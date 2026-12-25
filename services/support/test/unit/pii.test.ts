import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig, parseKeys } from "../../src/config.js";
import { emailHash, open, readTicketToken, seal, ticketToken } from "../../src/pii.js";

const T = "0190f3a2-0000-7000-8000-00000000000a";
const T2 = "0190f3a2-0000-7000-8000-00000000000b";
const ID = "0190f3a2-0000-7000-8000-0000000000e1";
const OLD = { ref: "test/1", key: randomBytes(32) };
const NEW = { ref: "test/2", key: randomBytes(32) };

describe("sealed text", () => {
  it("opens with the key it names, also after a rotation", () => {
    const s = seal([OLD], T, "body", ID, "hello আমার");
    expect(open([NEW, OLD], s.keyRef, T, "body", ID, s.sealed)).toBe("hello আমার");
    expect(() => open([NEW], s.keyRef, T, "body", ID, s.sealed)).toThrow(/not configured/);
  });

  it("opens only as its own field of its own row in its own tenant", () => {
    const { keyRef, sealed } = seal([OLD], T, "body", ID, "x");
    expect(() => open([OLD], keyRef, T2, "body", ID, sealed)).toThrow();
    expect(() => open([OLD], keyRef, T, "subject", ID, sealed)).toThrow();
    expect(() => open([OLD], keyRef, T, "body", T2, sealed)).toThrow();
    const altered = Buffer.from(sealed);
    altered[altered.length - 20] = (altered[altered.length - 20] as number) ^ 1;
    expect(() => open([OLD], keyRef, T, "body", ID, altered)).toThrow();
  });
});

describe("lookups and tokens", () => {
  it("hashes an address alike however it is written, and differently per tenant", () => {
    const k = randomBytes(32);
    expect(emailHash(k, T, " Alice@Example.test ")).toEqual(emailHash(k, T, "alice@example.test"));
    expect(emailHash(k, T, "alice@example.test")).not.toEqual(emailHash(k, T2, "alice@example.test"));
  });

  it("names a ticket only to its tenant and for its purpose", () => {
    const k = randomBytes(32);
    const token = ticketToken(k, "reply", T, ID);
    expect(token).toMatch(/^[a-z2-7]{42}$/);
    expect(readTicketToken(k, "reply", T, token)).toBe(ID);
    expect(readTicketToken(k, "csat", T, token)).toBeUndefined();
    expect(readTicketToken(k, "reply", T2, token)).toBeUndefined();
    expect(readTicketToken(randomBytes(32), "reply", T, token)).toBeUndefined();
    expect(readTicketToken(k, "reply", T, `${token.slice(0, 41)}${token.endsWith("a") ? "b" : "a"}`)).toBeUndefined();
    expect(readTicketToken(k, "reply", T, "")).toBeUndefined();
  });
});

describe("configuration", () => {
  const env = () => ({
    SUPPORT_DATABASE_URL: "postgres://db/support",
    SUPPORT_MAINT_DATABASE_URL: "postgres://db/support",
    SUPPORT_GATEWAY_TOKEN: "g".repeat(32),
    SUPPORT_SERVICE_TOKEN: "s".repeat(32),
    SUPPORT_ORDERS_URL: "http://orders:8080",
    SUPPORT_ORDERS_TOKEN: "o".repeat(32),
    SUPPORT_PAYMENTS_URL: "http://payments:8080/",
    SUPPORT_PAYMENTS_TOKEN: "p".repeat(32),
    SUPPORT_PII_KEYS: `test/1=${randomBytes(32).toString("base64")}`,
    SUPPORT_LOOKUP_KEY: randomBytes(32).toString("hex"),
    SUPPORT_MAIL_DOMAIN: "Support.Example.test",
  });

  it("reads a complete one", () => {
    expect(loadConfig(env())).toMatchObject({ mode: "all", mailDomain: "support.example.test", payments: { url: "http://payments:8080" }, fulfilment: undefined, exceptions: undefined, sandboxMailSecret: undefined });
  });

  it("refuses what would be unsafe, without echoing it", () => {
    const refused = (over: Record<string, string>) => () => loadConfig({ ...env(), ...over });
    expect(refused({ SUPPORT_GATEWAY_TOKEN: "short" })).toThrow(/SUPPORT_GATEWAY_TOKEN/);
    expect(refused({ SUPPORT_SERVICE_TOKEN: "g".repeat(32) })).toThrow(/must differ/);
    expect(refused({ SUPPORT_INSECURE_NO_GATEWAY_TOKEN: "true" })).toThrow(/NODE_ENV/);
    expect(refused({ SUPPORT_ORDERS_URL: "http://user:secret@orders" })).toThrow(/without credentials/);
    expect(refused({ SUPPORT_LOOKUP_KEY: "ab".repeat(32) })).toThrow(/32 random bytes/);
    expect(refused({ SUPPORT_MAIL_PROVIDER: "ses" })).toThrow(/only sandbox/);
    expect(refused({ SUPPORT_MAIL_PORT: "8080" })).toThrow(/must differ/);
    expect(refused({ SUPPORT_SANDBOX_MAIL_SECRET: "short" })).toThrow(/32 characters/);
    expect(() => parseKeys("K", "a=x,a=y")).toThrow(/K/);
  });
});
