// Shoppers' accounts against PostgreSQL 18 with the real migrations (scripts/integration.sh): links,
// sessions, attempts, what is sealed, and who may ask for what (WF-20).
import { fromBinary } from "@bufbuild/protobuf";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { CustomerLinkRequestedSchema, CustomerUpdatedSchema } from "@commerceos/contracts/platform/v1/customers";
import { newPool, type Pool } from "@commerceos/runtime";
import { createLocalJWKSet } from "jose";
import pg from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Authenticator } from "../../src/authn.js";
import { loadConfig } from "../../src/config.js";
import { buildApi } from "../../src/http/app.js";

const url = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    throw new Error(`${k} is required: run scripts/integration.sh`);
  }
  return v.replace(/\/platform$/, "/accounts");
};

const GATEWAY = "gateway-token-for-integration-tests-0001";
const DISPATCHER = "dispatcher-token-for-integration-tests-01";
const T1 = "0190a1b2-0000-7000-8000-00000000000a";
const T2 = "0190a1b2-0000-7000-8000-00000000000b";
const M1 = "0190a1b2-0000-7000-8000-0000000000a1"; // T1, on the web
const M2 = "0190a1b2-0000-7000-8000-0000000000a2"; // T1, on the web
const M3 = "0190a1b2-0000-7000-8000-0000000000a3"; // T1, without an address of its own
const M4 = "0190a1b2-0000-7000-8000-0000000000b1"; // T2
const PASSWORD = "a long enough phrase";

let admin: pg.Pool;
let pool: Pool;
let api: Awaited<ReturnType<typeof buildApi>>;

interface Res {
  status: number;
  // biome-ignore lint: response bodies are inspected loosely in tests
  body: any;
  headers: Record<string, unknown>;
}
async function call(method: "GET" | "POST", path: string, headers: Record<string, string>, payload?: object): Promise<Res> {
  const r = await api.inject({ method, url: path, headers, ...(payload === undefined ? {} : { payload }) });
  return { status: r.statusCode, body: r.body === "" ? undefined : JSON.parse(r.body), headers: r.headers };
}
const shop = (path: string, body: object, tenant = T1) => call("POST", `/v1/storefront/account${path}`, { "x-gateway-token": GATEWAY, "x-tenant-id": tenant }, body);
const whose = (token: string, merchant = M1, tenant = T1) => call("GET", `/v1/storefront/authn?merchant_id=${merchant}`, { "x-gateway-token": GATEWAY, "x-tenant-id": tenant, "x-customer-token": token });
const mine = (method: "GET" | "POST", customer: string, path = "", body?: object) =>
  call(method, `/v1/storefront/account${path}`, { "x-gateway-token": GATEWAY, "x-tenant-id": T1, "x-customer-id": customer }, body);

