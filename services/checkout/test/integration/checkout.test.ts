// Integration tests against PostgreSQL 18 with the real migrations and a real Redis
// (scripts/integration.sh), with pricing, inventory, payments and orders faked (fakes.ts). They drive
// saga S4 end to end through the HTTP API and the sweeper: the happy paths (card, gift card for the
// whole total, split), every compensation (stock, promotions, decline, abandon, expiry, payment
// mismatch, no order), the unknown outcomes (lost replies, timeouts) and their recovery, the lease,
// concurrency, access and tenant isolation, and carts. All data is synthetic.
import { randomBytes } from "node:crypto";
import { fromBinary } from "@bufbuild/protobuf";
import { CheckoutStepCompletedSchema } from "@commerceos/contracts/checkout/v1/events";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { newPool, type Pool } from "@commerceos/runtime";
import pg from "pg";
import { pino } from "pino";
import { v4 as uuidv4, v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryCarts } from "../../src/carts/memory.js";
import { RedisCarts } from "../../src/carts/redis.js";
import { services } from "../../src/clients/services.js";
import { loadConfig, type Config } from "../../src/config.js";
import { buildApi } from "../../src/http/app.js";
import { Checkouts } from "../../src/saga/saga.js";
import { Sweeper } from "../../src/saga/sweeper.js";
import { DOWNSTREAM_TOKEN, Fakes } from "./fakes.js";

const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    throw new Error(`${k} is required: run scripts/integration.sh`);
  }
  return v;
};

const GATEWAY = "gateway-token-for-integration-tests-0001";
const SERVICE = "service-token-for-integration-tests-0001";
const log = pino({ level: "silent" });

let admin: pg.Pool; // superuser: seeds the replica and inspects, bypassing RLS
let pool: Pool;
let maint: Pool;
let cfg: Config;
let fakes: Fakes;
let checkouts: Checkouts;
let sweeper: Sweeper;
let api: Awaited<ReturnType<typeof buildApi>>;

const T = uuidv7();
const T2 = uuidv7();
const M = uuidv7();
const M_SUSPENDED = uuidv7();
const ALICE = uuidv7();
const BOB = uuidv7();
const VA = uuidv7();
const VB = uuidv7();

interface Res {
  status: number;
  // biome-ignore lint: response bodies are inspected loosely in tests
  body: any;
}

type Who = { customer?: string; cart?: string; checkout?: string; tenant?: string };

async function call(method: "GET" | "POST", url: string, headers: Record<string, string>, payload?: object): Promise<Res> {
  const r = await api.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
  return { status: r.statusCode, body: r.body === "" ? undefined : JSON.parse(r.body) };
}

/** A shopper's headers: signed in as `customer`, or a guest with its tokens. */
const as = (who: Who = {}): Record<string, string> => ({
  "x-gateway-token": GATEWAY,
  "x-tenant-id": who.tenant ?? T,
  ...(who.customer === undefined ? {} : { "x-customer-id": who.customer }),
  ...(who.cart === undefined ? {} : { "x-cart-token": who.cart }),
  ...(who.checkout === undefined ? {} : { "x-checkout-token": who.checkout }),
});
const payments = (tenant = T, service = "payments") => ({ authorization: `Bearer ${SERVICE}`, "x-tenant-id": tenant, "x-caller-service": service });

const CONTACT = { email: "shopper@example.test", name: "Synthetic Shopper", address: { line1: "1 Test St", city: "Sydney", country: "AU" } };

async function cart(who: Who, lines: [string, number][] = [[VA, 2]], merchant = M): Promise<{ id: string; version: number; token?: string }> {
  const c = await call("POST", "/v1/storefront/carts", as(who), { merchant_id: merchant, currency: "AUD" });
  expect(c.status).toBe(201);
  const h = as({ ...who, ...(c.body.token === undefined ? {} : { cart: c.body.token }) });
  let version = c.body.version as number;
  for (const [v, q] of lines) {
    const r = await call("POST", `/v1/storefront/carts/${c.body.id}/lines`, h, { variant_id: v, delta: q });
    expect(r.status).toBe(200);
    version = r.body.version;
  }
  return { id: c.body.id, version, ...(c.body.token === undefined ? {} : { token: c.body.token }) };
}

/** A cart, then StartCheckout on it; `headers` are the shopper's from then on (with a guest's access token). */
async function start(who: Who, extra: object = {}, lines?: [string, number][]): Promise<{ res: Res; headers: Record<string, string> }> {
  const c = await cart(who, lines);
  const shopper = as({ ...who, ...(c.token === undefined ? {} : { cart: c.token }) });
  const res = await call("POST", "/v1/storefront/checkouts", { ...shopper, "idempotency-key": `it-${uuidv4()}` }, { cart_id: c.id, cart_version: c.version, contact: CONTACT, ...extra });
  if (res.body?.access_token !== undefined) {
    shopper["x-checkout-token"] = res.body.access_token;
  }
  return { res, headers: shopper };
}

const pay = (h: Record<string, string>, ck: { id: string; quote: { id: string } }) => call("POST", `/v1/storefront/checkouts/${ck.id}/pay`, h, { quote_id: ck.quote.id });
const returned = (h: Record<string, string>, id: string) => call("POST", `/v1/storefront/checkouts/${id}/payment-return`, h);
const authorise = (id: string, status = "authorised", amount?: bigint) => fakes.setIntent(fakes.intentFor(id)?.id as string, status, amount);

