import { describe, expect, it } from "vitest";
import { covers, hasAny, rankOver, type Held } from "../../src/access.js";
import { CreateApiKey, CreateMerchant, Grant, UpdateTenant } from "../../src/schemas.js";
import { requireTimeZone, validTimeZone } from "../../src/model.js";

const M1 = "0190a1b2-0000-7000-8000-0000000000m1".replace("m1", "b1");
const M2 = "0190a1b2-0000-7000-8000-0000000000b2";

describe("scopes and ranks", () => {
  const held: Held[] = [
    { role: "viewer", merchantID: null, rank: 10 },
    { role: "admin", merchantID: M1, rank: 100 },
  ];

  it("a tenant-wide binding covers every merchant; a merchant binding only its own", () => {
    expect(covers(held[0] as Held, M2)).toBe(true);
    expect(covers(held[0] as Held, null)).toBe(true);
    expect(covers(held[1] as Held, M1)).toBe(true);
    expect(covers(held[1] as Held, M2)).toBe(false);
    expect(covers(held[1] as Held, null)).toBe(false);
  });

  it("rankOver is the highest rank held over the scope (INV-T-6)", () => {
    expect(rankOver(held, M1)).toBe(100);
    expect(rankOver(held, M2)).toBe(10);
    expect(rankOver(held, null)).toBe(10);
    expect(rankOver([], null)).toBe(0);
  });

  it("hasAny respects scope", () => {
    expect(hasAny(held, ["admin"], M1)).toBe(true);
    expect(hasAny(held, ["admin"], null)).toBe(false);
    expect(hasAny(held, ["admin", "viewer"], M2)).toBe(true);
  });
});

describe("request schemas", () => {
  it("are strict", () => {
    expect(Grant.safeParse({ principal_type: "user", principal_id: M1, role: "viewer", extra: 1 }).success).toBe(false);
  });

  it("take minor units as safe integers or digit strings, never floats", () => {
    expect(CreateMerchant.parse({ name: "A", timezone: "UTC", reporting_currency: "USD", approval_threshold_minor: "123456789012345678" }).approval_threshold_minor).toBe(
      123456789012345678n,
    );
    expect(CreateMerchant.parse({ name: "A", timezone: "UTC", reporting_currency: "USD" }).approval_threshold_minor).toBe(0n);
    expect(CreateMerchant.safeParse({ name: "A", timezone: "UTC", reporting_currency: "USD", approval_threshold_minor: 1.5 }).success).toBe(false);
    expect(CreateMerchant.safeParse({ name: "A", timezone: "UTC", reporting_currency: "USD", approval_threshold_minor: 2 ** 60 }).success).toBe(false);
    expect(CreateMerchant.safeParse({ name: "A", timezone: "UTC", reporting_currency: "USD", approval_threshold_minor: "-1" }).success).toBe(false);
    expect(CreateMerchant.safeParse({ name: "A", timezone: "UTC", reporting_currency: "usd" }).success).toBe(false);
  });

  it("require a version for updates", () => {
    expect(UpdateTenant.safeParse({ require_rule_approval: true }).success).toBe(false);
    expect(UpdateTenant.safeParse({ version: 1, tolerance_ceiling_bps: 10_001 }).success).toBe(false);
  });

  it("lower-case UUIDs", () => {
    expect(Grant.parse({ principal_type: "user", principal_id: M1.toUpperCase(), role: "viewer" }).principal_id).toBe(M1);
  });

  it("bound API key roles and expiry format", () => {
    expect(CreateApiKey.safeParse({ name: "k", roles: [] }).success).toBe(false);
    expect(CreateApiKey.safeParse({ name: "k", roles: [{ role: "integrator" }], expires_at: "tomorrow" }).success).toBe(false);
    expect(CreateApiKey.safeParse({ name: "k", roles: [{ role: "integrator" }], expires_at: "2027-01-01T00:00:00Z" }).success).toBe(true);
  });
});

describe("time zones", () => {
  it("accept IANA names and UTC", () => {
    expect(validTimeZone("Asia/Dhaka")).toBe(true);
    expect(validTimeZone("UTC")).toBe(true);
    expect(validTimeZone("Mars/Olympus")).toBe(false);
    expect(validTimeZone("+06:00")).toBe(false);
  });

  it("answer 422 with examples", () => {
    try {
      requireTimeZone("timezone", "GMT+6");
      expect.unreachable();
    } catch (err) {
      expect(err).toMatchObject({ status: 422, code: "invalid_timezone", extra: { examples: expect.arrayContaining(["UTC"]) } });
    }
  });
});