async function events(type: string) {
  const rows = await admin.query<{ topic: string; payload: Buffer }>(`SELECT topic, payload FROM outbox_events WHERE event_type = $1 ORDER BY id`, [`commerceos.platform.customer.${type}.v1`]);
  return rows.rows.map((r) => ({ topic: r.topic, raw: r.payload, env: fromBinary(EnvelopeSchema, r.payload) }));
}
const lastLink = async () => {
  const e = (await events("link_requested")).at(-1);
  if (e === undefined) throw new Error("no link was asked for");
  return { data: fromBinary(CustomerLinkRequestedSchema, e.env.data), env: e.env, topic: e.topic };
};
const letter = (id: string, tenant = T1, merchant = M1, token = DISPATCHER) => call("GET", `/internal/v1/customer-links/${id}`, { authorization: `Bearer ${token}`, "x-tenant-id": tenant, "x-merchant-id": merchant });
/** Asks for a link and opens the letter dispatcher would send. */
async function link(email: string, merchant = M1, tenant = T1): Promise<string> {
  expect((await shop("/links", { merchant_id: merchant, email }, tenant)).status).toBe(202);
  const l = await letter((await lastLink()).data.linkId, tenant, merchant);
  expect(l.status, JSON.stringify(l.body)).toBe(200);
  return new URL(l.body.url).searchParams.get("t") as string;
}
async function register(email: string, name = "Nadia Rahman"): Promise<{ token: string; id: string }> {
  const r = await shop("/links/use", { merchant_id: M1, link: await link(email), password: PASSWORD, name });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const w = await whose(r.body.token);
  expect(w.status).toBe(204);
  return { token: r.body.token, id: String(w.headers["x-customer-id"]) };
}
const address = { name: "Nadia Rahman", phone: "+880 1700-000000", line1: "12 Lake Road", line2: "Flat 3", city: "Dhaka", region: "", postal_code: "1212", country: "BD" };

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: url("PLATFORM_TEST_ADMIN_URL"), max: 2 });
  pool = newPool(url("PLATFORM_TEST_APP_URL"), 10, () => undefined);
  await admin.query(`INSERT INTO tenants (id, slug, name) VALUES ($1, 'acme', 'Acme'), ($2, 'globex', 'Globex')`, [T1, T2]);
  await admin.query(
    `INSERT INTO merchants (tenant_id, id, name, reporting_currency, timezone, shop_url) VALUES
       ($1, $3, 'Taant Ghar', 'BDT', 'Asia/Dhaka', 'https://taant.example.com'), ($1, $4, 'Other', 'BDT', 'Asia/Dhaka', 'http://localhost:3001'),
       ($1, $5, 'Offline', 'BDT', 'Asia/Dhaka', NULL), ($2, $6, 'Theirs', 'BDT', 'Asia/Dhaka', 'https://theirs.example.com')`,
    [T1, T2, M1, M2, M3, M4],
  );
  const cfg = loadConfig({
    PLATFORM_DATABASE_URL: url("PLATFORM_TEST_APP_URL"),
    PLATFORM_MAINT_DATABASE_URL: url("PLATFORM_TEST_MAINT_URL"),
    PLATFORM_GATEWAY_TOKEN: GATEWAY,
    PLATFORM_API_KEY_PEPPER: "cd".repeat(32),
    PLATFORM_CUSTOMER_KEYS: `k1=${"ab".repeat(32)}`,
    PLATFORM_CUSTOMER_LINK_KEY: "ef".repeat(32),
    PLATFORM_DISPATCHER_TOKEN: DISPATCHER,
  });
  api = await buildApi({ pool, cfg, authn: new Authenticator(pool, cfg, createLocalJWKSet({ keys: [] })), log: pino({ level: "silent" }), ready: async () => undefined });
});

afterAll(async () => {
  await api?.close();
  await pool?.end();
  await admin?.end();
});

