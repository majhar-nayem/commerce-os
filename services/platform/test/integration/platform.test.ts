// Integration tests against PostgreSQL 18 with the real migrations (scripts/integration.sh): tenant
// bootstrap, sign-in through a fake OIDC provider, the tenancy and people APIs with their invariants,
// API keys, and the audit chain end to end, including tampering.
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import pg from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newPool, type Pool } from "@commerceos/runtime";
import { appendAudit, decodeAudit, PartitionKeeper } from "../../src/audit.js";
import { Authenticator } from "../../src/authn.js";
import { loadConfig, type Config } from "../../src/config.js";
import { buildApi } from "../../src/http/app.js";
import { handleAuditRecord } from "../../src/writer.js";

const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    throw new Error(`${k} is required: run scripts/integration.sh`);
  }
  return v;
};

const GATEWAY = "gateway-token-for-integration-tests-0001";
const OPERATOR = "operator-token-for-integration-tests-0001";
const BOOTSTRAP = "bootstrap-token-for-integration-tests-001";
const ISSUER = "https://id.integration.test";
const AUDIENCE = "commerceos";
const log = pino({ level: "silent" });

let admin: pg.Pool; // superuser: inspects and tampers, bypassing RLS
let pool: Pool;
let cfg: Config;
let api: Awaited<ReturnType<typeof buildApi>>;
let signingKey: CryptoKey;
const partitions = new PartitionKeeper();

const EMAILS: Record<string, string> = { "owner-sub": "owner@acme.test", "ops-sub": "ops@acme.test" };

async function token(sub: string, over: { aud?: string; iss?: string; exp?: string; email?: string; verified?: boolean } = {}): Promise<string> {
  return new SignJWT({ email: over.email ?? EMAILS[sub] ?? `${sub}@example.test`, email_verified: over.verified ?? true })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setSubject(sub)
    .setIssuer(over.iss ?? ISSUER)
    .setAudience(over.aud ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(over.exp ?? "5m")
    .sign(signingKey);
}

interface Res {
  status: number;
  // biome-ignore lint: response bodies are inspected loosely in tests
  body: any;
  headers: Record<string, string | string[] | number | undefined>;
}

async function call(method: "GET" | "POST" | "PATCH", url: string, headers: Record<string, string>, payload?: object | string): Promise<Res> {
  const r = await api.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
  return { status: r.statusCode, body: r.body === "" ? undefined : JSON.parse(r.body), headers: r.headers };
}

const operator = (tok: string, body: object) => call("POST", "/v1/operator/tenants", { authorization: `Bearer ${tok}` }, body);
const accept = async (sub: string, invitation: string, over: Parameters<typeof token>[1] = {}) =>
  call("POST", "/v1/invitations/accept", { "x-gateway-token": GATEWAY, authorization: `Bearer ${await token(sub, over)}` }, { token: invitation });
const authn = (credential: string | undefined, extra: Record<string, string> = {}) =>
  call("GET", "/v1/authn", { "x-gateway-token": GATEWAY, ...(credential === undefined ? {} : { authorization: `Bearer ${credential}` }), ...extra });

/** Signs in through the edge flow: /v1/authn, then the identity headers it answered. */
async function signIn(credential: string, slug?: string): Promise<Record<string, string>> {
  const r = await authn(credential, slug === undefined ? {} : { "x-tenant-slug": slug });
  expect(r.status, JSON.stringify(r.body)).toBe(204);
  return {
    "x-gateway-token": GATEWAY,
    "x-tenant-id": String(r.headers["x-tenant-id"]),
    "x-principal-type": String(r.headers["x-principal-type"]),
    "x-principal-id": String(r.headers["x-principal-id"]),
  };
}

/** Feeds every unpublished audit request to the writer, as the relay and Kafka would. */
async function drainAudit(): Promise<number> {
  const rows = await admin.query<{ id: string; payload: Buffer }>(
    `SELECT id::text, payload FROM outbox_events WHERE topic = 'platform.audit.v1' AND published_at IS NULL ORDER BY id`,
  );
  for (const r of rows.rows) {
    await appendAudit(pool, decodeAudit(r.payload), partitions);
    await admin.query(`UPDATE outbox_events SET published_at = now() WHERE id = $1::uuid`, [r.id]);
  }
  return rows.rows.length;
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: env("PLATFORM_TEST_ADMIN_URL"), max: 2 });
  pool = newPool(env("PLATFORM_TEST_APP_URL"), 10, () => undefined);
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  signingKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  cfg = loadConfig({
    PLATFORM_DATABASE_URL: env("PLATFORM_TEST_APP_URL"),
    PLATFORM_MAINT_DATABASE_URL: env("PLATFORM_TEST_MAINT_URL"),
    PLATFORM_GATEWAY_TOKEN: GATEWAY,
    PLATFORM_OPERATOR_TOKEN: OPERATOR,
    PLATFORM_BOOTSTRAP_TOKEN: BOOTSTRAP,
    PLATFORM_API_KEY_PEPPER: "cd".repeat(32),
    PLATFORM_API_KEY_ENV: "test",
    PLATFORM_OIDC_ISSUER: ISSUER,
    PLATFORM_OIDC_AUDIENCE: AUDIENCE,
  });
  api = await buildApi({ pool, cfg, authn: new Authenticator(pool, cfg, createLocalJWKSet({ keys: [jwk] })), log, ready: async () => undefined });
});