async function steps(id: string): Promise<Record<string, { state: string; attempts: number; error_code: string | null }>> {
  const r = await admin.query(`SELECT step, state, attempts, error_code FROM checkout_steps WHERE checkout_id = $1 ORDER BY step`, [id]);
  return Object.fromEntries(r.rows.map((s) => [s.step, { state: s.state, attempts: s.attempts, error_code: s.error_code }]));
}

async function status(id: string): Promise<{ status: string; failure_reason: string | null; order_id: string | null }> {
  const r = await admin.query(`SELECT status, failure_reason, order_id::text FROM checkouts WHERE id = $1`, [id]);
  return r.rows[0];
}

/** Per finished step, whether its event says that gift cards cover the total. */
async function covers(id: string): Promise<Record<string, boolean>> {
  const r = await admin.query<{ payload: Buffer }>(`SELECT payload FROM outbox_events WHERE partition_key = $1 AND event_type = 'commerceos.checkout.step_completed.v1'`, [id]);
  return Object.fromEntries(
    r.rows.map((x) => {
      const s = fromBinary(CheckoutStepCompletedSchema, fromBinary(EnvelopeSchema, x.payload).data);
      return [s.step, s.coversTotal];
    }),
  );
}

async function eventTypes(id: string): Promise<string[]> {
  const r = await admin.query(`SELECT event_type FROM outbox_events WHERE partition_key = $1 ORDER BY id`, [id]);
  return r.rows.map((x) => x.event_type as string);
}

/** Runs the sweeper until the checkout's status is `want`, or fails after `passes`. */
async function sweepUntil(id: string, want: string, passes = 12, pauseMs = 0): Promise<void> {
  for (let i = 0; i < passes; i++) {
    if (i > 0 && pauseMs > 0) {
      await new Promise((r) => setTimeout(r, pauseMs));
    }
    await sweeper.once();
    if ((await status(id)).status === want) {
      return;
    }
  }
  expect((await status(id)).status).toBe(want);
}

const ordersOf = (id: string) => [...fakes.orders.values()].filter((o) => o.checkout_id === id);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: env("CHECKOUT_TEST_ADMIN_URL"), max: 2 });
  pool = newPool(env("CHECKOUT_TEST_APP_URL"), 10, () => undefined);
  maint = newPool(env("CHECKOUT_TEST_MAINT_URL"), 4, () => undefined, "svc_maintenance");
  fakes = new Fakes();
  await fakes.start();
  const dep = (n: string) => ({ [`CHECKOUT_${n}_URL`]: `${fakes.url}/`, [`CHECKOUT_${n}_TOKEN`]: DOWNSTREAM_TOKEN });
  cfg = loadConfig({
    NODE_ENV: "test",
    CHECKOUT_DATABASE_URL: env("CHECKOUT_TEST_APP_URL"),
    CHECKOUT_MAINT_DATABASE_URL: env("CHECKOUT_TEST_MAINT_URL"),
    CHECKOUT_GATEWAY_TOKEN: GATEWAY,
    CHECKOUT_SERVICE_TOKEN: SERVICE,
    CHECKOUT_CART_STORE: "memory",
    ...dep("PRICING"),
    ...dep("INVENTORY"),
    ...dep("PAYMENTS"),
    ...dep("ORDERS"),
    CHECKOUT_PII_KEYS: `k2=${randomBytes(32).toString("hex")},k1=${randomBytes(32).toString("base64")}`,
    CHECKOUT_ACCESS_KEY: randomBytes(32).toString("hex"),
    CHECKOUT_CALL_TIMEOUT: "400ms",
    CHECKOUT_LEASE: "5s",
  });
  const carts = new MemoryCarts();
  checkouts = new Checkouts({ pool, svc: services(cfg), carts, cfg, log });
  sweeper = new Sweeper({ maint, checkouts, log, intervalMs: 1000, idleMs: 0 });
  api = await buildApi({ carts, checkouts, cfg, log, ready: async () => undefined });
  await api.getHttpAdapter().getInstance().ready();
  for (const [tenant, id, st] of [
    [T, M, "active"],
    [T, M_SUSPENDED, "suspended"],
    [T2, M, "active"],
  ] as const) {
    await admin.query(
      `INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor, review_variance_threshold_minor, status, source_version, source_event_id)
       VALUES ($1, $2, 'Australia/Sydney', 'AUD', 100000, 1000, $3, 1, $4)`,
      [tenant, id, st, uuidv7()],
    );
  }
});

afterAll(async () => {
  await api?.close();
  await fakes?.stop();
  await Promise.allSettled([pool?.end(), maint?.end(), admin?.end()]);
});

beforeEach(() => {
  fakes.clearScripts();
  fakes.newIntentStatus = "requires_payment_method";
});