describe("opening an account", () => {
  it("takes a link from the mail, once, and signs in", async () => {
    const token = await link("Nadia@Example.com");
    const l = await lastLink();
    expect(l.topic).toBe("platform.customers.v1");
    expect(l.data.purpose).toBe("register");
    expect(l.env.merchantId).toBe(M1);
    expect((await shop("/links/look", { merchant_id: M1, link: token })).body).toEqual({ email: "nadia@example.com", purpose: "register" });

    // Without a name nothing happens, and the link is still good.
    const nameless = await shop("/links/use", { merchant_id: M1, link: token, password: PASSWORD });
    expect(nameless.body.code).toBe("name_required");
    expect((await shop("/links/use", { merchant_id: M1, link: token, password: "Nadia@example.com", name: "N" })).body.code).toBe("password_is_email");

    const r = await shop("/links/use", { merchant_id: M1, link: token, password: PASSWORD, name: "Nadia Rahman" });
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.body.token).toMatch(/^cst_/);
    const id = String((await whose(r.body.token)).headers["x-customer-id"]);
    expect((await mine("GET", id)).body).toMatchObject({ email: "nadia@example.com", name: "Nadia Rahman", phone: "", addresses: [] });

    for (const path of ["/links/use", "/links/look"]) {
      const again = await shop(path, { merchant_id: M1, link: token, ...(path === "/links/use" ? { password: PASSWORD, name: "x" } : {}) });
      expect([again.status, again.body.code]).toEqual([410, "link_over"]);
    }
    expect((await letter(l.data.linkId)).status).toBe(410);
    expect(await events("registered")).toHaveLength(1);
  });

  it("two clicks at once open one account", async () => {
    const token = await link("twice@example.com");
    const all = await Promise.all([1, 2, 3].map(() => shop("/links/use", { merchant_id: M1, link: token, password: PASSWORD, name: "Two" })));
    expect(all.map((r) => r.status).sort()).toEqual([200, 410, 410]);
  });

  it("two links used at once open one account", async () => {
    await link("race@example.com");
    const oldest = (await lastLink()).data.linkId;
    const [a, b] = [await link("race@example.com"), await link("race@example.com")];
    // Neither gets past the oldest link before both are under way, so they always meet.
    const gate = await admin.connect();
    let all;
    try {
      await gate.query("BEGIN");
      await gate.query(`SELECT 1 FROM customer_links WHERE id = $1 FOR UPDATE`, [oldest]);
      const both = Promise.all([a, b].map((l) => shop("/links/use", { merchant_id: M1, link: l, password: PASSWORD, name: "Race" })));
      await vi.waitFor(async () => {
        const waiting = await admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect(waiting.rowCount).toBe(2);
      }, 10_000);
      await gate.query("COMMIT");
      all = await both;
    } finally {
      gate.release(true);
    }
    expect(all.map((r) => r.status).sort()).toEqual([200, 410]);
    expect((await admin.query(`SELECT 1 FROM customers WHERE email = 'race@example.com'`)).rowCount).toBe(1);
  });

  it("a link is good in its own shop and tenant only, and not once its time is over", async () => {
    const token = await link("bound@example.com");
    expect((await shop("/links/look", { merchant_id: M2, link: token })).status).toBe(410);
    expect((await shop("/links/look", { merchant_id: M4, link: token }, T2)).status).toBe(410);
    const id = (await lastLink()).data.linkId;
    expect((await letter(id, T1, M2)).status).toBe(410);
    expect((await letter(id, T2, M4)).status).toBe(410);
    await admin.query(`UPDATE customer_links SET created_at = now() - interval '1 hour', expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    expect((await shop("/links/use", { merchant_id: M1, link: token, password: PASSWORD, name: "x" })).status).toBe(410);
    // The next one who asks takes it away.
    await link("tidy@example.com");
    expect((await admin.query(`SELECT 1 FROM customer_links WHERE id = $1`, [id])).rowCount).toBe(0);
  });

  it("says the same for an address with an account, and sends a disabled one nothing", async () => {
    const { id } = await register("known@example.com");
    const known = await shop("/links", { merchant_id: M1, email: "known@example.com" });
    const unknown = await shop("/links", { merchant_id: M1, email: "unknown@example.com" });
    expect([known.status, known.body]).toEqual([unknown.status, unknown.body]);
    await admin.query(`UPDATE customers SET status = 'disabled' WHERE id = $1`, [id]);
    const before = (await events("link_requested")).length;
    const disabled = await shop("/links", { merchant_id: M1, email: "known@example.com" });
    expect([disabled.status, disabled.body]).toEqual([known.status, known.body]);
    expect(await events("link_requested")).toHaveLength(before);
  });

  it("sends few links to one address, and none for a shop that is nowhere on the web", async () => {
    const ask = () => shop("/links", { merchant_id: M1, email: "flood@example.com" });
    const all = await Promise.all([ask(), ask(), ask(), ask(), ask()]);
    expect(all.map((r) => r.status).sort()).toEqual([202, 202, 202, 429, 429]);
    expect((await shop("/links", { merchant_id: M2, email: "flood@example.com" })).status).toBe(202); // another shop counts for itself
    expect((await shop("/links", { merchant_id: M3, email: "flood@example.com" })).body.code).toBe("accounts_unavailable");
    expect((await shop("/links", { merchant_id: M4, email: "flood@example.com" })).status).toBe(404); // another tenant's shop
    await admin.query(`UPDATE customer_attempts SET since = now() - interval '16 minutes'`);
    expect((await ask()).status).toBe(202);
  });
});

describe("signing in", () => {
  it("needs the right password, and says no more than that", async () => {
    const { id, token } = await register("signin@example.com");
    const ok = await shop("/sessions", { merchant_id: M1, email: "SignIn@example.com", password: PASSWORD });
    expect(ok.status).toBe(200);
    expect((await whose(ok.body.token)).headers["x-customer-id"]).toBe(id);
    expect((await whose(token)).status).toBe(204); // the other browser stays signed in
    const wrong = await shop("/sessions", { merchant_id: M1, email: "signin@example.com", password: "not this one" });
    const nobody = await shop("/sessions", { merchant_id: M1, email: "nobody@example.com", password: "not this one" });
    expect(wrong.status).toBe(401);
    expect({ ...wrong.body, correlation_id: "" }).toEqual({ ...nobody.body, correlation_id: "" });
    expect((await shop("/sessions", { merchant_id: M2, email: "signin@example.com", password: PASSWORD })).status).toBe(401);
    // The token is good in its own shop only.
    for (const [m, t] of [[M2, T1], [M4, T2]] as const) expect((await whose(ok.body.token, m, t)).status).toBe(401);
    for (const bad of ["", "cst_x", `cst_${"A".repeat(43)}`]) expect((await whose(bad)).status).toBe(401);
  });

  it("stops after ten tries, many at once included, whether or not there is an account", async () => {
    await register("guess@example.com");
    for (const email of ["guess@example.com", "never-was@example.com"]) {
      const all = await Promise.all(Array.from({ length: 14 }, () => shop("/sessions", { merchant_id: M1, email, password: "wrong wrong" })));
      expect(all.map((r) => r.status).filter((s) => s === 429), email).toHaveLength(4);
    }
    expect((await shop("/sessions", { merchant_id: M1, email: "guess@example.com", password: PASSWORD })).status).toBe(429);
    // Whoever reads the address's mail is not kept out by somebody else's guessing.
    expect((await shop("/links/use", { merchant_id: M1, link: await link("guess@example.com"), password: PASSWORD })).status).toBe(200);
    expect((await shop("/sessions", { merchant_id: M1, email: "guess@example.com", password: PASSWORD })).status).toBe(200);
  });

  it("ends when somebody signs out, is disabled, or the session's time is over", async () => {
    const { id } = await register("out@example.com");
    const session = async () => (await shop("/sessions", { merchant_id: M1, email: "out@example.com", password: PASSWORD })).body.token as string;
    const [a, b] = [await session(), await session()];
    for (const token of [a, a, "nonsense"]) expect((await shop("/sign-out", { merchant_id: M1, token })).status).toBe(200);
    expect([(await whose(a)).status, (await whose(b)).status]).toEqual([401, 204]);
    await admin.query(`UPDATE customer_sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE customer_id = $1`, [id]);
    expect((await whose(b)).status).toBe(401);
    const c = await session();
    await admin.query(`UPDATE customers SET status = 'disabled' WHERE id = $1`, [id]);
    expect((await whose(c)).status).toBe(401);
    expect((await mine("GET", id)).status).toBe(401);
    expect((await shop("/sessions", { merchant_id: M1, email: "out@example.com", password: PASSWORD })).status).toBe(401);
  });

  it("keeps twenty sessions at most", async () => {
    const { id, token } = await register("many@example.com");
    for (let i = 0; i < 20; i++) expect((await shop("/sessions", { merchant_id: M1, email: "many@example.com", password: PASSWORD })).status).toBe(200);
    expect((await admin.query(`SELECT 1 FROM customer_sessions WHERE customer_id = $1`, [id])).rowCount).toBe(20);
    expect((await whose(token)).status).toBe(401); // the oldest went
  });
});

describe("a password", () => {
  it("forgotten: the link sets a new one, keeps the rest, and ends every session", async () => {
    const { id, token } = await register("forgot@example.com", "Forgetful");
    await mine("POST", id, "/addresses", address);
    const l = await link("forgot@example.com");
    expect((await shop("/links/look", { merchant_id: M1, link: l })).body.purpose).toBe("reset");
    const other = await link("forgot@example.com");
    const r = await shop("/links/use", { merchant_id: M1, link: l, password: "another long phrase", name: "Somebody Else" });
    expect(r.status).toBe(200);
    expect((await whose(token)).status).toBe(401);
    expect((await whose(r.body.token)).headers["x-customer-id"]).toBe(id);
    expect((await shop("/links/use", { merchant_id: M1, link: other, password: PASSWORD })).status).toBe(410); // nor any other link
    const a = (await mine("GET", id)).body;
    expect([a.name, a.addresses.length]).toEqual(["Forgetful", 1]); // a reset does not rename anybody
    expect((await shop("/sessions", { merchant_id: M1, email: "forgot@example.com", password: PASSWORD })).status).toBe(401);
  });

  it("changed: only with the old one, which is counted like a sign-in", async () => {
    const { id, token } = await register("change@example.com");
    expect((await mine("POST", id, "/password", { current: "not this one", password: "another long phrase" })).body.code).toBe("wrong_credentials");
    const earlier = await link("change@example.com");
    const r = await mine("POST", id, "/password", { current: PASSWORD, password: "another long phrase" });
    expect((await shop("/links/look", { merchant_id: M1, link: earlier })).status).toBe(410); // asked for before: over
    expect(r.status).toBe(200);
    expect([(await whose(token)).status, (await whose(r.body.token)).status]).toEqual([401, 204]);
    const tries = await Promise.all(Array.from({ length: 12 }, () => mine("POST", id, "/password", { current: "guessing now", password: "another long phrase" })));
    expect(tries.filter((t) => t.status === 429)).toHaveLength(2);
  });
});

describe("what an account keeps", () => {
  it("is sealed: the database holds no name, phone, address, password or token as it is", async () => {
    const { id, token } = await register("sealed@example.com", "Unmistakable Name");
    await mine("POST", id, "/profile", { name: "Unmistakable Name", phone: "+8801999888777" });
    await mine("POST", id, "/addresses", { ...address, line1: "77 Recognisable Street" });
    const l = await link("sealed@example.com");
    const dump: string[] = [];
    for (const t of ["customers", "customer_addresses", "customer_data_keys", "customer_sessions", "customer_links", "customer_attempts", "outbox_events"]) {
      dump.push(...(await admin.query<{ r: string }>(`SELECT t::text AS r FROM ${t} t`)).rows.map((x) => x.r));
    }
    const all = dump.join("\n");
    const hex = (s: string) => Buffer.from(s).toString("hex");
    for (const secret of ["Unmistakable", "8801999888777", "Recognisable", PASSWORD, token, l.split(".")[1] as string]) {
      expect(all.includes(secret) || all.includes(hex(secret)), secret).toBe(false);
    }
    // CU-1: and no event holds the address either.
    const events_ = (await admin.query<{ r: string }>(`SELECT payload::text AS r FROM outbox_events`)).rows.map((x) => x.r).join("\n");
    expect(events_.includes(hex("sealed@example.com"))).toBe(false);
  });

  it("addresses: the first is the default, there is always one, and only one", async () => {
    const { id } = await register("addresses@example.com");
    const first = (await mine("POST", id, "/addresses", address)).body.addresses[0];
    expect(first).toEqual({ id: first.id, is_default: true, ...address });
    const two = (await mine("POST", id, "/addresses", { ...address, city: "Sylhet", is_default: true })).body.addresses;
    expect(two.map((a: { city: string; is_default: boolean }) => [a.city, a.is_default])).toEqual([["Sylhet", true], ["Dhaka", false]]);
    // Changing the default without saying so keeps it the default.
    const changed = (await mine("POST", id, `/addresses/${two[0].id}`, { ...address, city: "Khulna" })).body.addresses;
    expect(changed[0]).toMatchObject({ id: two[0].id, city: "Khulna", is_default: true });
    const left = (await mine("POST", id, `/addresses/${two[0].id}/remove`)).body.addresses;
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ id: first.id, is_default: true });
    expect((await mine("POST", id, `/addresses/${two[0].id}/remove`)).status).toBe(404);
    const e = (await events("updated")).at(-1);
    expect(fromBinary(CustomerUpdatedSchema, (e as NonNullable<typeof e>).env.data).fields).toEqual(["addresses"]);
  });

  it("nobody reaches another customer's address", async () => {
    const [a, b] = [await register("owner-a@example.com"), await register("owner-b@example.com")];
    const theirs = (await mine("POST", a.id, "/addresses", address)).body.addresses[0].id;
    expect((await mine("POST", b.id, `/addresses/${theirs}`, address)).status).toBe(404);
    expect((await mine("POST", b.id, `/addresses/${theirs}/remove`)).status).toBe(404);
    expect((await mine("GET", a.id)).body.addresses).toHaveLength(1);
    expect((await mine("POST", a.id, "/addresses/not-an-id", address)).status).toBe(404);
  });

  it("many added at once stay within twenty, with one default", async () => {
    const { id } = await register("lots@example.com");
    const all = await Promise.all(Array.from({ length: 23 }, () => mine("POST", id, "/addresses", { ...address, is_default: true })));
    expect(all.filter((r) => r.status === 200)).toHaveLength(20);
    expect(all.filter((r) => r.body.code === "too_many_addresses")).toHaveLength(3);
    expect((await mine("GET", id)).body.addresses.filter((a: { is_default: boolean }) => a.is_default)).toHaveLength(1);
  });
});

describe("who may ask", () => {
  it("nobody without the gateway's token, and a visitor has no account", async () => {
    expect((await call("GET", "/v1/storefront/account", { "x-tenant-id": T1 })).status).toBe(401);
    expect((await call("GET", "/v1/storefront/account", { "x-gateway-token": GATEWAY, "x-tenant-id": T1 })).body.code).toBe("sign_in_required");
    expect((await call("GET", "/v1/storefront/account", { "x-gateway-token": GATEWAY })).status).toBe(401);
  });

  it("only dispatcher reads a letter", async () => {
    await shop("/links", { merchant_id: M1, email: "letter@example.com" });
    const id = (await lastLink()).data.linkId;
    expect((await letter(id, T1, M1, GATEWAY)).status).toBe(401);
    expect((await call("GET", `/internal/v1/customer-links/${id}`, { "x-gateway-token": GATEWAY, "x-tenant-id": T1, "x-merchant-id": M1 })).status).toBe(401);
    const l = await letter(id);
    expect(l.body).toMatchObject({ email: "letter@example.com", shop_name: "Taant Ghar" });
    expect(l.body.url).toMatch(/^https:\/\/taant\.example\.com\/account\/link\?t=/);
    expect(l.headers["cache-control"]).toBe("no-store");
    expect((await letter("nonsense")).status).toBe(404);
  });
});
