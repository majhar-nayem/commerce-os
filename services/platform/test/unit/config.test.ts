import { describe, expect, it } from "vitest";
import { loadConfig, parseDuration } from "../../src/config.js";

const base = {
  PLATFORM_DATABASE_URL: "postgres://app@db/platform",
  PLATFORM_MAINT_DATABASE_URL: "postgres://maint@db/platform",
  PLATFORM_GATEWAY_TOKEN: "g".repeat(32),
  PLATFORM_API_KEY_PEPPER: "ab".repeat(32),
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.mode).toBe("all");
    expect(c.httpPort).toBe(8080);
    expect(c.apiKeyEnv).toBe("live");
    expect(c.invitationTtlMs).toBe(72 * 3_600_000);
    expect(c.apiKeyPepper.length).toBe(32);
    expect(c.oidc).toBeUndefined();
    expect(c.kafkaBrokers).toEqual([]);
    expect(c.bootstrapReenabled).toBe(false);
  });

  it("requires a strong gateway token unless insecure mode, which only development and test allow", () => {
    const { PLATFORM_GATEWAY_TOKEN: _, ...rest } = base;
    expect(() => loadConfig(rest)).toThrow("PLATFORM_GATEWAY_TOKEN is required");
    const insecure = { ...rest, PLATFORM_INSECURE_NO_GATEWAY_TOKEN: "true" };
    expect(loadConfig({ ...insecure, NODE_ENV: "development" }).gatewayToken).toBe("");
    expect(loadConfig({ ...insecure, NODE_ENV: "test" }).gatewayToken).toBe("");
    // Unset or misspelt is not development.
    for (const NODE_ENV of [undefined, "production", "prod"]) {
      expect(() => loadConfig({ ...insecure, NODE_ENV })).toThrow("needs NODE_ENV=development or test");
    }
    expect(() => loadConfig({ ...base, PLATFORM_GATEWAY_TOKEN: "short" })).toThrow("PLATFORM_GATEWAY_TOKEN must be at least 32");
    expect(() => loadConfig({ ...base, PLATFORM_OPERATOR_TOKEN: base.PLATFORM_GATEWAY_TOKEN })).toThrow("must differ");
  });

  it("refuses a short pepper or short tokens, naming the variable and not the value", () => {
    expect(() => loadConfig({ ...base, PLATFORM_API_KEY_PEPPER: "abcd" })).toThrow(/^PLATFORM_API_KEY_PEPPER must be at least 32/);
    expect(() => loadConfig({ ...base, PLATFORM_OPERATOR_TOKEN: "short-secret" })).toThrow(/^PLATFORM_OPERATOR_TOKEN must be/);
    expect(() => loadConfig({ ...base, PLATFORM_BOOTSTRAP_TOKEN: "hunter2" })).toThrow(expect.objectContaining({ message: expect.not.stringContaining("hunter2") }));
  });

  it("accepts a base64 pepper", () => {
    expect(loadConfig({ ...base, PLATFORM_API_KEY_PEPPER: Buffer.alloc(48, 7).toString("base64") }).apiKeyPepper.length).toBe(48);
  });

  it("derives the JWKS URL from the issuer and requires https in production", () => {
    const c = loadConfig({ ...base, PLATFORM_OIDC_ISSUER: "https://id.example.com/", PLATFORM_OIDC_AUDIENCE: "commerceos" });
    expect(c.oidc).toEqual({
      issuer: "https://id.example.com/",
      audience: "commerceos",
      jwksURL: "https://id.example.com/.well-known/jwks.json",
      invitationEmail: "required",
    });
    const oidc = { PLATFORM_OIDC_ISSUER: "https://id.example.com", PLATFORM_OIDC_AUDIENCE: "a" };
    expect(loadConfig({ ...base, ...oidc, PLATFORM_OIDC_INVITATION_EMAIL: "off" }).oidc?.invitationEmail).toBe("off");
    expect(() => loadConfig({ ...base, ...oidc, PLATFORM_OIDC_INVITATION_EMAIL: "maybe" })).toThrow("PLATFORM_OIDC_INVITATION_EMAIL");
    expect(loadConfig({ ...base, PLATFORM_OIDC_ISSUER: "http://localhost:9000", PLATFORM_OIDC_AUDIENCE: "a" }).oidc?.issuer).toBe("http://localhost:9000");
    expect(() =>
      loadConfig({ ...base, NODE_ENV: "production", PLATFORM_OIDC_ISSUER: "http://id.example.com", PLATFORM_OIDC_AUDIENCE: "a" }),
    ).toThrow("must be an https URL");
    expect(() => loadConfig({ ...base, PLATFORM_OIDC_ISSUER: "https://id.example.com" })).toThrow("PLATFORM_OIDC_AUDIENCE is required");
  });

  it("shoppers' accounts need all of their secrets, or are off", () => {
    expect(loadConfig(base).customers).toBeUndefined();
    const on = { ...base, PLATFORM_CUSTOMER_KEYS: `k2=${"01".repeat(32)}, k1=${"02".repeat(32)}`, PLATFORM_CUSTOMER_LINK_KEY: "03".repeat(32), PLATFORM_DISPATCHER_TOKEN: "d".repeat(32) };
    expect(loadConfig(on).customers).toMatchObject({ keys: [{ ref: "k2" }, { ref: "k1" }], sessionTtlMs: 30 * 86_400_000, linkTtlMs: 1_800_000 });
    for (const [name, value] of [
      ["PLATFORM_CUSTOMER_KEYS", "k1=abcd"],
      ["PLATFORM_CUSTOMER_KEYS", `k1=${"01".repeat(32)},k1=${"02".repeat(32)}`],
      ["PLATFORM_CUSTOMER_LINK_KEY", ""],
      ["PLATFORM_DISPATCHER_TOKEN", ""],
      ["PLATFORM_DISPATCHER_TOKEN", base.PLATFORM_GATEWAY_TOKEN],
      ["PLATFORM_CUSTOMER_LINK_TTL", "2d"],
    ] as const) {
      expect(() => loadConfig({ ...on, [name]: value }), `${name}=${value}`).toThrow(name);
    }
  });

  it("validates mode, port and key environment", () => {
    expect(() => loadConfig({ ...base, PLATFORM_MODE: "worker" })).toThrow("PLATFORM_MODE");
    expect(() => loadConfig({ ...base, PLATFORM_HTTP_PORT: "70000" })).toThrow("PLATFORM_HTTP_PORT");
    expect(() => loadConfig({ ...base, PLATFORM_API_KEY_ENV: "Live_1" })).toThrow("PLATFORM_API_KEY_ENV");
    // A writer with nothing to consume would idle unnoticed.
    expect(() => loadConfig({ ...base, PLATFORM_MODE: "audit-writer" })).toThrow("PLATFORM_KAFKA_BROKERS is required");
    expect(loadConfig({ ...base, PLATFORM_MODE: "audit-writer", PLATFORM_KAFKA_BROKERS: "a:9092, b:9092," }).kafkaBrokers).toEqual(["a:9092", "b:9092"]);
  });
});

describe("parseDuration", () => {
  it.each([
    ["500ms", 500],
    ["60s", 60_000],
    ["30m", 1_800_000],
    ["72h", 259_200_000],
    ["3d", 259_200_000],
  ])("%s", (s, ms) => expect(parseDuration(s)).toBe(ms));

  it.each(["", "0s", "-1h", "1.5h", "1w", "h", "01h"])("refuses %j", (s) => expect(() => parseDuration(s)).toThrow("invalid duration"));
});