describe("the happy paths", () => {
  it("pays by card: start, replay, pay, provider confirms, order placed, stock confirmed, holds redeemed", async () => {
    const who = { customer: ALICE };
    const c = await cart(who);
    const h = { ...as(who), "idempotency-key": `it-${uuidv4()}` };
    const body = { cart_id: c.id, cart_version: c.version, contact: CONTACT };
    const s = await call("POST", "/v1/storefront/checkouts", h, body);
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ status: "open", customer_id: ALICE, quote: { total_minor: "10000" } });
    expect(s.body.access_token).toBeUndefined(); // a customer's checkout opens for the customer, not a token

    const again = await call("POST", "/v1/storefront/checkouts", h, body);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(s.body.id);
    expect(fakes.calls("POST /internal/v1/quotes").filter((x) => (x.body as { checkout_id: string }).checkout_id === s.body.id)).toHaveLength(1);
    const reused = await call("POST", "/v1/storefront/checkouts", h, { ...body, codes: ["SUMMER"] });
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe("idempotency_key_reused");

    const p = await pay(as(who), s.body);
    expect(p.status).toBe(200);
    expect(p.body.checkout.status).toBe("awaiting_payment");
    expect(p.body.payment.client_secret_ref).toMatch(/^pi_secret_/);
    const intent = fakes.intentFor(s.body.id);
    expect(intent?.amount_minor).toBe(10_000n);
    // A second pay while awaiting payment hands back the same intent and reserves nothing more.
    const p2 = await pay(as(who), s.body);
    expect(p2.body.payment.intent_id).toBe(intent?.id);
    expect(fakes.calls("POST /internal/v1/reservations").filter((x) => (x.body as { owner: string }).owner === `checkout:${s.body.id}`)).toHaveLength(1);

    // checkout believes the provider, not the browser: before the provider confirms, the return changes nothing.
    expect((await returned(as(who), s.body.id)).body.status).toBe("awaiting_payment");
    authorise(s.body.id);
    const done = await returned(as(who), s.body.id);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: "completed", payment: { status_seen: "authorised" } });
    const order = fakes.orders.get(done.body.order_id);
    expect(done.body.order_number).toBe(order?.order_number);
    expect(order?.key).toBe(`checkout:${s.body.id}:place_order`);
    expect(order?.body).toMatchObject({
      checkout_id: s.body.id,
      quote_total_minor: "10000",
      tenders: [{ kind: "provider", payment_intent_id: intent?.id, amount_minor: "10000" }],
      contact: { email: CONTACT.email },
    });
    expect(fakes.reservationOf(s.body.id)).toMatchObject({ status: "confirmed", order_id: done.body.order_id });
    expect(fakes.holds.get(s.body.id)?.state).toBe("redeemed");
    expect(await steps(s.body.id)).toMatchObject({
      quote: { state: "succeeded" },
      reserve_stock: { state: "succeeded" },
      reserve_promotions: { state: "succeeded" },
      create_payment_intent: { state: "succeeded" },
      place_order: { state: "succeeded" },
      confirm_stock: { state: "succeeded" },
      redeem_promotions: { state: "succeeded" },
    });
    const ev = await eventTypes(s.body.id);
    expect(ev[0]).toBe("commerceos.checkout.started.v1");
    expect(ev).toContain("commerceos.checkout.completed.v1");
    // Personal data is gone once the checkout ends.
    const d = await admin.query(`SELECT contact_sealed, cleared_at FROM checkout_details WHERE checkout_id = $1`, [s.body.id]);
    expect(d.rows[0].contact_sealed).toBeNull();
    expect(d.rows[0].cleared_at).not.toBeNull();
    // Payments asks whether this checkout has an order, and the answer is final.
    const o = await call("GET", `/internal/v1/checkouts/${s.body.id}/order`, payments());
    expect(o.body).toEqual({ checkout_id: s.body.id, status: "completed", order_id: done.body.order_id, final: true });
  });

  it("lets a guest pay entirely by gift card: no intent, straight to the order", async () => {
    const code = `GC-${uuidv4()}`;
    const account = uuidv7();
    fakes.giftCards.set(code, { account, balance: 50_000n });
    const { res, headers } = await start({}, { gift_cards: [{ code, amount_minor: "10000" }] });
    expect(res.status).toBe(201);
    expect(res.body.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Without its access token a guest checkout does not exist.
    const noToken = { ...headers };
    delete noToken["x-checkout-token"];
    expect((await call("GET", `/v1/storefront/checkouts/${res.body.id}`, noToken)).status).toBe(404);
    expect((await call("GET", `/v1/storefront/checkouts/${res.body.id}`, { ...headers, "x-checkout-token": "A".repeat(43) })).status).toBe(404);

    const p = await pay(headers, res.body);
    expect(p.status).toBe(200);
    expect(p.body.payment).toBeNull();
    expect(p.body.checkout).toMatchObject({ status: "completed", stored_value_minor: "10000", provider_amount_minor: "0" });
    expect(fakes.intentFor(res.body.id)).toBeUndefined();
    expect(fakes.orders.get(p.body.checkout.order_id)?.body).toMatchObject({ tenders: [{ kind: "stored_value", account_id: account, amount_minor: "10000" }] });
    const sv = await admin.query(`SELECT account_id::text, amount_minor::text FROM checkout_stored_value WHERE checkout_id = $1`, [res.body.id]);
    expect(sv.rows).toEqual([{ account_id: account, amount_minor: "10000" }]);
    const d = await admin.query(`SELECT gift_cards_sealed FROM checkout_details WHERE checkout_id = $1`, [res.body.id]);
    expect(d.rows[0].gift_cards_sealed).toBeNull();
    expect(await covers(res.body.id)).toEqual({ quote: false, reserve_stock: false, reserve_promotions: true, place_order: false, confirm_stock: false, redeem_promotions: false });
  });

  it("hands on what the shopper chose, and leaves it out when nobody said", async () => {
    const ordered = async (extra: object) => {
      const { res, headers } = await start({ customer: ALICE }, extra);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await pay(headers, res.body);
      authorise(res.body.id);
      const done = await returned(headers, res.body.id);
      expect((await covers(res.body.id)).reserve_promotions).toBe(false); // a card pays the rest
      return fakes.orders.get(done.body.order_id)?.body as Record<string, unknown>;
    };
    const shipped = { contact: { ...CONTACT, address: { line1: "1 Test Road", city: "Dhaka", country: "BD" } }, ship_to: { country: "BD" } };
    expect(await ordered({ fulfilment_method: "pickup" })).toMatchObject({ fulfilment_method: "pickup" });
    expect(await ordered(shipped)).toMatchObject({ fulfilment_method: "ship" });
    expect(await ordered({})).not.toHaveProperty("fulfilment_method");
  });

  it("splits a total between a gift card and the card", async () => {
    const code = `GC-${uuidv4()}`;
    fakes.giftCards.set(code, { account: uuidv7(), balance: 2_500n });
    const { res, headers } = await start({ customer: ALICE }, { gift_cards: [{ code, amount_minor: "2500" }] });
    const p = await pay(headers, res.body);
    expect(p.body.checkout).toMatchObject({ status: "awaiting_payment", stored_value_minor: "2500", provider_amount_minor: "7500" });
    expect(fakes.intentFor(res.body.id)?.amount_minor).toBe(7_500n);
    expect((await covers(res.body.id)).reserve_promotions).toBe(false); // the card pays the rest
    authorise(res.body.id, "captured");
    const done = await returned(headers, res.body.id);
    expect(done.body.status).toBe("completed");
    expect(fakes.orders.get(done.body.order_id)?.body).toMatchObject({
      tenders: [
        { kind: "provider", amount_minor: "7500" },
        { kind: "stored_value", amount_minor: "2500" },
      ],
    });
  });
});

