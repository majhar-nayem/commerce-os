// The edge against a real Redis, a provider that signs real tokens, and services that say what they
// were sent (scripts/integration.sh).
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import { pino } from "pino";
import { createClient, type RedisClientType } from "redis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { Forwarder } from "../../src/forward.js";
import { SignIn } from "../../src/oidc.js";
import { Sessions } from "../../src/sessions.js";

const log = pino({ level: "silent" });
const TENANT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const PLATFORM_TOKEN = "platform-gateway-token-for-tests-0001";
const RECON_TOKEN = "recon-gateway-token-for-tests-0000001";

const listen = (s: Server): Promise<string> =>
  new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const text = async (req: IncomingMessage): Promise<string> => {
  let out = "";
  try {
    for await (const c of req) out += c;
  } catch {
    // the edge gave up on the request half way, as some tests want
  }
  return out;
};

/** An identity provider: signs everybody in as sub-1, rotates refresh tokens and counts renewals. */
class Provider {
  url = "";
  key!: CryptoKey;
  jwk!: JWK;
  codes = new Map<string, URLSearchParams>();
  refresh = "";
  renewals = 0;
  lifetime = 300;
  nonceOverride: string | undefined;
  renewal: "ok" | "refused" | "down" = "ok";
  readonly server = createServer((req, res) => void this.answer(req, res));

  async start(): Promise<void> {
    const pair = await generateKeyPair("RS256");
    this.key = pair.privateKey;
    this.jwk = { ...(await exportJWK(pair.publicKey)), kid: "k", alg: "RS256", use: "sig" };
    this.url = await listen(this.server);
  }

