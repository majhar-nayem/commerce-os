import { describe, expect, it } from "vitest";
import { safeReturn } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { Limits, network, vouched } from "../../src/limits.js";
import { ROUTES } from "../../src/routes.js";
import { SHOP_ROUTES, Shops, type Shop } from "../../src/shops.js";

const env = {
  EDGE_PUBLIC_URL: "https://console.example.test",
  EDGE_REDIS_URL: "redis://redis",
  EDGE_SESSION_KEY: "ab".repeat(32),
  EDGE_OIDC_ISSUER: "https://id.example.test/realms/x/",
  EDGE_OIDC_CLIENT_ID: "console",
  EDGE_OIDC_CLIENT_SECRET: "s",
  EDGE_PLATFORM_URL: "http://platform:8080",
  EDGE_PLATFORM_GATEWAY_TOKEN: "p".repeat(32),
};

describe("configuration", () => {
  it("needs https, except on localhost", () => {
    expect(loadConfig(env).secureCookies).toBe(true);
    expect(loadConfig({ ...env, EDGE_PUBLIC_URL: "http://localhost:3000" }).secureCookies).toBe(false);
    expect(() => loadConfig({ ...env, EDGE_PUBLIC_URL: "http://console.example.test" })).toThrow(/https/);
    expect(() => loadConfig({ ...env, EDGE_PUBLIC_URL: "http://localhost.example.test" })).toThrow(/https/);
    expect(() => loadConfig({ ...env, EDGE_OIDC_ISSUER: "http://id.example.test" })).toThrow(/https/);
    expect(() => loadConfig({ ...env, EDGE_PUBLIC_URL: "https://console.example.test/app" })).toThrow(/origin/);
  });

  it("refuses a weak key or token, and never repeats a secret", () => {
    for (const bad of [{ EDGE_SESSION_KEY: "secret-key" }, { EDGE_PLATFORM_GATEWAY_TOKEN: "secret-token" }, { EDGE_PLATFORM_URL: "secret://user:pw@host" }]) {
      let message = "";
      try {
        loadConfig({ ...env, ...bad });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/^EDGE_/);
      expect(message).not.toContain("secret");
    }
  });

  it("a service without an address is left out; one with an address needs its token", () => {
    expect(loadConfig(env).upstreams).toEqual({});
    expect(() => loadConfig({ ...env, EDGE_RECON_URL: "http://recon:8080" })).toThrow("EDGE_RECON_GATEWAY_TOKEN is required");
  });
});

describe("where a sign-in returns to", () => {
  const origin = "https://console.example.test";
  it("is a path on this site", () => {
    expect(safeReturn("/exceptions/1?tab=x#y", origin)).toBe("/exceptions/1?tab=x#y");
  });
  it.each(["//evil.test", "/\\evil.test", "/\t/evil.test", "/\n//evil.test", "https://evil.test", "javascript:alert(1)", "/.//evil.test", "/auth/sign-in", "/api/v1/me", "", undefined, ["/a"]])(
    "%j goes home instead",
    (v) => {
      expect(safeReturn(v, origin)).toBe("/");
    },
  );
});

describe("the public route table", () => {
  it("lists each route once, and nothing internal", () => {
    const names = [...ROUTES, ...SHOP_ROUTES].map((r) => `${r.method} ${r.path}`);
    expect(new Set(names).size).toBe(names.length);
    for (const r of ROUTES) {
      expect(r.path).toMatch(/^\/v1\/[a-z0-9:_/-]+$/);
      expect(r.path).not.toMatch(/^\/v1\/(operator|authn|shops|storefront)/);
    }
    for (const r of SHOP_ROUTES) {
      expect(r.path).toMatch(/^\/v1\/storefront\//);
    }
  });
});

describe("shops", () => {
  it("are asked about again after a while, and only so many are remembered", async () => {
    let now = 0;
    const asked: string[] = [];
    const open: Shop = { tenantID: "t", merchantID: "m", handle: "one", name: "One", currency: "BDT" };
    const shops = new Shops({ shop: async (_p, h) => (asked.push(h), h === "one" ? open : null) }, { url: "", gatewayToken: "" }, () => now);
    await shops.of("one", "c");
    await expect(shops.of("two", "c")).rejects.toMatchObject({ status: 404 });
    now = 4_999;
    await expect(shops.of("two", "c")).rejects.toMatchObject({ status: 404 });
    expect(asked).toEqual(["one", "two"]);
    now = 5_001; // opened meanwhile, perhaps
    await expect(shops.of("two", "c")).rejects.toMatchObject({ status: 404 });
    now = 30_001; // closed meanwhile, perhaps
    await shops.of("one", "c");
    expect(asked).toEqual(["one", "two", "two", "one"]);
    for (let i = 0; i < 1_000; i++) await shops.of(`guess-${i}`, "c").catch(() => undefined);
    await shops.of("one", "c");
    expect(asked.filter((h) => h === "one")).toHaveLength(2); // made-up names push no shop out
    now = 60_002;
    await Promise.all([shops.of("one", "c"), shops.of("one", "c")]);
    expect(asked.filter((h) => h === "one")).toHaveLength(3); // asked once for both
  });
});

describe("what one shopper may do in a minute", () => {
  it("counts each address and kind apart, and starts again", () => {
    let now = 0;
    const l = new Limits({ starts: 2, asks: 3, signs: 1 }, () => now);
    for (let i = 0; i < 2; i++) l.take("starts", "203.0.113.7");
    expect(() => l.take("starts", "::ffff:203.0.113.7")).toThrow(expect.objectContaining({ status: 429 }));
    l.take("asks", "203.0.113.7");
    l.take("starts", "203.0.113.8");
    now = 60_000;
    l.take("starts", "203.0.113.7");
  });
  it("shoppers nobody names sign in from one allowance, and do the rest freely", () => {
    const l = new Limits({ starts: 1, asks: 1, signs: 1 }, () => 0);
    for (let i = 0; i < 10; i++) {
      l.take("signs", undefined);
      l.take("asks", undefined);
    }
    expect(() => l.take("signs", undefined)).toThrow(expect.objectContaining({ status: 429 }));
    l.take("signs", "203.0.113.7");
  });
  it("with more addresses than it remembers, the new ones share one allowance", () => {
    const l = new Limits({ starts: 2, asks: 2, signs: 1 }, () => 0, 1);
    for (const a of ["203.0.113.1", "203.0.113.2", "203.0.113.3", "203.0.113.1"]) l.take("starts", a);
    expect(() => l.take("starts", "203.0.113.4")).toThrow();
  });
  it.each([
    ["2001:db8:1:2::9", "2001:db8:1:2"],
    ["2001:0DB8:0001:0002:ffff:0:0:1", "2001:db8:1:2"],
    ["2001:db8::1", "2001:db8:0:0"],
    ["::1", "0:0:0:0"],
    ["fe80::1%eth0", "fe80:0:0:0"],
    ["::ffff:10.0.0.1", "10.0.0.1"],
  ])("%s counts as %s", (address, as) => expect(network(address)).toBe(as));
  it("only the token itself vouches", () => {
    expect([vouched("t".repeat(32), "t".repeat(32)), vouched("t".repeat(31), "t".repeat(32)), vouched("", ""), vouched(undefined, "t")]).toEqual([true, false, false, false]);
  });
});