describe("refusals and compensation", () => {
  it("refuses a changed cart, an empty cart, another shopper's cart, a suspended shop and a missing key", async () => {
    const c = await cart({ customer: ALICE }, [
      [VA, 2],
      [VB, 1],
    ]);
    const h = (who: Who) => ({ ...as(who), "idempotency-key": `it-${uuidv4()}` });
    const stale = await call("POST", "/v1/storefront/checkouts", h({ customer: ALICE }), { cart_id: c.id, cart_version: c.version - 1, contact: CONTACT });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "cart_changed", current_version: c.version });
    expect((await call("POST", "/v1/storefront/checkouts", h({ customer: BOB }), { cart_id: c.id, cart_version: c.version, contact: CONTACT })).status).toBe(404);
    expect((await call("POST", "/v1/storefront/checkouts", h({ customer: ALICE, tenant: T2 }), { cart_id: c.id, cart_version: c.version, contact: CONTACT })).status).toBe(404);
    const empty = await cart({ customer: ALICE }, [[VA, 1]]);
    await call("POST", `/v1/storefront/carts/${empty.id}/lines`, as({ customer: ALICE }), { variant_id: VA, delta: -1 });
    expect((await call("POST", "/v1/storefront/checkouts", h({ customer: ALICE }), { cart_id: empty.id, cart_version: empty.version + 1, contact: CONTACT })).body.code).toBe("cart_empty");
    const sus = await cart({ customer: ALICE }, [[VA, 1]], M_SUSPENDED);
    expect((await call("POST", "/v1/storefront/checkouts", h({ customer: ALICE }), { cart_id: sus.id, cart_version: sus.version, contact: CONTACT })).body.code).toBe("merchant_inactive");
    expect((await call("POST", "/v1/storefront/checkouts", as({ customer: ALICE }), { cart_id: c.id, cart_version: c.version, contact: CONTACT })).status).toBe(428);
  });

  it("fails a checkout pricing will not quote, with nothing held", async () => {
    fakes.script("POST /internal/v1/quotes", { status: 422, body: { code: "variant_unavailable", status: 422 } });
    const { res } = await start({ customer: ALICE });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("variant_unavailable");
    expect(await status(res.body.checkout.id)).toMatchObject({ status: "failed", failure_reason: "variant_unavailable" });
    expect(await eventTypes(res.body.checkout.id)).toEqual(["commerceos.checkout.failed.v1"]);
  });

  it("fails on out-of-stock before holding any promotion", async () => {
    const v = uuidv7();
    fakes.stock.set(v, 1);
    const { res, headers } = await start({ customer: ALICE }, {}, [[v, 2]]);
    const p = await pay(headers, res.body);
    expect(p.status).toBe(409);
    expect(p.body.code).toBe("out_of_stock");
    expect(await status(res.body.id)).toMatchObject({ status: "failed", failure_reason: "out_of_stock" });
    expect(fakes.calls(`POST /internal/v1/checkouts/${res.body.id}/reserve`)).toHaveLength(0);
    expect(fakes.stock.get(v)).toBe(1);
  });

  it("releases the stock when pricing refuses the gift card", async () => {
    const v = uuidv7();
    fakes.stock.set(v, 5);
    const { res, headers } = await start({ customer: ALICE }, { gift_cards: [{ code: "GC-UNKNOWN-0", amount_minor: "100" }] }, [[v, 2]]);
    const p = await pay(headers, res.body);
    expect(p.status).toBe(422);
    expect(p.body.code).toBe("gift_card_unavailable");
    expect(fakes.reservationOf(res.body.id)?.status).toBe("released");
    expect(fakes.stock.get(v)).toBe(5);
    expect(await steps(res.body.id)).toMatchObject({ reserve_stock: { state: "compensated" }, reserve_promotions: { state: "failed" } });
    expect(await eventTypes(res.body.id)).toContain("commerceos.checkout.failed.v1");
  });

  it("keeps the holds through a decline, so the shopper can retry on the same intent", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id, "failed");
    const declined = await returned(headers, res.body.id);
    expect(declined.body).toMatchObject({ status: "awaiting_payment", payment: { status_seen: "failed" } });
    expect(fakes.reservationOf(res.body.id)?.status).toBe("held");
    authorise(res.body.id);
    expect((await returned(headers, res.body.id)).body.status).toBe("completed");
  });

  it("undoes everything when the shopper abandons, and stays abandoned", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    const a = await call("POST", `/v1/storefront/checkouts/${res.body.id}/abandon`, headers);
    expect(a.status).toBe(200);
    expect(a.body.status).toBe("abandoned");
    expect(fakes.intentFor(res.body.id)?.status).toBe("canceled");
    expect(fakes.reservationOf(res.body.id)?.status).toBe("released");
    expect(fakes.holds.get(res.body.id)?.state).toBe("released");
    expect((await call("POST", `/v1/storefront/checkouts/${res.body.id}/abandon`, headers)).body.status).toBe("abandoned");
    expect((await pay(headers, res.body)).status).toBe(409);
    expect(await eventTypes(res.body.id)).toContain("commerceos.checkout.abandoned.v1");
    expect((await call("GET", `/internal/v1/checkouts/${res.body.id}/order`, payments())).body).toMatchObject({ order_id: null, final: true });
  });

  it("refuses to abandon once the order is placed", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id);
    await returned(headers, res.body.id);
    const a = await call("POST", `/v1/storefront/checkouts/${res.body.id}/abandon`, headers);
    expect(a.status).toBe(409);
    expect(a.body.code).toBe("too_late");
  });

  it("expires an unpaid checkout from the sweeper and releases everything", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    await admin.query(`UPDATE checkouts SET expires_at = now() - interval '1 second' WHERE id = $1`, [res.body.id]);
    await sweepUntil(res.body.id, "expired");
    expect(await status(res.body.id)).toMatchObject({ failure_reason: "expired" });
    expect(fakes.intentFor(res.body.id)?.status).toBe("canceled");
    expect(fakes.reservationOf(res.body.id)?.status).toBe("released");
    expect(await eventTypes(res.body.id)).toContain("commerceos.checkout.expired.v1");
  });

  it("refuses an expired quote at pay, and compensates a payment that lands after the quote expired", async () => {
    const one = await start({ customer: ALICE });
    await admin.query(`UPDATE checkouts SET quote_expires_at = now() - interval '1 second' WHERE id = $1`, [one.res.body.id]);
    const p = await pay(one.headers, one.res.body);
    expect(p.status).toBe(409);
    expect(p.body.code).toBe("quote_expired");

    const two = await start({ customer: ALICE });
    await pay(two.headers, two.res.body);
    // The quote is frozen once payment starts, so only the superuser can age it, with the trigger off;
    // the database's clock then refuses the pivot.
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(`ALTER TABLE checkouts DISABLE TRIGGER checkouts_transition`);
      await c.query(`UPDATE checkouts SET quote_expires_at = now() - interval '1 second' WHERE id = $1`, [two.res.body.id]);
      await c.query(`ALTER TABLE checkouts ENABLE TRIGGER checkouts_transition`);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    authorise(two.res.body.id);
    const r = await returned(two.headers, two.res.body.id);
    expect(r.body.status).toBe("failed");
    expect(await status(two.res.body.id)).toMatchObject({ failure_reason: "quote_expired" });
    expect(fakes.intentFor(two.res.body.id)?.status).toBe("canceled");
    expect(ordersOf(two.res.body.id)).toHaveLength(0);
  });

  it("never places an order against a payment of another amount", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id, "authorised", 9_999n);
    const r = await returned(headers, res.body.id);
    expect(r.body).toMatchObject({ status: "failed", failure_reason: "payment_amount_mismatch" });
    expect(ordersOf(res.body.id)).toHaveLength(0);
    expect(fakes.intentFor(res.body.id)?.status).toBe("canceled");
  });
});