  private sign(claims: Record<string, unknown>): Promise<string> {
    return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setSubject("sub-1").setIssuer(this.url).setAudience("console").setIssuedAt().setExpirationTime("5m").sign(this.key);
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/.well-known/openid-configuration") {
      return void json(200, {
        issuer: this.url,
        authorization_endpoint: `${this.url}/authorize`,
        token_endpoint: `${this.url}/token`,
        jwks_uri: `${this.url}/jwks`,
        end_session_endpoint: `${this.url}/logout`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (req.url === "/jwks") {
      return void json(200, { keys: [this.jwk] });
    }
    const form = new URLSearchParams(await text(req));
    // The two halves are form-encoded before they are joined (RFC 6749 §2.3.1).
    const basic = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
    if (decodeURIComponent(basic) !== "console:client-secret") {
      return void json(401, { error: "invalid_client" });
    }
    if (form.get("grant_type") === "refresh_token") {
      this.renewals++;
      await new Promise((r) => setTimeout(r, 80)); // long enough for others to arrive meanwhile
      if (this.renewal === "down") {
        return void json(500, { error: "server_error" });
      }
      if (this.renewal === "refused" || form.get("refresh_token") !== this.refresh) {
        return void json(400, { error: "invalid_grant" });
      }
      return void json(200, await this.tokens());
    }
    const asked = this.codes.get(form.get("code") ?? "");
    this.codes.delete(form.get("code") ?? "");
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code_verifier") ?? ""))).toString("base64url");
    if (asked === undefined || digest !== asked.get("code_challenge")) {
      return void json(400, { error: "invalid_grant" });
    }
    return void json(200, { ...(await this.tokens()), id_token: await this.sign({ nonce: this.nonceOverride ?? asked.get("nonce") }) });
  }

  private async tokens(): Promise<object> {
    this.refresh = `refresh-${crypto.randomUUID()}`;
    return { access_token: `access-${crypto.randomUUID()}`, refresh_token: this.refresh, token_type: "Bearer", expires_in: this.lifetime };
  }

  /** What the person does on the provider's page: sign in and be sent back. */
  authorize(location: string): string {
    const q = new URL(location).searchParams;
    const code = crypto.randomUUID();
    this.codes.set(code, q);
    return `/auth/callback?code=${code}&state=${q.get("state")}`;
  }
}

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

const idp = new Provider();
let seen: Seen[] = [];
let authn: (req: IncomingMessage) => { status: number; body?: object } = () => ({ status: 204 });
let reconAnswer: (res: ServerResponse, seen: Seen) => void;
const platform = createServer(async (req, res) => {
  const body = await text(req);
  if (req.url === "/v1/authn") {
    const a = authn(req);
    if (a.status === 204) {
      return void res.writeHead(204, { "x-tenant-id": TENANT, "x-principal-type": "user", "x-principal-id": USER }).end();
    }
    return void res.writeHead(a.status, { "content-type": "application/problem+json" }).end(JSON.stringify(a.body));
  }
  seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
  res.writeHead(200, { "content-type": "application/json" }).end(`{"from":"platform"}`);
});
const recon = createServer(async (req, res) => {
  const s = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: await text(req) };
  seen.push(s);
  reconAnswer(res, s);
});

let redis: RedisClientType;
let app: Awaited<ReturnType<typeof buildApp>>;
const ORIGIN = "http://localhost:3000";

async function build(over: Record<string, string> = {}) {
  const cfg = loadConfig({
    EDGE_PUBLIC_URL: ORIGIN,
    EDGE_REDIS_URL: process.env.EDGE_TEST_REDIS_URL,
    EDGE_SESSION_KEY: "ab".repeat(32),
    EDGE_OIDC_ISSUER: idp.url,
    EDGE_OIDC_CLIENT_ID: "console",
    EDGE_OIDC_CLIENT_SECRET: "client-secret",
    EDGE_PLATFORM_URL: await address(platform),
    EDGE_PLATFORM_GATEWAY_TOKEN: PLATFORM_TOKEN,
    EDGE_RECON_URL: await address(recon),
    EDGE_RECON_GATEWAY_TOKEN: RECON_TOKEN,
    EDGE_EXCEPTIONS_URL: "http://127.0.0.1:1",
    EDGE_EXCEPTIONS_GATEWAY_TOKEN: RECON_TOKEN,
    ...over,
  });
  return buildApp({
    cfg,
    log,
    forwarder: new Forwarder(),
    sessions: new Sessions(redis, cfg.sessionKey, { idleMs: cfg.sessionIdleMs, maxMs: cfg.sessionMaxMs }),
    signIn: new SignIn(cfg.oidc, cfg.publicOrigin),
    ready: async () => undefined,
  });
}
const address = async (s: Server): Promise<string> => (s.listening ? `http://127.0.0.1:${(s.address() as AddressInfo).port}` : listen(s));

type Cookies = Record<string, string>;
const jar = (r: { cookies: { name: string; value: string }[] }): Cookies => Object.fromEntries(r.cookies.map((c) => [c.name, c.value]));

async function signIn(returnTo = "/"): Promise<{ cookies: Cookies; location: string; attempt: Cookies; callback: string }> {
  const start = await app.inject({ url: `/auth/sign-in?return_to=${encodeURIComponent(returnTo)}` });
  expect(start.statusCode, start.body).toBe(302);
  const callback = idp.authorize(String(start.headers.location));
  const back = await app.inject({ url: callback, cookies: jar(start) });
  return { cookies: jar(back), location: String(back.headers.location), attempt: jar(start), callback };
}

beforeAll(async () => {
  redis = createClient({ url: process.env.EDGE_TEST_REDIS_URL ?? "" }) as RedisClientType;
  await redis.connect();
  await idp.start();
  app = await build();
});
beforeEach(() => {
  seen = [];
  authn = () => ({ status: 204 });
  reconAnswer = (res) => res.writeHead(200, { "content-type": "application/json", "x-internal": "yes", "set-cookie": "a=b" }).end(`{"ok":true}`);
  Object.assign(idp, { lifetime: 300, renewal: "ok", nonceOverride: undefined, renewals: 0 });
});
afterAll(async () => {
  await app?.close();
  await redis?.close();
  for (const s of [platform, recon, idp.server]) s.close();
});

describe("signing in", () => {
  it("goes to the provider and back to where the person was", async () => {
    const s = await signIn("/exceptions?status=open");
    expect(s.location).toBe("/exceptions?status=open");
    const r = await app.inject({ url: "/api/v1/me", cookies: s.cookies });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ from: "platform" });
  });

  it("the cookie is out of reach of scripts, and names nothing by itself", async () => {
    const start = await app.inject({ url: "/auth/sign-in" });
    const back = await app.inject({ url: idp.authorize(String(start.headers.location)), cookies: jar(start) });
    const c = back.cookies.find((x) => x.name === "cos_session");
    expect(c).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/" });
    const keys = await redis.keys("edge:session:*");
    const stored = JSON.stringify([keys, ...(await Promise.all(keys.map((k) => redis.get(k))))]);
    expect(stored).not.toContain(c?.value);
    expect(stored).not.toContain("access-");
  });

  it("over https the cookies are Secure and bound to the host", async () => {
    const https = await build({ EDGE_PUBLIC_URL: "https://console.example.test" });
    const r = await https.inject({ url: "/auth/sign-in" });
    expect(r.cookies[0]).toMatchObject({ name: "__Host-cos_attempt", secure: true });
    expect(r.headers["strict-transport-security"]).toBeDefined();
    await https.close();
  });

