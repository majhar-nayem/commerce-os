import { describe, expect, it } from "vitest";
import { safeReturn } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { ROUTES } from "../../src/routes.js";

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
    const names = ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(new Set(names).size).toBe(names.length);
    for (const r of ROUTES) {
      expect(r.path).toMatch(/^\/v1\/[a-z0-9:_/-]+$/);
      expect(r.path).not.toMatch(/^\/v1\/(operator|authn)/);
    }
  });
});