describe("unknown outcomes and recovery", () => {
  it("retries a stock reservation whose reply was lost, with the same owner, and reserves once", async () => {
    fakes.script("POST /internal/v1/reservations", { lose: true });
    const { res, headers } = await start({ customer: ALICE });
    const p = await pay(headers, res.body);
    expect(p.body.checkout.status).toBe("awaiting_payment");
    expect([...fakes.reservations.values()].filter((r) => r.owner === `checkout:${res.body.id}`)).toHaveLength(1);
    expect((await steps(res.body.id)).reserve_stock?.attempts).toBeGreaterThan(1);
  });

  it("answers 503 while a reservation stays unknown, and undoes it on abandon", async () => {
    fakes.script("POST /internal/v1/reservations", { hang: true }, { hang: true }, { hang: true });
    const { res, headers } = await start({ customer: ALICE });
    const p = await pay(headers, res.body);
    expect(p.status).toBe(503);
    expect((await steps(res.body.id)).reserve_stock?.state).toBe("unknown");
    const a = await call("POST", `/v1/storefront/checkouts/${res.body.id}/abandon`, headers);
    expect(a.body.status).toBe("abandoned");
    // The hung calls never reached the fake's reserve: checkout asked by owner and found nothing to release.
    expect(fakes.calls("GET /internal/v1/reservations").some((x) => x.path.includes(encodeURIComponent(`checkout:${res.body.id}`)))).toBe(true);
  });

  it("ends a checkout whose payment turns out never to have been created", async () => {
    fakes.script("POST /internal/v1/payment-intents", { status: 503 }, { status: 503 }, { status: 503 });
    const { res, headers } = await start({ customer: ALICE });
    expect((await pay(headers, res.body)).status).toBe(503);
    expect((await steps(res.body.id)).create_payment_intent?.state).toBe("unknown");
    // The replay that would learn the intent is refused for good: there is nothing to cancel.
    fakes.script("POST /internal/v1/payment-intents", { status: 422, body: { code: "creation_expired", status: 422 } });
    const a = await call("POST", `/v1/storefront/checkouts/${res.body.id}/abandon`, headers);
    expect(a.body.status).toBe("abandoned");
    expect(fakes.reservationOf(res.body.id)?.status).toBe("released");
    expect(fakes.calls("POST /internal/v1/payment-intents/:id/cancel").filter((c) => c.path.includes(res.body.id))).toHaveLength(0);
  });

  it("finishes a PlaceOrder whose replies were lost, from the sweeper, with one order", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id);
    fakes.script("POST /internal/v1/orders", { lose: true }, { lose: true }, { lose: true });
    const r = await returned(headers, res.body.id);
    expect(r.body.status).toBe("placing_order");
    await sweepUntil(res.body.id, "completed");
    expect(ordersOf(res.body.id)).toHaveLength(1);
    expect((await steps(res.body.id)).confirm_stock?.state).toBe("succeeded");
  });

  it("settles a refused PlaceOrder by asking orders: an order made by the same key completes it", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id);
    fakes.script("POST /internal/v1/orders", { lose: true }, { status: 409, body: { code: "duplicate", status: 409 } });
    const r = await returned(headers, res.body.id);
    expect(r.body.status).toBe("completed");
    expect(r.body.order_id).toBe(ordersOf(res.body.id)[0]?.id);
  });

  it("finishes post-pivot steps from the sweeper, never undoing the order", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id);
    fakes.script("POST /internal/v1/reservations/:id/confirm", { status: 503 });
    fakes.script(`POST /internal/v1/checkouts/${res.body.id}/redeem`, { status: 409, body: { code: "busy", status: 409 } });
    const r = await returned(headers, res.body.id);
    expect(r.body.status).toBe("completed");
    expect(await steps(res.body.id)).toMatchObject({ confirm_stock: { state: "unknown" }, redeem_promotions: { state: "failed" } });
    await admin.query(`UPDATE checkout_steps SET finished_at = now() - interval '1 hour' WHERE checkout_id = $1 AND step IN ('confirm_stock', 'redeem_promotions')`, [res.body.id]);
    await sweeper.once();
    expect(await steps(res.body.id)).toMatchObject({ confirm_stock: { state: "succeeded" }, redeem_promotions: { state: "succeeded" } });
    expect((await status(res.body.id)).status).toBe("completed");
  });

  it("learns of a payment from the nudge, and only payments may nudge", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id, "captured");
    expect((await call("POST", `/internal/v1/checkouts/${res.body.id}/payment-changed`, payments(T, "pricing"))).status).toBe(403);
    expect((await call("POST", `/internal/v1/checkouts/${res.body.id}/payment-changed`, { ...payments(), authorization: "Bearer nope" })).status).toBe(401);
    expect((await call("POST", `/internal/v1/checkouts/${res.body.id}/payment-changed`, payments(T2))).status).toBe(404);
    const n = await call("POST", `/internal/v1/checkouts/${res.body.id}/payment-changed`, payments());
    expect(n.status).toBe(202);
    expect(n.body.status).toBe("completed");
  });

  it("picks up a payment that settled with nobody watching, from the sweeper", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id);
    await sweepUntil(res.body.id, "completed");
  });
});

