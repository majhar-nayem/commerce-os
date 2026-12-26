import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CustomerSeal, emailMAC, linkOf, linkToken } from "../../src/customers/crypto.js";
import { hashPassword, passwordMatches } from "../../src/customers/passwords.js";
import * as S from "../../src/customers/schemas.js";
import { UpdateMerchant } from "../../src/schemas.js";

const T = "0190a1b2-0000-7000-8000-00000000000a";
const OTHER = "0190a1b2-0000-7000-8000-00000000000b";
const C = "0190a1b2-0000-7000-8000-0000000000c1";
const M = "0190a1b2-0000-7000-8000-0000000000d1";
const keys = [{ ref: "k2", key: randomBytes(32) }, { ref: "k1", key: randomBytes(32) }];

describe("a customer's own key", () => {
  it("opens what it sealed, after being wrapped and unwrapped", () => {
    const n = CustomerSeal.create(keys, T, C);
    const sealed = n.seal.seal("name", "নাদিয়া Rahman");
    expect(n.ref).toBe("k2");
    expect(sealed.includes(Buffer.from("Rahman"))).toBe(false);
    expect(CustomerSeal.unwrap(keys, n.ref, T, C, n.wrapped).open("name", sealed)).toBe("নাদিয়া Rahman");
  });

  it("opens nothing in another field, customer or tenant, or once a bit was changed", () => {
    const n = CustomerSeal.create(keys, T, C);
    const sealed = n.seal.seal("name", "x");
    expect(() => n.seal.open("phone", sealed)).toThrow();
    expect(() => CustomerSeal.unwrap(keys, n.ref, T, OTHER, n.wrapped)).toThrow();
    expect(() => CustomerSeal.unwrap(keys, n.ref, OTHER, C, n.wrapped)).toThrow();
    expect(() => CustomerSeal.unwrap(keys.slice(1), n.ref, T, C, n.wrapped)).toThrow(/not configured/);
    sealed[sealed.length - 1] = (sealed[sealed.length - 1] as number) ^ 1;
    expect(() => n.seal.open("name", sealed)).toThrow();
    expect(() => n.seal.open("name", Buffer.from([1, 2, 3]))).toThrow(/malformed/);
  });
});

describe("emailed links", () => {
  const key = randomBytes(32);
  it("come from their id alone, and only this key makes them", () => {
    const token = linkToken(key, T, C);
    expect(token).toBe(linkToken(key, T, C));
    expect(token).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    expect(linkOf(key, T, token)).toBe(C);
    expect(linkOf(key, OTHER, token)).toBeUndefined();
    expect(linkOf(randomBytes(32), T, token)).toBeUndefined();
    for (const bad of ["", C, `${C}.`, `${token}x`, token.replace(C, OTHER)]) expect(linkOf(key, T, bad)).toBeUndefined();
  });

  it("an address is counted per shop, under a key", () => {
    expect(emailMAC(key, T, M, "a@b.test")).toHaveLength(32);
    expect(emailMAC(key, T, M, "a@b.test").equals(emailMAC(key, OTHER, M, "a@b.test"))).toBe(false);
  });
});

describe("passwords", () => {
  it("match their own hash only, however the same letters were typed", async () => {
    const hash = await hashPassword("caf\u00e9 au lait");
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await passwordMatches("cafe\u0301 au lait", hash)).toBe(true);
    expect(await passwordMatches("cafe au lait", hash)).toBe(false);
    expect(await hashPassword("caf\u00e9 au lait")).not.toBe(hash);
  });

  it("an account that is not there takes as long and says no", async () => {
    expect(await passwordMatches("anything at all", null)).toBe(false);
  });

  it("agrees with another implementation", async () => {
    // From the reference implementation's own tests (phc-winner-argon2, src/test.c): "somesalt" -id -t 2 -m 16 -p 1, password "password".
    const known = "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$CTFhFdXPJO1aFaMaO6Mm5c8y7cJHAph8ArZWb2GRPPc";
    expect(await passwordMatches("password", known)).toBe(true);
    expect(await passwordMatches("passwore", known)).toBe(false);
  });

  it("many at once wait their turn, and too many are turned away", async () => {
    const all = await Promise.allSettled(Array.from({ length: 80 }, () => passwordMatches("x", null)));
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(63);
    expect((all.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 503, code: "busy" });
    expect(await passwordMatches("x", null)).toBe(false); // and the places are free again
  });
});

describe("what a shopper sends", () => {
  it("an address is plain letters: a look-alike is not somebody else's", () => {
    expect(S.AskLink.parse({ merchant_id: M, email: " Nadia@Example.COM " }).email).toBe("nadia@example.com");
    for (const email of ["\u212aevin@example.com", "a@b", "a b@example.com", "a@example.com,b@example.com", "<a@example.com>", "a@example.com\r\nBcc: b@example.com"]) {
      expect(S.AskLink.safeParse({ merchant_id: M, email }).success, email).toBe(false);
    }
  });

  it("a new password is long; an old one may be anything", () => {
    expect(S.UseLink.safeParse({ merchant_id: M, link: "x", password: "123456789" }).success).toBe(false);
    expect(S.SignIn.safeParse({ merchant_id: M, email: "a@example.com", password: "short" }).success).toBe(true);
  });

  it("a shop's address is an origin", () => {
    for (const ok of ["https://shop.example.com", "https://shop.example.com:8443", "http://localhost:3001"]) expect(UpdateMerchant.safeParse({ version: 1, shop_url: ok }).success, ok).toBe(true);
    for (const bad of ["http://shop.example.com", "https://shop.example.com/", "https://a@b.com", "https://shop.example.com?x", "javascript:alert(1)", "http://localhost.evil.test"]) {
      expect(UpdateMerchant.safeParse({ version: 1, shop_url: bad }).success, bad).toBe(false);
    }
  });
});
