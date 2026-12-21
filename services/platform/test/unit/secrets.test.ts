import { describe, expect, it } from "vitest";
import { hmac, newApiKey, newInvitationToken, parseApiKey, sameDigest, sha256, tokenMatches } from "../../src/secrets.js";

const pepper = Buffer.alloc(32, 1);

describe("API keys", () => {
  it("are cos_<env>_<8 alnum>_<43 base64url>, stored as an HMAC of the secret part only", () => {
    const k = newApiKey("test", pepper);
    expect(k.prefix).toMatch(/^cos_test_[A-Za-z0-9]{8}$/);
    expect(k.key.startsWith(`${k.prefix}_`)).toBe(true);
    const parsed = parseApiKey(k.key);
    expect(parsed?.prefix).toBe(k.prefix);
    expect(sameDigest(hmac(pepper, parsed?.secret ?? ""), k.secretHash)).toBe(true);
    // The stored hash depends on the pepper: a database alone cannot test a guess.
    expect(sameDigest(hmac(Buffer.alloc(32, 2), parsed?.secret ?? ""), k.secretHash)).toBe(false);
    expect(k.secretHash.length).toBe(32);
  });

  it("are unique", () => {
    const keys = new Set(Array.from({ length: 200 }, () => newApiKey("live", pepper).key));
    expect(keys.size).toBe(200);
  });

  it.each([
    "cos_live_ABCDEFGH",
    "cos_live_ABCDEFG_" + "a".repeat(43),
    "cos_LIVE_ABCDEFGH_" + "a".repeat(43),
    "cos_live_ABCDEFGH_" + "a".repeat(42),
    "cos_live_ABCDEFGH_" + "a".repeat(43) + "x",
    "xos_live_ABCDEFGH_" + "a".repeat(43),
    "cos_live_ABCD+FGH_" + "a".repeat(43),
  ])("refuse a malformed key %#", (k) => expect(parseApiKey(k)).toBeUndefined());
});

describe("tokens", () => {
  it("invitation tokens are inv_ + 32 random bytes, stored as SHA-256", () => {
    const t = newInvitationToken();
    expect(t.token).toMatch(/^inv_[A-Za-z0-9_-]{43}$/);
    expect(t.hash.equals(sha256(t.token))).toBe(true);
  });

  it("tokenMatches is exact, and never matches an unset configured token", () => {
    expect(tokenMatches("a".repeat(32), "a".repeat(32))).toBe(true);
    expect(tokenMatches("a".repeat(31), "a".repeat(32))).toBe(false);
    expect(tokenMatches(undefined, "a".repeat(32))).toBe(false);
    expect(tokenMatches("", "")).toBe(false);
    expect(tokenMatches(undefined, "")).toBe(false);
  });

  it("sameDigest refuses different lengths instead of throwing", () => {
    expect(sameDigest(Buffer.alloc(32), Buffer.alloc(31))).toBe(false);
  });
});