describe("review round 1", () => {
  it("replays StartCheckout only to whoever holds the cart", async () => {
    const c = await cart({}, [[VA, 1]]);
    const key = `it-${uuidv4()}`;
    const body = { cart_id: c.id, cart_version: c.version, contact: CONTACT };
    const first = await call("POST", "/v1/storefront/checkouts", { ...as({ cart: c.token as string }), "idempotency-key": key }, body);
    expect(first.status).toBe(201);
    // Same key, same body, no cart token: no checkout, and no access token.
    const stranger = await call("POST", "/v1/storefront/checkouts", { ...as({}), "idempotency-key": key }, body);
    expect(stranger.status).toBe(404);
    expect(stranger.body.access_token).toBeUndefined();
    const again = await call("POST", "/v1/storefront/checkouts", { ...as({ cart: c.token as string }), "idempotency-key": key }, body);
    expect(again.status).toBe(200);
    expect(again.body.access_token).toBe(first.body.access_token);
    // The stored request hash is keyed: it is not the plain SHA-256 of anything the shopper sent.
    const h = await admin.query(`SELECT request_hash FROM checkout_details WHERE checkout_id = $1`, [first.body.id]);
    expect(h.rows[0].request_hash).toHaveLength(32);
  });

  it("undoes a reservation whose first attempt landed even when the retry is refused", async () => {
    fakes.script("POST /internal/v1/reservations", { lose: true }, { status: 409, body: { code: "request_in_progress", status: 409 } });
    const { res, headers } = await start({ customer: ALICE });
    const p = await pay(headers, res.body);
    expect(p.status).toBe(409);
    expect(await status(res.body.id)).toMatchObject({ status: "failed", failure_reason: "request_in_progress" });
    expect(fakes.reservationOf(res.body.id)?.status).toBe("released");
    expect((await steps(res.body.id)).reserve_stock?.state).toBe("compensated");
  });

  it("finishes an interrupted compensation from the sweeper, before the checkout expires", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    fakes.script("POST /internal/v1/reservations/:id/release", { hang: true });
    const a = await call("POST", `/v1/storefront/checkouts/${res.body.id}/abandon`, headers);
    expect(a.body.status).toBe("compensating");
    await sweepUntil(res.body.id, "abandoned");
    expect(fakes.reservationOf(res.body.id)?.status).toBe("released");
  });

  it("treats a dependency refusing checkout's credentials as retryable, not as the shopper's failure", async () => {
    fakes.script("POST /internal/v1/reservations", { status: 401 });
    const { res, headers } = await start({ customer: ALICE });
    const p = await pay(headers, res.body);
    expect(p.status).toBe(503);
    expect((await status(res.body.id)).status).toBe("open");
    const retry = await pay(headers, res.body);
    expect(retry.body.checkout.status).toBe("awaiting_payment");
  });

  it("fails closed when the order cannot be built, voiding the payment instead of holding it", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    // The contact details are gone (a dropped key would look the same to the saga).
    await admin.query(`UPDATE checkout_details SET contact_sealed = NULL WHERE checkout_id = $1`, [res.body.id]);
    authorise(res.body.id);
    const r = await returned(headers, res.body.id);
    expect(r.body).toMatchObject({ status: "failed", failure_reason: "order_data_unavailable" });
    expect(ordersOf(res.body.id)).toHaveLength(0);
    expect(fakes.intentFor(res.body.id)?.status).toBe("canceled");
  });

  it("never lets a dependency's code pick the checkout's end", async () => {
    fakes.script("POST /internal/v1/reservations", { status: 409, body: { code: "expired", status: 409 } });
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    expect(await status(res.body.id)).toMatchObject({ status: "failed", failure_reason: "refused_expired" });
  });
});