afterAll(async () => {
  await api?.close();
  await pool?.end();
  await admin?.end();
});

// Shared state across the ordered scenarios below.
let acme: { tenantID: string; adminID: string; invitation: string };
let globex: { tenantID: string; invitation: string };
let adminH: Record<string, string>;
let merchantID: string;

describe("WF-02 tenant bootstrap", () => {
  it("refuses a missing or wrong operator token before reading the body", async () => {
    expect((await call("POST", "/v1/operator/tenants", {}, { slug: "x" })).status).toBe(401);
    expect((await operator("not-the-token-at-all-not-the-token", { slug: "x" })).status).toBe(401);
  });

  it("creates the first tenant with the bootstrap token, once", async () => {
    const body = { slug: "acme", name: "Acme", admin_email: "Owner@Acme.test", admin_display_name: "Owner" };
    // A direct caller's claimed client address is not recorded: only the edge's is trusted.
    const r = await call("POST", "/v1/operator/tenants", { authorization: `Bearer ${BOOTSTRAP}`, "x-client-ip": "203.0.113.7" }, body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.admin).toMatchObject({ email: "owner@acme.test", status: "invited" });
    expect(r.body.invitation.token).toMatch(/^inv_/);
    acme = { tenantID: r.body.tenant.id, adminID: r.body.admin.user_id, invitation: r.body.invitation.token };

    // Idempotent per slug: the same request returns the tenant, with no second invitation.
    const again = await operator(BOOTSTRAP, body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: false, tenant: { id: acme.tenantID }, invitation: null });

    // A different admin for the slug is a conflict, whoever asks.
    expect((await operator(OPERATOR, { ...body, admin_email: "other@acme.test" })).body.code).toBe("tenant_slug_conflict");

    // The bootstrap token is spent: a second tenant needs the operator token.
    const second = await operator(BOOTSTRAP, { slug: "globex", name: "Globex", admin_email: "owner@acme.test" });
    expect(second.status).toBe(403);
    expect(second.body.code).toBe("bootstrap_spent");
    const g = await operator(OPERATOR, { slug: "globex", name: "Globex", admin_email: "owner@acme.test" });
    expect(g.status).toBe(201);
    globex = { tenantID: g.body.tenant.id, invitation: g.body.invitation.token };
  });

  it("stores only the invitation's hash", async () => {
    const r = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM user_invitations WHERE token_hash = convert_to($1, 'UTF8')`, [acme.invitation]);
    expect(r.rows[0]?.n).toBe(0);
  });

  it("validates the body strictly", async () => {
    const r = await operator(OPERATOR, { slug: "Bad Slug", name: "x", admin_email: "a@b.test" });
    expect(r.status).toBe(400);
    expect(r.headers["content-type"]).toContain("application/problem+json");
    expect((await operator(OPERATOR, { slug: "ok-slug", name: "x", admin_email: "a@b.test", role: "admin" })).status).toBe(400);
  });
});

describe("sign-in", () => {
  it("an invited user cannot sign in before accepting", async () => {
    expect((await authn(await token("owner-sub"))).status).toBe(401);
  });

  it("accepting binds the OIDC identity once", async () => {
    expect((await accept("owner-sub", acme.invitation, { aud: "someone-else" })).status).toBe(401);
    // The token must carry the invited address, verified: a leaked invitation alone is not enough.
    expect((await accept("owner-sub", acme.invitation, { email: "mallory@evil.test" })).body.code).toBe("invitation_email_mismatch");
    expect((await accept("owner-sub", acme.invitation, { verified: false })).body.code).toBe("invitation_email_mismatch");
    const ok = await accept("owner-sub", acme.invitation);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toEqual({ tenant_id: acme.tenantID, user_id: acme.adminID, status: "active" });
    expect((await accept("owner-sub", acme.invitation)).body.code).toBe("invitation_used");
    expect((await accept("owner-sub", `inv_${"A".repeat(43)}`)).status).toBe(404);
  });

  it("the edge check answers the identity headers, and refuses anything else", async () => {
    adminH = await signIn(await token("owner-sub"));
    expect(adminH).toMatchObject({ "x-tenant-id": acme.tenantID, "x-principal-type": "user", "x-principal-id": acme.adminID });
    expect((await authn(undefined)).status).toBe(401);
    expect((await call("GET", "/v1/authn", { authorization: `Bearer ${await token("owner-sub")}` })).status).toBe(401);
    expect((await authn(await token("owner-sub", { iss: "https://evil.test" }))).status).toBe(401);
    expect((await authn(await token("owner-sub", { exp: "1 minute ago" }))).status).toBe(401);
    expect((await authn(await token("nobody"))).status).toBe(401);
  });

  it("one identity in two tenants names the tenant with X-Tenant-Slug", async () => {
    expect((await accept("owner-sub", globex.invitation)).status).toBe(200);
    const both = await authn(await token("owner-sub"));
    expect(both.status).toBe(401);
    expect(both.body).toMatchObject({ code: "tenant_required", tenants: ["acme", "globex"] });
    expect((await signIn(await token("owner-sub"), "globex"))["x-tenant-id"]).toBe(globex.tenantID);
    adminH = await signIn(await token("owner-sub"), "acme");
  });

  it("body errors are problems with their own codes", async () => {
    const json = { ...adminH, "content-type": "application/json" };
    const bad = await call("POST", "/v1/merchants", json, "{");
    expect([bad.status, bad.body.code]).toEqual([400, "invalid_json"]);
    const text = await call("POST", "/v1/merchants", { ...adminH, "content-type": "text/plain" }, "hello");
    expect([text.status, text.body.code]).toEqual([415, "unsupported_media_type"]);
    const big = await call("POST", "/v1/merchants", json, JSON.stringify({ name: "x".repeat(70 * 1024) }));
    expect([big.status, big.body.code]).toEqual([413, "body_too_large"]);
    // An empty body with the JSON content type is no body: an action route answers on its merits.
    const empty = await call("POST", "/v1/users/00000000-0000-7000-8000-0000000000ff/disable", json, "");
    expect([empty.status, empty.body.code]).toEqual([404, "not_found"]);
  });

  it("a route needs the gateway token and identity, and the route check cannot be sidestepped by encoding", async () => {
    expect((await call("GET", "/v1/merchants", {})).status).toBe(401);
    expect((await call("GET", "/%76%31/merchants", {})).status).toBe(401);
    expect((await call("GET", "/v1/no-such-route", {})).status).toBe(401);
    expect((await call("GET", "/v1/no-such-route", adminH)).status).toBe(404);
    expect((await call("GET", "/healthz", {})).status).toBe(204);
  });
});

describe("WF-03 merchants and accounts", () => {
  it("creates a merchant, refusing unknown time zones with examples", async () => {
    const bad = await call("POST", "/v1/merchants", adminH, { name: "Acme BD", timezone: "GMT+6", reporting_currency: "BDT" });
    expect(bad.status).toBe(422);
    expect(bad.body.examples).toContain("Asia/Dhaka");
    const noSuch = await call("POST", "/v1/merchants", adminH, { name: "Acme BD", timezone: "Asia/Dhaka", reporting_currency: "ABC" });
    expect([noSuch.status, noSuch.body.code]).toEqual([422, "invalid_currency"]);
    const r = await call("POST", "/v1/merchants", adminH, { name: "Acme BD", timezone: "Asia/Dhaka", reporting_currency: "BDT", approval_threshold_minor: "900000000000000000" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ approval_threshold_minor: "900000000000000000", version: 1 });
    merchantID = r.body.id;
  });

  it("updates with optimistic concurrency", async () => {
    expect((await call("PATCH", `/v1/merchants/${merchantID}`, adminH, { version: 9, name: "x" })).body.code).toBe("version_conflict");
    const r = await call("PATCH", `/v1/merchants/${merchantID}`, adminH, { version: 1, name: "Acme Bangladesh" });
    expect(r.body).toMatchObject({ name: "Acme Bangladesh", version: 2 });
  });

  it("registers a provider account once per tenant (INV-T-4), naming the existing one", async () => {
    const body = { provider: "sslcommerz", account_kind: "psp", external_account_id: "store-1", display_name: "SSL", currency: "BDT", settlement_tz: "Asia/Dhaka" };
    const r = await call("POST", `/v1/merchants/${merchantID}/accounts`, adminH, body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const dup = await call("POST", `/v1/merchants/${merchantID}/accounts`, adminH, body);
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ code: "account_exists", existing_account_id: r.body.id });
    const { settlement_tz: _, ...noTz } = body;
    expect((await call("POST", `/v1/merchants/${merchantID}/accounts`, adminH, { ...noTz, external_account_id: "store-2" })).status).toBe(422);
    const off = await call("POST", `/v1/accounts/${r.body.id}/disable`, adminH, { version: 1 });
    expect(off.body).toMatchObject({ status: "disabled", version: 2 });
  });

  it("emits replica events for every change", async () => {
    const r = await admin.query<{ event_type: string }>(
      `SELECT event_type FROM outbox_events WHERE tenant_id = $1::uuid AND topic = 'platform.tenancy.v1' ORDER BY id`,
      [acme.tenantID],
    );
    expect(r.rows.map((x) => x.event_type)).toEqual([
      "commerceos.platform.tenant.created.v1",
      "commerceos.platform.tenant.settings_changed.v1",
      "commerceos.platform.role_binding.changed.v1",
      "commerceos.platform.merchant.changed.v1",
      "commerceos.platform.merchant.changed.v1",
      "commerceos.platform.provider_account.changed.v1",
      "commerceos.platform.provider_account.changed.v1",
    ]);
  });

  it("another tenant sees none of it", async () => {
    const globexH = await signIn(await token("owner-sub"), "globex");
    expect((await call("GET", `/v1/merchants/${merchantID}`, globexH)).status).toBe(404);
    expect((await call("GET", "/v1/merchants", globexH)).body.merchants).toEqual([]);
    // Asserting a tenant the principal has no role in gets nothing either.
    expect((await call("GET", "/v1/tenant", { ...adminH, "x-principal-id": globex.tenantID })).status).toBe(403);
  });

  it("a merchant's shop is found by name, while it is open", async () => {
    const edge = { "x-gateway-token": adminH["x-gateway-token"] as string };
    const shop = (h: string) => call("GET", `/v1/shops/${h}`, edge);
    const set = async (body: object) => {
      const { version } = (await call("GET", `/v1/merchants/${merchantID}`, adminH)).body;
      return call("PATCH", `/v1/merchants/${merchantID}`, adminH, { version, ...body });
    };
    expect((await shop("acme-bd")).status).toBe(404);
    expect((await set({ shop_handle: "acme-bd" })).body.shop_handle).toBe("acme-bd");
    expect((await shop("acme-bd")).body).toEqual({ tenant_id: acme.tenantID, merchant_id: merchantID, handle: "acme-bd", name: "Acme Bangladesh", currency: "BDT" });
    // Another change leaves it, and only the edge may ask.
    expect((await set({ timezone: "Asia/Dhaka" })).body.shop_handle).toBe("acme-bd");
    expect((await call("GET", "/v1/shops/acme-bd", {})).status).toBe(401);
    // One namespace over all tenants.
    const globexH = await signIn(await token("owner-sub"), "globex");
    const taken = await call("POST", "/v1/merchants", globexH, { name: "Globex BD", timezone: "Asia/Dhaka", reporting_currency: "BDT", shop_handle: "acme-bd" });
    expect([taken.status, taken.body.code]).toEqual([409, "shop_handle_taken"]);
    expect((await set({ shop_handle: "Acme BD" })).status).toBe(400);
    await set({ status: "suspended" });
    expect((await shop("acme-bd")).status).toBe(404);
    await set({ status: "active" });
    expect((await shop("acme-bd")).status).toBe(200);
    expect((await set({ shop_handle: null })).body.shop_handle).toBeNull();
    expect((await shop("acme-bd")).status).toBe(404);
  });
});

describe("WF-04 people, roles and keys", () => {
  let userID: string;
  let userH: Record<string, string>;

  it("invites, activates and grants a merchant-scoped role", async () => {
    const r = await call("POST", "/v1/users", adminH, { email: "ops@acme.test", display_name: "Ops" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    userID = r.body.user.id;
    expect((await call("POST", "/v1/users", adminH, { email: "OPS@acme.test", display_name: "Ops" })).body.code).toBe("user_exists");
    expect((await accept("ops-sub", r.body.invitation.token)).status).toBe(200);
    userH = await signIn(await token("ops-sub"));
    const grant = { principal_type: "user", principal_id: userID, role: "admin", merchant_id: merchantID };
    const g = await call("POST", "/v1/role-bindings", adminH, grant);
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect((await call("POST", "/v1/role-bindings", adminH, grant)).body.code).toBe("already_granted");
  });

  it("a person reads who they are, without needing any role", async () => {
    const me = await call("GET", "/v1/me", userH);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body).toEqual({
      principal: { type: "user", id: userID, email: "ops@acme.test", display_name: "Ops" },
      tenant: { id: acme.tenantID, slug: "acme", name: expect.any(String) },
      roles: [{ role: "admin", merchant_id: merchantID }],
    });
    const r = await call("POST", "/v1/users", adminH, { email: "new@acme.test", display_name: "New" });
    expect((await accept("new-sub", r.body.invitation.token, { email: "new@acme.test" })).status).toBe(200);
    const newH = await signIn(await token("new-sub", { email: "new@acme.test" }));
    expect((await call("GET", "/v1/me", newH)).body.roles).toEqual([]);
    expect((await call("GET", `/v1/merchants/${merchantID}/members`, newH)).status).toBe(404);
  });

  it("lists who works on a merchant to the others who do, without their addresses", async () => {
    const r = await call("GET", `/v1/merchants/${merchantID}/members`, userH);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const byID = new Map(r.body.members.map((m: { id: string }) => [m.id, m]));
    // The tenant's admin covers every merchant; the invited person without a role covers none.
    expect([...byID.keys()].sort()).toEqual([acme.adminID, userID].sort());
    expect(byID.get(userID)).toEqual({ id: userID, display_name: "Ops", roles: ["admin"] });
    expect(JSON.stringify(r.body)).not.toContain("@");
  });

  it("a merchant admin cannot act tenant-wide or beyond their merchant (INV-T-6)", async () => {
    expect((await call("PATCH", "/v1/tenant", userH, { version: 1, require_rule_approval: true })).status).toBe(403);
    expect((await call("POST", "/v1/role-bindings", userH, { principal_type: "user", principal_id: userID, role: "viewer" })).status).toBe(403);
    // Within their merchant they may grant up to their own rank.
    const v = await call("POST", "/v1/role-bindings", userH, { principal_type: "user", principal_id: acme.adminID, role: "viewer", merchant_id: merchantID });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect((await call("GET", "/v1/merchants", userH)).body.merchants.map((m: { id: string }) => m.id)).toEqual([merchantID]);
    expect((await call("GET", "/v1/users", userH)).status).toBe(403);
    // The approval thresholds of their own merchant are not theirs to set.
    const m = (await call("GET", `/v1/merchants/${merchantID}`, userH)).body;
    expect((await call("PATCH", `/v1/merchants/${merchantID}`, userH, { version: m.version, approval_threshold_minor: "999999999999" })).status).toBe(403);
    // They see their merchant's bindings only.
    const listed = (await call("GET", "/v1/role-bindings", userH)).body.role_bindings;
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((b: { merchant_id: string | null }) => b.merchant_id === merchantID)).toBe(true);
  });

  it("a duplicate account under another merchant is not named to someone who cannot see it", async () => {
    const other = await call("POST", "/v1/merchants", adminH, { name: "Acme US", timezone: "America/New_York", reporting_currency: "USD" });
    const body = { provider: "stripe", account_kind: "psp", external_account_id: "acct_us", display_name: "Stripe", currency: "USD", settlement_tz: "UTC" };
    const theirs = await call("POST", `/v1/merchants/${other.body.id}/accounts`, adminH, body);
    expect(theirs.status).toBe(201);
    const dup = await call("POST", `/v1/merchants/${merchantID}/accounts`, userH, body);
    expect(dup.body).toMatchObject({ code: "account_exists", existing_account_id: null });
    expect((await call("POST", `/v1/merchants/${merchantID}/accounts`, adminH, body)).body.existing_account_id).toBe(theirs.body.id);
  });

  it("an invitation is withdrawn by disabling the invited user", async () => {
    const r = await call("POST", "/v1/users", adminH, { email: "late@acme.test", display_name: "Late" });
    const d = await call("POST", `/v1/users/${r.body.user.id}/disable`, adminH);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.status).toBe("disabled");
    expect((await accept("late-sub", r.body.invitation.token, { email: "late@acme.test" })).body.code).toBe("invitation_revoked");
  });

  it("an identity already bound in the tenant cannot accept another invitation, and the attempt is audited", async () => {
    const r = await call("POST", "/v1/users", adminH, { email: "dup@acme.test", display_name: "Dup" });
    expect((await accept("ops-sub", r.body.invitation.token, { email: "dup@acme.test" })).body.code).toBe("identity_already_bound");
  });

  it("API keys: shown once, stored as a hash, usable until revoked", async () => {
    const r = await call("POST", "/v1/api-keys", adminH, { name: "ci", roles: [{ role: "integrator", merchant_id: merchantID }] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.headers["cache-control"]).toBe("no-store");
    const key: string = r.body.key;
    expect(key).toMatch(/^cos_test_/);
    const keyH = await signIn(key);
    expect(keyH["x-principal-type"]).toBe("api_key");
    const listed = (await call("GET", "/v1/api-keys", adminH)).body.api_keys;
    expect(JSON.stringify(listed)).not.toContain(key.slice(-43));
    expect(listed[0]).not.toHaveProperty("secret_hash");
    // A key cannot mint a key above its own roles.
    expect((await call("POST", "/v1/api-keys", keyH, { name: "x", roles: [{ role: "admin", merchant_id: merchantID }] })).status).toBe(403);
    // A key manager cannot revoke a key ranked above them (INV-T-6).
    const strong = await call("POST", "/v1/api-keys", adminH, { name: "deploy", roles: [{ role: "admin", merchant_id: merchantID }] });
    expect((await call("POST", `/v1/api-keys/${strong.body.api_key.id}/revoke`, keyH)).status).toBe(403);
    expect((await call("POST", `/v1/api-keys/${strong.body.api_key.id}/revoke`, adminH)).status).toBe(200);
    // A wrong secret with a real prefix is refused.
    expect((await authn(`${key.slice(0, -43)}${"A".repeat(43)}`)).status).toBe(401);
    expect((await call("POST", `/v1/api-keys/${r.body.api_key.id}/revoke`, adminH)).status).toBe(200);
    expect((await authn(key)).status).toBe(401);
  });

  it("disabling a user revokes their roles and sign-in", async () => {
    const r = await call("POST", `/v1/users/${userID}/disable`, adminH);
    expect(r.body.status).toBe("disabled");
    expect((await authn(await token("ops-sub"))).status).toBe(401);
    expect((await call("GET", `/v1/role-bindings?principal_id=${userID}`, adminH)).body.role_bindings).toEqual([]);
  });

  it("the last tenant-wide admin cannot be removed (INV-T-5)", async () => {
    const r = await call("POST", `/v1/users/${acme.adminID}/disable`, adminH);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("last_admin");
    const bindings = await call("GET", `/v1/role-bindings?principal_id=${acme.adminID}&principal_type=user`, adminH);
    const own = bindings.body.role_bindings.find((b: { role: string; merchant_id: string | null }) => b.role === "admin" && b.merchant_id === null);
    expect((await call("POST", `/v1/role-bindings/${own.id}/revoke`, adminH)).body.code).toBe("last_admin");
  });
});

describe("WF-15 the audit chain", () => {
  it("records every action in order", async () => {
    expect(await drainAudit()).toBeGreaterThan(10);
    const r = await call("GET", "/v1/audit?limit=200", adminH);
    expect(r.status).toBe(200);
    const actions: string[] = r.body.entries.map((e: { action: string }) => e.action);
    for (const a of ["platform.tenant.created", "platform.role_binding.granted", "platform.api_key.revoked", "platform.user.identity_conflict", "platform.merchant.updated"]) {
      expect(actions).toContain(a);
    }
    const seqs: number[] = r.body.entries.map((e: { seq: string }) => Number(e.seq));
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));
    expect(Math.min(...seqs)).toBe(1);
    // No e-mail address in the chain.
    expect(JSON.stringify(r.body)).not.toContain("@acme.test");
    // The operator's claimed client address was not believed.
    const created = r.body.entries.find((e: { action: string }) => e.action === "platform.tenant.created");
    expect(created.client_ip).not.toBe("203.0.113.7");
  });

  it("filters and pages", async () => {
    const first = await call("GET", "/v1/audit?limit=2&action=platform.role_binding.granted", adminH);
    expect(first.body.entries).toHaveLength(2);
    const next = await call("GET", `/v1/audit?limit=2&action=platform.role_binding.granted&before_seq=${first.body.next_before_seq}`, adminH);
    expect(Number(next.body.entries[0].seq)).toBeLessThan(Number(first.body.entries[1].seq));
    expect((await call("GET", "/v1/audit?limit=0", adminH)).status).toBe(400);
    expect((await call("GET", "/v1/audit?colour=red", adminH)).status).toBe(400);
    expect((await call("GET", `/v1/audit?actor_id=${acme.adminID}`, adminH)).status).toBe(400);
    const mine = await call("GET", `/v1/audit?actor_type=user&actor_id=${acme.adminID}&limit=200`, adminH);
    expect(mine.body.entries.length).toBeGreaterThan(0);
    expect(mine.body.entries.every((e: { actor: { id: string } }) => e.actor.id === acme.adminID)).toBe(true);
    const own = await call("GET", "/v1/audit?service=platform&limit=200", adminH);
    expect(own.body.entries.length).toBeGreaterThan(0);
    expect((await call("GET", "/v1/audit?service=orders", adminH)).body.entries).toEqual([]);
  });

  it("a replayed request is appended once", async () => {
    const count = async () =>
      (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1::uuid`, [acme.tenantID])).rows[0]?.n;
    const before = await count();
    const row = await admin.query<{ payload: Buffer }>(`SELECT payload FROM outbox_events WHERE tenant_id = $1::uuid AND topic = 'platform.audit.v1' LIMIT 1`, [acme.tenantID]);
    expect(await appendAudit(pool, decodeAudit(row.rows[0]?.payload as Buffer), partitions)).toBe("duplicate");
    expect(await count()).toBe(before);
  });

  it("the writer skips requests that can never be recorded", async () => {
    const rec = { value: Buffer.from([1, 2, 3]), topic: "platform.audit.v1", partition: 0, offset: 1n };
    expect(await handleAuditRecord(pool, partitions, log, rec, new AbortController().signal)).toBe(true);
  });

  it("the app role cannot rewrite history", async () => {
    const c = await pool.connect();
    try {
      await c.query(`SELECT set_config('app.tenant_id', $1, false)`, [acme.tenantID]);
      await expect(c.query(`UPDATE audit_log SET actor_id = 'x' WHERE seq = 1`)).rejects.toThrow(/permission denied/);
      await expect(c.query(`DELETE FROM audit_log WHERE seq = 1`)).rejects.toThrow(/permission denied/);
    } finally {
      c.release();
    }
  });

  it("only tenant-wide admins read the audit log", async () => {
    const keyR = await call("POST", "/v1/api-keys", adminH, { name: "ro", roles: [{ role: "viewer" }] });
    const keyH = await signIn(keyR.body.key);
    expect((await call("GET", "/v1/audit", keyH)).status).toBe(403);
    expect((await call("GET", "/v1/audit/verify", keyH)).status).toBe(403);
  });

  it("verifies, and finds tampering, a truncated tail and a gap", async () => {
    await drainAudit();
    const ok = await call("GET", "/v1/audit/verify", adminH);
    expect(ok.body, JSON.stringify(ok.body)).toMatchObject({ ok: true, from_seq: "1" });
    expect(ok.body.verified).toBeGreaterThan(10);
    const last = Number(ok.body.last_seq);

    // A superuser (or a restored, edited backup) changes an entry: its hash no longer matches.
    await admin.query(`UPDATE audit_log SET details = '{"edited": true}' WHERE tenant_id = $1::uuid AND seq = 3`, [acme.tenantID]);
    expect((await call("GET", "/v1/audit/verify", adminH)).body).toMatchObject({ ok: false, break: { seq: "3", reason: "hash_mismatch" } });

    // Verification can resume past a known break.
    expect((await call("GET", "/v1/audit/verify?from_seq=4", adminH)).body.ok).toBe(true);

    // Deleting the tail is caught by the chain head.
    await admin.query(`DELETE FROM audit_log WHERE tenant_id = $1::uuid AND seq = $2`, [acme.tenantID, last]);
    expect((await call("GET", "/v1/audit/verify?from_seq=4", adminH)).body).toMatchObject({ ok: false, break: { reason: "head_mismatch" } });

    // Deleting from the middle is a gap.
    await admin.query(`DELETE FROM audit_log WHERE tenant_id = $1::uuid AND seq = 5`, [acme.tenantID]);
    expect((await call("GET", "/v1/audit/verify?from_seq=4", adminH)).body).toMatchObject({ ok: false, break: { seq: "6", reason: "gap" } });
  });
});