  it("an answer is taken once, and only from the browser that asked", async () => {
    const start = await app.inject({ url: "/auth/sign-in" });
    const callback = idp.authorize(String(start.headers.location));
    // Somebody else's sign-in link: without the attempt cookie it signs nobody in.
    const stolen = await app.inject({ url: callback });
    expect(stolen.headers.location).toBe("/?sign_in=expired");
    expect(stolen.cookies).toEqual([]);
    const again = await app.inject({ url: callback, cookies: jar(start) });
    expect(again.headers.location).toBe("/?sign_in=expired");
    expect((await app.inject({ url: "/auth/callback?state=nope&code=x" })).headers.location).toBe("/?sign_in=expired");
  });

  it("two tabs may sign in at once", async () => {
    const one = await app.inject({ url: "/auth/sign-in?return_to=/one" });
    const two = await app.inject({ url: "/auth/sign-in?return_to=/two", cookies: jar(one) });
    expect((await app.inject({ url: idp.authorize(String(one.headers.location)), cookies: jar(two) })).headers.location).toBe("/one");
    expect((await app.inject({ url: idp.authorize(String(two.headers.location)), cookies: jar(two) })).headers.location).toBe("/two");
  });

  it("signing in again ends the session it replaces", async () => {
    const old = await signIn();
    const start = await app.inject({ url: "/auth/sign-in", cookies: old.cookies });
    await app.inject({ url: idp.authorize(String(start.headers.location)), cookies: { ...old.cookies, ...jar(start) } });
    expect((await app.inject({ url: "/api/v1/me", cookies: old.cookies })).statusCode).toBe(401);
  });

  it("a session copied over another in the store opens nothing", async () => {
    const before = new Set(await redis.keys("edge:session:*"));
    const one = await signIn();
    const mine = (await redis.keys("edge:session:*")).find((k) => !before.has(k)) as string;
    await signIn();
    const other = (await redis.keys("edge:session:*")).find((k) => !before.has(k) && k !== mine) as string;
    await redis.set(mine, (await redis.get(other)) as string, { expiration: { type: "PX", value: 60_000 } });
    expect((await app.inject({ url: "/api/v1/me", cookies: one.cookies })).statusCode).toBe(401);
  });

  it("an ID token made for another sign-in is refused", async () => {
    idp.nonceOverride = "another";
    const s = await signIn();
    expect(s.location).toBe("/?sign_in=failed");
    expect(s.cookies).toEqual({});
  });

  it("signing out ends the session everywhere and names the provider's page", async () => {
    const s = await signIn();
    expect((await app.inject({ method: "POST", url: "/auth/sign-out", cookies: s.cookies })).statusCode).toBe(403);
    const r = await app.inject({ method: "POST", url: "/auth/sign-out", cookies: s.cookies, headers: { origin: ORIGIN } });
    expect(r.json().sign_out_url).toContain(`${idp.url}/logout?`);
    // The old cookie, kept by somebody, is worth nothing.
    const after = await app.inject({ url: "/api/v1/me", cookies: s.cookies });
    expect(after.statusCode).toBe(401);
    expect(after.json().code).toBe("signed_out");
  });
});