describe("the lease", () => {
  it("answers 503 while another driver holds the checkout; the sweeper resumes once its lease lapses", async () => {
    const { res, headers } = await start({ customer: ALICE });
    await admin.query(`UPDATE checkouts SET lease_owner = $2, lease_until = now() + interval '1 hour' WHERE id = $1`, [res.body.id, uuidv4()]);
    const p = await pay(headers, res.body);
    expect(p.status).toBe(503);
    expect(p.body.code).toBe("checkout_busy");
    await admin.query(`UPDATE checkouts SET expires_at = now() - interval '1 second' WHERE id = $1`, [res.body.id]);
    await sweeper.once();
    expect((await status(res.body.id)).status).toBe("open"); // still leased: left alone
    await admin.query(`UPDATE checkouts SET lease_until = now() - interval '1 second' WHERE id = $1`, [res.body.id]);
    await sweepUntil(res.body.id, "expired");
  });

  it("serialises two pays at once: one reservation, one intent", async () => {
    const { res, headers } = await start({ customer: ALICE });
    const [a, b] = await Promise.all([pay(headers, res.body), pay(headers, res.body)]);
    expect([a.status, b.status]).toContain(200);
    expect([a.status, b.status].every((s) => s === 200 || s === 503)).toBe(true);
    expect([...fakes.reservations.values()].filter((r) => r.owner === `checkout:${res.body.id}`)).toHaveLength(1);
    expect([...fakes.intents.values()].filter((i) => i.key === `checkout:${res.body.id}:create_payment_intent`)).toHaveLength(1);
  });

  it("refuses a pay for a quote the shopper was not shown", async () => {
    const { res, headers } = await start({ customer: ALICE });
    const p = await call("POST", `/v1/storefront/checkouts/${res.body.id}/pay`, headers, { quote_id: uuidv7() });
    expect(p.status).toBe(409);
    expect(p.body.code).toBe("quote_changed");
  });
});

describe("access", () => {
  it("shows a checkout to its customer only, in its tenant only", async () => {
    const { res } = await start({ customer: ALICE });
    const get = (h: Record<string, string>, id = res.body.id) => call("GET", `/v1/storefront/checkouts/${id}`, h);
    expect((await get(as({ customer: ALICE }))).status).toBe(200);
    expect((await get(as({ customer: BOB }))).status).toBe(404);
    expect((await get(as({}))).status).toBe(404);
    expect((await get(as({ customer: ALICE, tenant: T2 }))).status).toBe(404);
    expect((await get({ ...as({ customer: ALICE }), "x-gateway-token": "x".repeat(40) })).status).toBe(401);
    expect((await get(as({ customer: ALICE }), "not-a-uuid")).status).toBe(404);
    expect((await call("GET", "/v1/storefront/nowhere", {})).status).toBe(401);
  });

  it("a cart that was bought is nobody's current one, and nothing is merged into it", async () => {
    const who = { customer: uuidv7() };
    const current = () => call("GET", "/v1/storefront/carts/current", as(who));
    const { res, headers } = await start(who);
    expect((await current()).body.id).toBe(res.body.cart_id); // checking out alone does not take it away
    await pay(headers, res.body);
    authorise(res.body.id);
    fakes.script("POST /internal/v1/orders", { status: 503 }, { status: 503 }, { status: 503 });
    await returned(headers, res.body.id);
    expect([(await status(res.body.id)).status, (await current()).status]).toEqual(["placing_order", 404]);
    await sweepUntil(res.body.id, "completed", 12, 100);
    expect((await current()).status).toBe(404);
    const guest = await cart({});
    const m = await call("POST", `/v1/storefront/carts/${guest.id}/merge`, as({ ...who, cart: guest.token as string }));
    expect(m.status).toBe(200);
    expect(m.body.id).not.toBe(res.body.cart_id);
    expect((await current()).body.id).toBe(m.body.id);

    // Nor does a guest who paid and then signs in find it in the bag again.
    const g = await start({});
    await pay(g.headers, g.res.body);
    authorise(g.res.body.id);
    expect((await returned(g.headers, g.res.body.id)).body.status).toBe("completed");
    const again = await call("POST", `/v1/storefront/carts/${g.res.body.cart_id}/merge`, { ...as(who), "x-cart-token": g.headers["x-cart-token"] as string });
    expect([again.status, again.body.code]).toEqual([409, "cart_closed"]);
    expect((await current()).body.version).toBe(m.body.version);
  });

  it("keeps a guest cart behind its token and merges it into the customer's cart at sign-in", async () => {
    const guest = await cart({}, [[VA, 1]]);
    expect((await call("GET", `/v1/storefront/carts/${guest.id}`, as({}))).status).toBe(404);
    expect((await call("GET", `/v1/storefront/carts/${guest.id}`, as({ cart: guest.token as string }))).status).toBe(200);
    const mine = await cart({ customer: BOB }, [[VB, 2]]);
    const m = await call("POST", `/v1/storefront/carts/${guest.id}/merge`, as({ customer: BOB, cart: guest.token as string }));
    expect(m.status).toBe(200);
    expect(m.body.id).toBe(mine.id);
    expect(m.body.lines).toEqual(
      expect.arrayContaining([
        { variant_id: VA, quantity: 1 },
        { variant_id: VB, quantity: 2 },
      ]),
    );
    expect((await call("GET", "/v1/storefront/carts/current", as({ customer: BOB }))).body.id).toBe(mine.id);
  });
});

describe("the Redis cart store", () => {
  it("creates, versions, refuses stale writes and merges, like the memory store", async () => {
    const r = await RedisCarts.connect(env("CHECKOUT_TEST_REDIS_URL"), () => undefined);
    try {
      await r.ping();
      const tenant = uuidv7();
      const anon = await r.create(tenant, { id: uuidv4(), merchantID: M, currency: "AUD", customerID: null, tokenHash: "ab".repeat(32) });
      const v1 = await r.add(tenant, anon.id, VA, 3);
      expect(v1).toBe(anon.version + 1);
      const v2 = await r.add(tenant, anon.id, VA, -1, v1);
      await expect(r.add(tenant, anon.id, VA, 1, v1)).rejects.toMatchObject({ code: "version_mismatch", current: v2 });
      await expect(r.add(tenant, anon.id, VA, -5)).rejects.toMatchObject({ code: "quantity_out_of_range" });
      const cust = await r.create(tenant, { id: uuidv4(), merchantID: M, currency: "AUD", customerID: ALICE, tokenHash: null });
      await r.add(tenant, cust.id, VB, 1);
      expect(await r.current(tenant, ALICE)).toBe(cust.id);
      await r.merge(tenant, anon.id, cust.id);
      const merged = await r.read(tenant, cust.id);
      expect(Object.fromEntries(merged?.lines ?? [])).toEqual({ [VA]: 2, [VB]: 1 });
      expect((await r.read(tenant, anon.id))?.mergedInto).toBe(cust.id);
      await expect(r.add(tenant, anon.id, VA, 1)).rejects.toMatchObject({ code: "cart_closed" });
      expect(await r.read(uuidv7(), cust.id)).toBeNull(); // another tenant sees nothing
    } finally {
      await r.close();
    }
  });
});

// Last: its failures open the orders breaker, which would turn later PlaceOrder calls into unknowns.
describe("no order, finally", () => {
  it("compensates once orders says no order exists, after the attempt budget", { timeout: 60_000 }, async () => {
    const { res, headers } = await start({ customer: ALICE });
    await pay(headers, res.body);
    authorise(res.body.id);
    fakes.script("POST /internal/v1/orders", ...Array.from({ length: 20 }, () => ({ status: 503 })));
    expect((await returned(headers, res.body.id)).body.status).toBe("placing_order");
    // The failures open the orders breaker for 10s: the sweeper keeps counting attempts, then asks orders.
    await sweepUntil(res.body.id, "failed", 30, 1000);
    expect(await status(res.body.id)).toMatchObject({ failure_reason: "order_not_placed", order_id: null });
    expect(fakes.intentFor(res.body.id)?.status).toBe("canceled");
    expect(fakes.reservationOf(res.body.id)?.status).toBe("released");
    expect((await steps(res.body.id)).place_order?.state).toBe("failed");
  });
});