describe("renewing", () => {
  it("many requests at once renew once", async () => {
    idp.lifetime = 1; // inside the early window: due at once
    const s = await signIn();
    idp.lifetime = 300;
    const all = await Promise.all(Array.from({ length: 12 }, () => app.inject({ url: "/api/v1/me", cookies: s.cookies })));
    expect(all.map((r) => r.statusCode)).toEqual(Array(12).fill(200));
    expect(idp.renewals).toBe(1);
  });

  it("a refusal signs the person out; an outage does not", async () => {
    idp.lifetime = 1;
    const s = await signIn();
    idp.renewal = "down";
    const down = await app.inject({ url: "/api/v1/me", cookies: s.cookies });
    expect([down.statusCode, down.json().code]).toEqual([503, "identity_provider_unavailable"]);
    idp.renewal = "refused";
    expect((await app.inject({ url: "/api/v1/me", cookies: s.cookies })).json().code).toBe("signed_out");
    idp.renewal = "ok";
    expect((await app.inject({ url: "/api/v1/me", cookies: s.cookies })).json().code).toBe("signed_out");
  });

  it("signing out while a renewal is under way stays signed out", async () => {
    idp.lifetime = 1;
    const s = await signIn();
    const slow = app.inject({ url: "/api/v1/me", cookies: s.cookies });
    while (idp.renewals === 0) await new Promise((r) => setTimeout(r, 5));
    await app.inject({ method: "POST", url: "/auth/sign-out", cookies: s.cookies, headers: { origin: ORIGIN } });
    expect((await slow).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/v1/me", cookies: s.cookies })).statusCode).toBe(401);
  });

  it("a session ends at its limit however busy it is", async () => {
    let now = Date.now();
    const sessions = new Sessions(redis, Buffer.alloc(32, 1), { idleMs: 3_600_000, maxMs: 7_200_000 }, () => now);
    const id = await sessions.create({ access: "a", refresh: null, id: null, expiresAt: now + 1e9 });
    const never = async () => undefined;
    now += 7_199_000;
    expect(await sessions.accessToken(id, never)).toBe("a");
    now += 2_000;
    await expect(sessions.accessToken(id, never)).rejects.toMatchObject({ code: "signed_out" });
  });
});

describe("forwarding", () => {
  const RUN = "33333333-3333-4333-8333-333333333333";

  it("says who the caller is itself, whatever the caller claims", async () => {
    const { cookies } = await signIn();
    const r = await app.inject({
      url: `/api/v1/runs/${RUN}/items?outcome=unmatched&limit=5`,
      cookies,
      headers: { "x-tenant-id": "forged", "x-principal-id": "forged", "x-principal-type": "api_key", "x-gateway-token": "forged", "x-client-ip": "6.6.6.6", "x-anything": "1" },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`/v1/runs/${RUN}/items?outcome=unmatched&limit=5`);
    const h = seen[0]?.headers ?? {};
    expect(h).toMatchObject({ "x-tenant-id": TENANT, "x-principal-id": USER, "x-principal-type": "user", "x-gateway-token": RECON_TOKEN, "x-client-ip": "127.0.0.1" });
    // Neither the cookie nor the access token travels on.
    expect([h.cookie, h.authorization, h["x-anything"]]).toEqual([undefined, undefined, undefined]);
    // Nor does anything internal come back.
    expect([r.headers["x-internal"], r.headers["set-cookie"]]).toEqual([undefined, undefined]);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["x-correlation-id"]).toBe(h["x-correlation-id"]);
  });

  it("a write needs the console's own origin, unless it carries its own credential", async () => {
    const { cookies } = await signIn();
    const post = (headers: Record<string, string>, c?: Cookies) =>
      app.inject({ method: "POST", url: `/api/v1/runs/${RUN}/cancel`, headers: { "content-type": "application/json", ...headers }, payload: `{"a":1}`, ...(c === undefined ? {} : { cookies: c }) });
    for (const h of [{}, { origin: "https://evil.test" }, { origin: "null" }] as Record<string, string>[]) {
      const r = await post(h, cookies);
      expect([r.statusCode, r.json().code]).toEqual([403, "cross_origin"]);
    }
    expect(seen).toEqual([]);
    expect((await post({ origin: ORIGIN }, cookies)).statusCode).toBe(200);
    expect(seen[0]).toMatchObject({ method: "POST", body: `{"a":1}` });
    let asked: string | undefined;
    authn = (req) => ((asked = req.headers.authorization), { status: 204 });
    expect((await post({ authorization: "Bearer cos_test_abc" })).statusCode).toBe(200);
    expect(asked).toBe("Bearer cos_test_abc");
  });

  it("passes on the tenant asked for and platform's refusal", async () => {
    const { cookies } = await signIn();
    authn = (req) => (req.headers["x-tenant-slug"] === "acme" ? { status: 204 } : { status: 401, body: { code: "tenant_required", tenants: ["acme", "globex"] } });
    const r = await app.inject({ url: "/api/v1/me", cookies });
    expect([r.statusCode, r.json().tenants]).toEqual([401, ["acme", "globex"]]);
    expect(seen).toEqual([]);
    expect((await app.inject({ url: "/api/v1/me", cookies, headers: { "x-tenant-slug": "acme" } })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/me", cookies, headers: { "x-tenant-slug": "a\u00e9" } })).statusCode).toBe(400);
  });

  it("without a credential, or when platform cannot say, nothing is forwarded", async () => {
    expect((await app.inject({ url: "/api/v1/scopes" })).json().code).toBe("signed_out");
    const { cookies } = await signIn();
    authn = () => ({ status: 500, body: {} });
    const r = await app.inject({ url: "/api/v1/scopes", cookies });
    expect([r.statusCode, r.json().code]).toEqual([503, "platform_unavailable"]);
    expect(seen).toEqual([]);
  });

  it("only listed routes exist, and an id cannot climb out of its place", async () => {
    const { cookies } = await signIn();
    for (const url of ["/api/v1/operator/tenants", "/api/v1/authn", "/api/healthz", "/api/v1/runs/..%2f..%2fv1%2foperator", "/api/v1/runs/%2e%2e", "/api/v1/runs/a%3Fb", "/api/v1/merchants/x/members/y"]) {
      expect((await app.inject({ url, cookies })).statusCode, url).toBe(404);
    }
    expect((await app.inject({ method: "PUT", url: "/api/v1/scopes", cookies, headers: { origin: ORIGIN } })).statusCode).toBe(404);
    expect(seen).toEqual([]);
  });

  it("accepting an invitation sends the token, as the person has no identity here yet", async () => {
    const { cookies } = await signIn();
    authn = () => ({ status: 401, body: { code: "unauthenticated" } });
    const r = await app.inject({ method: "POST", url: "/api/v1/invitations/accept", cookies, headers: { origin: ORIGIN, "content-type": "application/json" }, payload: `{"token":"t"}` });
    expect(r.statusCode, r.body).toBe(200);
    expect(seen[0]?.headers.authorization).toMatch(/^Bearer access-/);
    expect(seen[0]?.headers["x-tenant-id"]).toBeUndefined();
  });

  it("does not wait for the rest of a body it has already refused", async () => {
    const own = await build();
    const base = new URL(await own.listen({ host: "127.0.0.1", port: 0 }));
    const socket = connect(Number(base.port), base.hostname);
    let answer = "";
    socket.on("data", (d) => (answer += d));
    socket.write(`POST /api/v1/merchants HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\nabc`);
    await once(socket, "close", { signal: AbortSignal.timeout(5_000) });
    expect(answer).toMatch(/^HTTP\/1\.1 401/);
    await own.close();
  });

  it("limits a body, told or not told its length, but lets a file through", async () => {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const send = (path: string, body: Uint8Array | ReadableStream) =>
      fetch(base + path, { method: "POST", headers: { authorization: "Bearer cos_test_x", "content-type": "application/octet-stream" }, body, duplex: "half" } as RequestInit);
    const big = new Uint8Array((1 << 20) + 1);
    const stream = () => new ReadableStream({ start: (c) => (c.enqueue(big), c.close()) });
    expect((await send(`/api/v1/runs/${RUN}/cancel`, big)).status).toBe(413);
    expect((await send(`/api/v1/runs/${RUN}/cancel`, stream())).status).toBe(413);
    const upload = await build({ EDGE_INGESTION_URL: await address(recon), EDGE_INGESTION_GATEWAY_TOKEN: RECON_TOKEN });
    const at = await upload.listen({ host: "127.0.0.1", port: 0 });
    const file = Array.from({ length: 200_000 }, (_, i) => `row ${i}`).join("\n");
    const r = await fetch(`${at}/api/v1/imports`, { method: "POST", headers: { authorization: "Bearer cos_test_x" }, body: file });
    expect(r.status).toBe(200);
    expect(seen.find((s) => s.url === "/v1/imports")?.body === file).toBe(true);
    await upload.close();
  });

  it("tells a service that was never reached from one that may have done it", async () => {
    const auth = { authorization: "Bearer cos_test_x" };
    const id = `/api/v1/resolutions/${RUN}/approve`;
    const never = await app.inject({ method: "POST", url: id, headers: auth, payload: "{}" });
    expect([never.statusCode, never.json().code]).toEqual([503, "service_unavailable"]);
    reconAnswer = (res) => void res.socket?.destroy();
    const maybe = await app.inject({ method: "POST", url: `/api/v1/runs/${RUN}/cancel`, headers: auth, payload: "{}" });
    expect([maybe.statusCode, maybe.json().code]).toEqual([504, "outcome_unknown"]);
    const read = await app.inject({ url: `/api/v1/runs/${RUN}`, headers: auth });
    expect([read.statusCode, read.json().code]).toEqual([503, "service_unavailable"]);
    const missing = await app.inject({ url: "/api/v1/investigations", headers: auth });
    expect([missing.statusCode, missing.json().code]).toEqual([503, "not_configured"]);
  });

  it("stops asking the service when the caller has gone", async () => {
    let closed = false;
    reconAnswer = (res) => void res.once("close", () => (closed = true));
    const port = (app.server.address() as AddressInfo).port;
    const s = connect(port, "127.0.0.1", () => s.write(`GET /api/v1/runs/${RUN} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer cos_test_x\r\n\r\n`));
    await expect.poll(() => seen.length).toBe(1);
    s.destroy();
    await expect.poll(() => closed).toBe(true);
  });
});
