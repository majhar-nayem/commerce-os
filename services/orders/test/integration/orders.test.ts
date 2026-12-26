// Integration tests against PostgreSQL 18 with the real migrations (scripts/integration.sh), with pricing,
// inventory and payments faked (fakes.ts). They drive orders through its HTTP API, its consumers and its
// worker: placing (S4's pivot, replays, races, the recorded no), captures per parcel (S7), cancellation
// (S5), refunds over split tenders with approvals (INV-O-3, INV-O-5), returns (S6), commands, unknown and
// late outcomes, access and tenant isolation. All data is synthetic.
import { create, fromBinary, toBinary, type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import * as OC from "@commerceos/contracts/orders/v1/commands";
import * as OE from "@commerceos/contracts/orders/v1/events";
import * as PC from "@commerceos/contracts/payments/v1/commands";
import * as PE from "@commerceos/contracts/payments/v1/events";
import { AuditRecordedSchema } from "@commerceos/contracts/platform/v1/events";
import { RequestMethod } from "@nestjs/common";
import { inTenant, newPool, Relay, type Pool, type Publisher, type Tx } from "@commerceos/runtime";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { pino } from "pino";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { services } from "../../src/clients/services.js";
import { loadConfig, type Config } from "../../src/config.js";
import { handleRecord, onCommand, onPayment, onProduct, type ConsumerDeps } from "../../src/consumers.js";
import { buildApi } from "../../src/http/app.js";
import { ConsoleController } from "../../src/http/controllers.js";
import { Worker } from "../../src/worker.js";
import { ProductUpdatedSchema } from "@commerceos/contracts/catalog/v1/events";
import { DOWNSTREAM_TOKEN, Fakes, type QuoteLine } from "./fakes.js";

const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    throw new Error(`${k} is required: run scripts/integration.sh`);
  }
  return v;
};

const GATEWAY = "gateway-token-for-integration-tests-0001";
const SERVICE = "service-token-for-integration-tests-0001";
const THRESHOLD = 5_000n;
/** What the consumers gave up on: a skipped record counts as handled, so a test must notice it. */
const skipped: string[] = [];
const log = pino({ level: "error" }, { write: (line: string) => void (line.includes("record skipped") && skipped.push(line)) });

let admin: pg.Pool; // superuser: seeds the replica and inspects, bypassing RLS
let pool: Pool;
let maint: Pool;
let cfg: Config;
let fakes: Fakes;
let worker: Worker;
let deps: ConsumerDeps;
let api: Awaited<ReturnType<typeof buildApi>>;

const T = uuidv7();
const T2 = uuidv7();
const M = uuidv7();
const M2 = uuidv7();
const ALICE = uuidv7();
const BOB = uuidv7();
const VA = uuidv7();
const VB = uuidv7();
const MANAGER = uuidv7();
const AGENT = uuidv7(); // support_agent
const APPROVER = uuidv7();
const PACKER = uuidv7(); // fulfilment_operator
const RECONCILER = uuidv7();
const STRANGER = uuidv7(); // a role over another merchant only
const BOT = uuidv7(); // an API key

interface Res {
  status: number;
  // biome-ignore lint: response bodies are inspected loosely in tests
  body: any;
  headers: Record<string, unknown>;
}

async function call(method: "GET" | "POST", url: string, headers: Record<string, string>, payload?: object): Promise<Res> {
  const r = await api.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
  return { status: r.statusCode, body: r.body === "" ? undefined : JSON.parse(r.body), headers: r.headers };
}
const as = (id: string, type = "user", tenant = T) => ({ "x-gateway-token": GATEWAY, "x-tenant-id": tenant, "x-principal-id": id, "x-principal-type": type });
const staff = (id: string, method: "GET" | "POST", url: string, body?: object, extra: Record<string, string> = {}) => call(method, url, { ...as(id), ...extra }, body);
const shop = (id: string | undefined, method: "GET" | "POST", url: string, body?: object, extra: Record<string, string> = {}) =>
  call(method, url, { "x-gateway-token": GATEWAY, "x-tenant-id": T, ...(id === undefined ? {} : { "x-customer-id": id }), ...extra }, body);
const internal = (service: string, method: "GET" | "POST", url: string, body?: object, tenant = T) =>
  call(method, url, { authorization: `Bearer ${SERVICE}`, "x-tenant-id": tenant, "x-caller-service": service }, body);
const key = () => ({ "idempotency-key": `key-${uuidv7()}` });

// ---------------------------------------------------------------------------- the world

interface Setup {
  lines?: QuoteLine[];
  shipping?: bigint;
  /** On gift cards, one each. */
  gifts?: bigint[];
  customer?: string | null;
  captured?: boolean;
}

function prepare(s: Setup = {}) {
  const checkout = uuidv7();
  const lines = s.lines ?? [{ variant_id: VA, quantity: 2, unit: 1_000n }];
  const hash = createHash("sha256").update(checkout).digest("hex");
  const q = fakes.addQuote({ checkout, merchant: M, lines, hash, ...(s.shipping === undefined ? {} : { shipping: s.shipping }) });
  const gifts = (s.gifts ?? []).map((amount) => ({ kind: "stored_value", account_id: uuidv7(), amount }));
  for (const g of gifts) {
    fakes.redeemed.set(g.account_id, g.amount);
  }
  const card = q.total - gifts.reduce((a, g) => a + g.amount, 0n);
  const intent = card > 0n ? fakes.addIntent({ checkout, amount: card, captured: s.captured === true }) : "";
  const reservation = fakes.addReservation(lines.map((l) => ({ variant_id: l.variant_id, quantity: l.quantity })));
  const body = {
    checkout_id: checkout,
    merchant_id: M,
    customer_id: s.customer === undefined ? ALICE : s.customer,
    currency: "BDT",
    quote_id: q.id,
    quote_hash: hash,
    quote_total_minor: q.total.toString(),
    tenders: [
      ...(intent === "" ? [] : [{ kind: "provider", payment_intent_id: intent, amount_minor: card.toString() }]),
      ...gifts.map((g) => ({ kind: "stored_value", account_id: g.account_id, amount_minor: g.amount.toString() })),
    ],
    reservation_id: reservation,
    contact: { email: "alice@example.test", name: "Alice Example", address: { country: "BD", line1: "1 Test Road", city: "Dhaka" } },
  };
  return { checkout, body, intent, reservation, card, total: q.total, gifts: gifts.map((g) => g.account_id) };
}

async function place(s: Setup = {}) {
  const p = prepare(s);
  const r = await internal("checkout", "POST", "/internal/v1/orders", p.body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const res = fakes.reservations.get(p.reservation);
  if (res !== undefined) {
    res.status = "confirmed";
    res.order_id = r.body.id;
  }
  return { ...p, id: r.body.id as string, order: r.body };
}

const detail = async (id: string) => (await staff(MANAGER, "GET", `/v1/orders/${id}`)).body;
const ship = (id: string, lines: [number, number][], shipment = uuidv7()) =>
  internal("fulfilment", "POST", `/internal/v1/orders/${id}/shipments`, { shipment_id: shipment, lines: lines.map(([line_no, quantity]) => ({ line_no, quantity })) });

/** Runs the worker until nothing is due. */
async function work(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await admin.query(`UPDATE order_tasks SET next_attempt_at = now() WHERE done_at IS NULL AND next_attempt_at > now() AND attempts < 2`);
    if ((await worker.once()) === 0) {
      return;
    }
  }
}
/** Lets every waiting task run now, once. */
async function workNow(): Promise<void> {
  await admin.query(`UPDATE order_tasks SET next_attempt_at = now(), lease_until = CASE WHEN lease_owner IS NULL THEN NULL ELSE now() END WHERE done_at IS NULL`);
  await worker.once();
}

// ---------------------------------------------------------------------------- events in and out

interface Out {
  type: string;
  // biome-ignore lint: decoded messages are inspected loosely in tests
  data: any;
}

const EVENTS: Record<string, DescMessage> = {
  "commerceos.orders.order.placed.v1": OE.OrderPlacedSchema,
  "commerceos.orders.order.updated.v1": OE.OrderUpdatedSchema,
  "commerceos.orders.order.cancelled.v1": OE.OrderCancelledSchema,
  "commerceos.orders.cancellation.refused.v1": OE.CancellationRefusedSchema,
  "commerceos.orders.order.completed.v1": OE.OrderCompletedSchema,
  "commerceos.orders.return.requested.v1": OE.ReturnRequestedSchema,
  "commerceos.orders.return.approved.v1": OE.ReturnApprovedSchema,
  "commerceos.orders.return.rejected.v1": OE.ReturnRejectedSchema,
  "commerceos.orders.return.received.v1": OE.ReturnReceivedSchema,
  "commerceos.orders.return.closed.v1": OE.ReturnClosedSchema,
  "commerceos.orders.refund.requested.v1": OE.OrderRefundRequestedSchema,
  "commerceos.orders.refund.approved.v1": OE.OrderRefundApprovedSchema,
  "commerceos.orders.refund.rejected.v1": OE.OrderRefundRejectedSchema,
  "commerceos.orders.refund.completed.v1": OE.OrderRefundCompletedSchema,
  "commerceos.orders.refund.failed.v1": OE.OrderRefundFailedSchema,
  "commerceos.orders.store_credit.issued.v1": OE.StoreCreditIssuedSchema,
  "commerceos.orders.command.refused.v1": OE.CommandRefusedSchema,
  "commerceos.payments.command.request_refund.v1": PC.RequestRefundSchema,
  "commerceos.payments.command.capture.v1": PC.CaptureSchema,
  "commerceos.payments.command.void.v1": PC.VoidPaymentSchema,
};

async function outbox(partition: string, suffix = ""): Promise<Out[]> {
  const res = await admin.query<{ event_type: string; payload: Buffer }>(`SELECT event_type, payload FROM outbox_events WHERE partition_key = $1 AND event_type LIKE $2 ORDER BY id`, [partition, `%${suffix}`]);
  return res.rows.map((r) => {
    const schema = EVENTS[r.event_type];
    if (schema === undefined) {
      throw new Error(`unexpected event ${r.event_type}`);
    }
    return { type: r.event_type, data: fromBinary(schema, fromBinary(EnvelopeSchema, r.payload).data) };
  });
}
const types = async (partition: string) => (await outbox(partition)).map((e) => e.type.replace("commerceos.orders.", "").replace(".v1", ""));

function record<D extends DescMessage>(type: string, source: string, schema: D, data: MessageInitShape<D>, over: { id?: string; tenant?: string; merchant?: string } = {}): Buffer {
  return Buffer.from(
    toBinary(
      EnvelopeSchema,
      create(EnvelopeSchema, { id: over.id ?? uuidv7(), type, source, tenantId: over.tenant ?? T, merchantId: over.merchant ?? M, correlationId: uuidv7(), schemaVersion: 1, data: toBinary(schema, create(schema, data)) }),
    ),
  );
}

async function consume(handle: typeof onPayment, value: Buffer): Promise<boolean> {
  const done = await handleRecord(deps, { topic: "t", partition: 0, offset: 0n, value }, handle, new AbortController().signal);
  expect(skipped.splice(0)).toEqual([]);
  return done;
}

/** A payment whose totals the test moves, publishing what payments would. */
class Card {
  authorised: bigint;
  captured = 0n;
  refunded = 0n;
  status = "authorised";
  constructor(
    readonly id: string,
    amount: bigint,
    captured = false,
  ) {
    this.authorised = amount;
    if (captured) {
      this.captured = amount;
      this.status = "captured";
    }
  }
  private get payment() {
    return { paymentIntentId: this.id, currency: "BDT", amountMinor: this.authorised, authorisedMinor: this.authorised, capturedMinor: this.captured, refundedMinor: this.refunded, status: this.status };
  }
  commands = (what: string) => outbox(this.id, `command.${what}.v1`);

  /** Answers the last command of a kind, as payments would. */
  async capture(): Promise<void> {
    const c = (await this.commands("capture")).at(-1)?.data;
    this.captured += c.amountMinor;
    this.status = this.captured === this.authorised ? "captured" : "partially_captured";
    await consume(onPayment, record("commerceos.payments.capture.succeeded.v1", "payments", PE.PaymentCapturedSchema, { payment: this.payment, amountMinor: c.amountMinor, sourceId: c.sourceId }));
  }
  async declineCapture(attempt: number): Promise<void> {
    const c = (await this.commands("capture")).at(-1)?.data;
    await consume(onPayment, record("commerceos.payments.capture.failed.v1", "payments", PE.CaptureFailedSchema, { payment: this.payment, sourceId: c.sourceId, attempt, amountMinor: c.amountMinor, reasonCode: "card_declined" }));
  }
  async void(): Promise<void> {
    this.status = "voided";
    await consume(onPayment, record("commerceos.payments.intent.voided.v1", "payments", PE.PaymentVoidedSchema, { payment: this.payment, reasonCode: "order_cancelled" }));
  }
  /** Answers one refund command; returns the event so a test can deliver it again. */
  async refund(outcome: "succeeded" | "failed" | "outcome_unknown" = "succeeded", which = -1): Promise<Buffer> {
    const c = (await this.commands("request_refund")).at(which)?.data;
    if (outcome === "succeeded") {
      this.refunded += c.amountMinor;
    }
    const refund = { refundId: uuidv7(), requester: "orders", sourceId: c.sourceId, attempt: c.attempt, amountMinor: c.amountMinor, reasonCode: c.reasonCode };
    const schema = outcome === "succeeded" ? PE.RefundSucceededSchema : outcome === "failed" ? PE.RefundFailedSchema : PE.RefundOutcomeUnknownSchema;
    const value = record(`commerceos.payments.refund.${outcome}.v1`, "payments", schema, { payment: this.payment, refund, ...(outcome === "failed" ? { failureCode: "expired_card" } : {}) } as never);
    await consume(onPayment, value);
    return value;
  }
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: env("ORDERS_TEST_ADMIN_URL"), max: 4 });
  pool = newPool(env("ORDERS_TEST_APP_URL"), 20, () => undefined);
  maint = newPool(env("ORDERS_TEST_MAINT_URL"), 20, () => undefined, "svc_maintenance");
  fakes = new Fakes();
  await fakes.start();
  cfg = loadConfig({
    ORDERS_DATABASE_URL: "unused",
    ORDERS_MAINT_DATABASE_URL: "unused",
    ORDERS_GATEWAY_TOKEN: GATEWAY,
    ORDERS_SERVICE_TOKEN: SERVICE,
    ORDERS_PRICING_URL: fakes.url,
    ORDERS_PRICING_TOKEN: DOWNSTREAM_TOKEN,
    ORDERS_INVENTORY_URL: fakes.url,
    ORDERS_INVENTORY_TOKEN: DOWNSTREAM_TOKEN,
    ORDERS_PAYMENTS_URL: fakes.url,
    ORDERS_PAYMENTS_TOKEN: DOWNSTREAM_TOKEN,
    ORDERS_PII_KEYS: `test/1=${randomBytes(32).toString("base64")}`,
    ORDERS_CALL_TIMEOUT: "300ms",
    ORDERS_RETRY_BASE: "50ms",
  });
  const svc = services(cfg);
  worker = new Worker({ pool, maint, svc, cfg, log });
  deps = { pool, log, returnWindowMs: cfg.returnWindowMs };
  api = await buildApi({ pool, svc, cfg, log, ready: async () => void (await pool.query("SELECT 1")) });

  for (const [tenant, merchant] of [[T, M], [T, M2], [T2, uuidv7()]] as const) {
    await admin.query(`INSERT INTO replica_merchants VALUES ($1, $2, 'Asia/Dhaka', 'BDT', $3, 0, 'active', 1, $4, now())`, [tenant, merchant, THRESHOLD, uuidv7()]);
  }
  const bind = (id: string, role: string, merchant: string, type = "user") =>
    admin.query(
      `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7)`,
      [T, uuidv7(), type, id, role, merchant, uuidv7()],
    );
  await bind(MANAGER, "order_manager", M);
  await bind(AGENT, "support_agent", M);
  await bind(APPROVER, "approver", M);
  await bind(PACKER, "fulfilment_operator", M);
  await bind(RECONCILER, "reconciler", M);
  await bind(STRANGER, "admin", M2);
  await bind(BOT, "order_manager", M, "api_key");
  const product = (version: bigint, title: string) =>
    record("commerceos.catalog.product.updated.v1", "catalog", ProductUpdatedSchema, { product: { productId: VA, merchantId: M, version, title, variants: [{ variantId: VA, sku: "TEE-S" }, { variantId: VB, sku: "TEE-M" }] } });
  await consume(onProduct, product(2n, "Tee"));
  await consume(onProduct, product(1n, "Old name")); // late: the newer name stands
});

afterAll(async () => {
  await api?.close();
  await fakes?.stop();
  await Promise.allSettled([admin?.end(), pool?.end(), maint?.end()]);
});

beforeEach(() => fakes.reset());

describe("placing an order", () => {
  it("copies the quote, names the lines, seals the contact and says so once", async () => {
    const p = await place({ lines: [{ variant_id: VA, quantity: 2, unit: 1_000n, discount: -300n }, { variant_id: VB, quantity: 1, unit: 500n }], shipping: 100n, gifts: [400n] });
    expect(p.order).toMatchObject({ checkout_id: p.checkout, total_minor: "2300", order_status: "placed", payment_status: "authorised", fulfilment_status: "unfulfilled" });
    expect(p.order.lines[0]).toMatchObject({ sku: "TEE-S", title: "Tee", discount_minor: "-300", total_minor: "1700" });
    expect(p.order.tenders.map((t: { kind: string }) => t.kind)).toEqual(["provider", "stored_value"]);
    const again = await internal("checkout", "POST", "/internal/v1/orders", p.body);
    expect([again.status, again.body.id]).toEqual([200, p.id]);
    expect(await types(p.id)).toEqual(["order.placed"]);
    const raw = await admin.query(`SELECT contact_sealed, d::text AS row FROM order_details d WHERE order_id = $1`, [p.id]);
    expect(raw.rows[0].contact_sealed.includes(Buffer.from("alice@example.test"))).toBe(false);
    const events = await admin.query(`SELECT string_agg(encode(payload, 'escape'), '') AS all FROM outbox_events WHERE partition_key = $1`, [p.id]);
    expect(events.rows[0].all).not.toContain("alice@example.test");
  });

  it("keeps what the shopper chose and says it in every event", async () => {
    const chosen = async (method: string | undefined) => {
      const p = prepare();
      const body = method === undefined ? p.body : { ...p.body, fulfilment_method: method };
      const r = await internal("checkout", "POST", "/internal/v1/orders", body);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const [placed] = await outbox(r.body.id);
      return { body, id: r.body.id as string, stored: r.body.fulfilment_method, said: placed?.data.order.fulfilmentMethod };
    };
    expect(await chosen("ship")).toMatchObject({ stored: "ship", said: "ship" });
    expect(await chosen(undefined)).toMatchObject({ stored: null, said: "" });
    const p = await chosen("pickup");
    expect(p).toMatchObject({ stored: "pickup", said: "pickup" });
    expect((await staff(MANAGER, "GET", `/v1/orders/${p.id}`)).body.fulfilment_method).toBe("pickup");
    // It is part of what was ordered.
    expect((await internal("checkout", "POST", "/internal/v1/orders", { ...p.body, fulfilment_method: "ship" })).body.code).toBe("checkout_already_ordered");
    await expect(admin.query(`UPDATE orders SET fulfilment_method = 'ship' WHERE id = $1`, [p.id])).rejects.toThrow();
  });

  it("refuses the same checkout with a different order, but not with a corrected contact", async () => {
    const p = await place();
    expect(await internal("checkout", "POST", "/internal/v1/orders", { ...p.body, reservation_id: uuidv7() })).toMatchObject({ status: 409, body: { code: "checkout_already_ordered" } });
    expect((await internal("checkout", "POST", "/internal/v1/orders", { ...p.body, contact: { email: "a2@example.test", name: "A" } })).status).toBe(200);
  });

  it("twenty copies at once make one order", async () => {
    const p = prepare();
    const all = await Promise.all(Array.from({ length: 20 }, () => internal("checkout", "POST", "/internal/v1/orders", p.body)));
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(all.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await types(all[0]?.body.id)).toEqual(["order.placed"]);
  });

  it("a recorded no is final: a late PlaceOrder is refused (INV-CK-1)", async () => {
    const p = prepare();
    expect((await internal("checkout", "GET", `/internal/v1/orders/by-checkout/${p.checkout}`)).status).toBe(404);
    expect(await internal("checkout", "POST", "/internal/v1/orders", p.body)).toMatchObject({ status: 409, body: { code: "checkout_closed" } });
    expect((await internal("checkout", "GET", `/internal/v1/orders/by-checkout/${p.checkout}`)).status).toBe(404);
    const q = await place();
    expect((await internal("checkout", "GET", `/internal/v1/orders/by-checkout/${q.checkout}`)).body.id).toBe(q.id);
    expect((await internal("support", "GET", `/internal/v1/orders/by-checkout/${uuidv7()}`)).status).toBe(403);
  });

  it("asking and placing at the same time leaves an order or a no, never both", async () => {
    for (let i = 0; i < 10; i++) {
      const p = prepare();
      const [placed, asked] = await Promise.all([internal("checkout", "POST", "/internal/v1/orders", p.body), internal("checkout", "GET", `/internal/v1/orders/by-checkout/${p.checkout}`)]);
      expect([[201, 200], [409, 404]]).toContainEqual([placed.status, asked.status]);
    }
  });

  it("trusts pricing and payments, not the request", async () => {
    const bad = async (change: (p: ReturnType<typeof prepare>) => object | void, code: string) => {
      const p = prepare();
      const body = change(p) ?? p.body;
      expect(await internal("checkout", "POST", "/internal/v1/orders", body)).toMatchObject({ status: 422, body: { code } });
    };
    await bad((p) => ({ ...p.body, quote_hash: "0".repeat(64) }), "quote_mismatch");
    await bad((p) => ({ ...p.body, quote_total_minor: "100", tenders: [{ ...p.body.tenders[0], amount_minor: "100" }] }), "quote_mismatch");
    await bad((p) => ({ ...p.body, quote_id: uuidv7() }), "quote_refused");
    await bad((p) => void Object.assign(fakes.intents.get(p.intent) ?? {}, { status: "requires_payment_method", authorised_minor: 0n }), "payment_not_held");
    await bad((p) => void Object.assign(fakes.intents.get(p.intent) ?? {}, { checkout_id: uuidv7() }), "payment_mismatch");
    await bad((p) => void Object.assign(fakes.quotes.get(p.body.quote_id) ?? {}, { shipping_minor: 5n }), "quote_inconsistent");
    expect((await internal("checkout", "POST", "/internal/v1/orders", { ...prepare().body, extra: 1 })).status).toBe(400);
  });

  it("an unknown answer or a lagging replica places nothing and can be retried", async () => {
    const p = prepare();
    fakes.script("quote", { hang: true });
    expect((await internal("checkout", "POST", "/internal/v1/orders", p.body)).status).toBe(503);
    fakes.script("intent", { status: 500 });
    expect((await internal("checkout", "POST", "/internal/v1/orders", p.body)).status).toBe(503);
    expect((await internal("checkout", "POST", "/internal/v1/orders", p.body)).status).toBe(201);
    const q = prepare({ lines: [{ variant_id: uuidv7(), quantity: 1, unit: 10n }] });
    expect(await internal("checkout", "POST", "/internal/v1/orders", q.body)).toMatchObject({ status: 503, body: { code: "catalog_lagging" } });
  });

  it("a payment event that beats its order is not lost", async () => {
    const p = prepare();
    const card = new Card(p.intent, p.card);
    card.captured = p.card;
    card.status = "captured";
    await consume(onPayment, record("commerceos.payments.capture.succeeded.v1", "payments", PE.PaymentCapturedSchema, { payment: { paymentIntentId: p.intent, authorisedMinor: p.card, capturedMinor: p.card, status: "captured" } }));
    const r = await internal("checkout", "POST", "/internal/v1/orders", p.body);
    expect(r.body).toMatchObject({ payment_status: "captured" });
  });

  it("a free order needs no payment", async () => {
    const p = await place({ lines: [{ variant_id: VA, quantity: 1, unit: 100n, discount: -100n }] });
    expect(p.order.tenders).toEqual([]);
    expect((await staff(MANAGER, "POST", `/v1/orders/${p.id}/cancel`)).status).toBe(202);
    await work();
    expect((await detail(p.id)).order_status).toBe("cancelled");
  });
});

describe("shipping and capture (S7)", () => {
  it("charges each parcel, gift card first, to exactly the card's share", async () => {
    const p = await place({ lines: [{ variant_id: VA, quantity: 3, unit: 333n }, { variant_id: VB, quantity: 1, unit: 1_000n }], shipping: 60n, gifts: [700n] });
    const card = new Card(p.intent, p.card);
    expect((await ship(p.id, [[1, 1]])).body.fulfilment_status).toBe("partially_fulfilled");
    expect(await card.commands("capture")).toHaveLength(0); // 333 + 60 is covered by the gift card
    await ship(p.id, [[1, 1], [2, 1]]);
    expect((await card.commands("capture")).at(-1)?.data).toMatchObject({ amountMinor: 1_026n, attempt: 1, final: false, currency: "BDT", orderId: p.id });
    await card.capture();
    expect((await detail(p.id)).payment_status).toBe("partially_captured");
    await ship(p.id, [[1, 1]]);
    expect((await card.commands("capture")).at(-1)?.data).toMatchObject({ amountMinor: 333n, final: true });
    await card.capture();
    expect(await detail(p.id)).toMatchObject({ payment_status: "captured", fulfilment_status: "fulfilled" });
  });

  it("records a parcel once, never more than was ordered, and only for fulfilment", async () => {
    const p = await place();
    const id = uuidv7();
    const all = await Promise.all(Array.from({ length: 8 }, () => ship(p.id, [[1, 1]], id)));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect((await detail(p.id)).lines[0].fulfilled_qty).toBe(1);
    expect((await ship(p.id, [[1, 2]], id)).body.code).toBe("shipment_mismatch");
    expect((await ship(p.id, [[1, 2]])).body.code).toBe("over_shipped");
    expect((await internal("support", "POST", `/internal/v1/orders/${p.id}/shipments`, { shipment_id: uuidv7(), lines: [{ line_no: 1, quantity: 1 }] })).status).toBe(403);
    expect(await new Card(p.intent, p.card).commands("capture")).toHaveLength(1);
  });

  it("asks for nothing when the money was captured at placement", async () => {
    const p = await place({ captured: true });
    expect((await ship(p.id, [[1, 2]])).body).toMatchObject({ payment_status: "captured", fulfilment_status: "fulfilled" });
    expect(await new Card(p.intent, p.card).commands("capture")).toHaveLength(0);
  });

  it("a declined capture waits for a person, and only its own attempt answers it", async () => {
    const p = await place();
    const card = new Card(p.intent, p.card);
    await ship(p.id, [[1, 2]]);
    await card.declineCapture(1);
    const failed = (await staff(MANAGER, "GET", `/v1/merchants/${M}/captures/failed`)).body.items.find((c: { order_id: string }) => c.order_id === p.id);
    expect(failed).toMatchObject({ status: "failed", failure_code: "card_declined", attempt: 1, order_number: (await detail(p.id)).order_number, currency: "BDT" });
    expect((await staff(AGENT, "POST", `/v1/captures/${failed.shipment_id}/retry`)).status).toBe(403);
    expect((await staff(MANAGER, "POST", `/v1/captures/${failed.shipment_id}/retry`)).body).toMatchObject({ status: "requested", attempt: 2 });
    await card.declineCapture(1); // a late copy of the first answer
    expect((await detail(p.id)).captures[0].status).toBe("requested");
    await card.capture();
    expect((await detail(p.id)).captures[0].status).toBe("succeeded");
  });
});

describe("cancellation (S5)", () => {
  it("frees the stock, voids the card, gives the gift card back, then is cancelled", async () => {
    const p = await place({ gifts: [500n] });
    const card = new Card(p.intent, p.card);
    expect((await shop(ALICE, "POST", `/v1/storefront/orders/${p.id}/cancel`)).body).toEqual({ order_id: p.id, status: "requested" });
    expect((await detail(p.id)).order_status).toBe("placed");
    await work();
    expect(fakes.reservations.get(p.reservation)?.status).toBe("released");
    expect(await detail(p.id)).toMatchObject({ order_status: "cancellation_pending", refunds: [{ source: "cancellation", status: "succeeded", amount_minor: "500" }] });
    expect(fakes.redeemed.get(p.gifts[0] ?? "")).toBe(0n);
    expect(await card.commands("void")).toHaveLength(1);
    await card.void();
    expect(await detail(p.id)).toMatchObject({ order_status: "cancelled", payment_status: "voided", cancellation: { status: "done" } });
    expect((await outbox(p.id, "order.cancelled.v1"))[0]?.data).toMatchObject({ reasonCode: "customer_request" });
    expect((await ship(p.id, [[1, 1]])).body.code).toBe("order_not_open");
    expect((await staff(MANAGER, "POST", `/v1/orders/${p.id}/cancel`)).status).toBe(202); // asking again is harmless
  });

  it("refunds captured money, over the threshold only with a second person, who cannot refuse", async () => {
    const p = await place({ lines: [{ variant_id: VA, quantity: 1, unit: 9_000n }], captured: true });
    const card = new Card(p.intent, p.card, true);
    await staff(MANAGER, "POST", `/v1/orders/${p.id}/cancel`, { reason_code: "fraud_suspected" });
    await work();
    expect(await card.commands("void")).toHaveLength(0);
    expect(await card.commands("request_refund")).toHaveLength(0);
    const refund = (await detail(p.id)).refunds[0];
    expect(refund).toMatchObject({ status: "pending_approval", requested_by: MANAGER });
    expect((await staff(APPROVER, "POST", `/v1/refunds/${refund.id}/reject`, { reason: "keep it" })).body.code).toBe("cancellation_refund");
    expect((await staff(APPROVER, "POST", `/v1/refunds/${refund.id}/approve`)).body.status).toBe("processing");
    await card.refund("failed");
    expect(await detail(p.id)).toMatchObject({ order_status: "cancellation_pending", refunds: [{ status: "failed" }] });
    expect((await staff(MANAGER, "POST", `/v1/refunds/${refund.id}/retry`)).body.allocations[0]).toMatchObject({ status: "requested", attempt: 2 });
    await card.refund();
    expect(await detail(p.id)).toMatchObject({ order_status: "cancelled", payment_status: "refunded" });
  });

  it("refunds a capture that landed after the void was asked for", async () => {
    const p = await place();
    const card = new Card(p.intent, p.card);
    await staff(MANAGER, "POST", `/v1/orders/${p.id}/cancel`);
    await work();
    card.captured = p.card;
    card.status = "captured";
    await consume(onPayment, record("commerceos.payments.capture.succeeded.v1", "payments", PE.PaymentCapturedSchema, { payment: { paymentIntentId: p.intent, authorisedMinor: p.card, capturedMinor: p.card, status: "captured" } }));
    expect(await card.commands("request_refund")).toHaveLength(1);
    await card.refund();
    expect((await detail(p.id)).order_status).toBe("cancelled");
  });

  it("inventory decides a race with a parcel", async () => {
    const p = await place();
    await staff(MANAGER, "POST", `/v1/orders/${p.id}/cancel`);
    Object.assign(fakes.reservations.get(p.reservation) ?? {}, { shipped: true });
    await work();
    expect(await detail(p.id)).toMatchObject({ order_status: "placed", cancellation: { status: "refused", refusal_code: "already_shipped" } });
    // Whoever asked was told yes, so the later no is an event of its own.
    expect(await outbox(p.id, "cancellation.refused.v1")).toHaveLength(1);
    expect((await ship(p.id, [[1, 2]])).status).toBe(200);
    expect((await shop(ALICE, "POST", `/v1/storefront/orders/${p.id}/cancel`)).body.code).toBe("already_shipped");
  });

  it("waits out an unknown answer and a reservation checkout has not confirmed yet", async () => {
    const p = await place();
    fakes.script("cancel", { hang: true }, { lose: true }, { status: 401 });
    await staff(MANAGER, "POST", `/v1/orders/${p.id}/cancel`);
    for (let i = 0; i < 3; i++) {
      await workNow();
      expect((await detail(p.id)).cancellation.status).toBe("requested");
    }
    await workNow();
    expect((await detail(p.id)).cancellation.status).toBe("settling");

    const q = await place();
    Object.assign(fakes.reservations.get(q.reservation) ?? {}, { status: "held" });
    await staff(MANAGER, "POST", `/v1/orders/${q.id}/cancel`);
    for (let i = 0; i < 6; i++) {
      await workNow();
    }
    expect(fakes.reservations.get(q.reservation)?.status).toBe("released");
    expect((await detail(q.id)).order_status).toBe("cancellation_pending");
  });
});

describe("refunds (INV-O-3, INV-O-5)", () => {
  const ask = (who: string, id: string, amount: bigint, over: object = {}, k = key()) => staff(who, "POST", `/v1/orders/${id}/refunds`, { amount_minor: amount.toString(), currency: "BDT", reason: "damaged on arrival", ...over }, k);

  it("goes back to the card first, then the gift cards, last used first", async () => {
    const p = await place({ lines: [{ variant_id: VA, quantity: 4, unit: 1_000n }], gifts: [600n, 400n], captured: true });
    const card = new Card(p.intent, p.card, true);
    const r = await ask(AGENT, p.id, 3_700n);
    expect(r.status).toBe(201);
    expect(r.body.allocations.map((a: { tender_index: number; amount_minor: string }) => [a.tender_index, a.amount_minor])).toEqual([[1, "3000"], [2, "300"], [3, "400"]]);
    await card.refund();
    fakes.script("refund-credit", { lose: true });
    await work();
    await workNow();
    expect(await detail(p.id)).toMatchObject({ payment_status: "partially_refunded", refundable_minor: "300", refunds: [{ status: "succeeded" }] });
    expect([...fakes.refundCredits.values()].filter((c) => p.gifts.includes(c.account)).reduce((a, c) => a + c.amount, 0n)).toBe(700n);
    expect((await ask(AGENT, p.id, 301n)).body).toMatchObject({ code: "exceeds_refundable", refundable_minor: "300" });
  });

  it("the same key makes one refund, and another key cannot take the same money", async () => {
    const p = await place({ captured: true });
    const k = key();
    const same = await Promise.all(Array.from({ length: 6 }, () => ask(AGENT, p.id, 1_500n, {}, k)));
    expect(new Set(same.map((r) => r.body.id)).size).toBe(1);
    expect((await ask(AGENT, p.id, 100n, {}, k)).body.code).toBe("idempotency_key_reused");
    expect((await ask(AGENT, p.id, 100n, {}, {} as never)).status).toBe(428);
    const race = await Promise.all(Array.from({ length: 6 }, () => ask(AGENT, p.id, 400n)));
    expect(race.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await new Card(p.intent, p.card).commands("request_refund")).toHaveLength(2);
  });

  it("goodwill needs a second person", async () => {
    const p = await place({ captured: true });
    const r = await ask(APPROVER, p.id, 100n);
    expect(r.status).toBe(403); // an approver does not ask
    const g = await ask(MANAGER, p.id, 100n, { goodwill: true });
    expect(g.body).toMatchObject({ status: "pending_approval", source: "goodwill" });
    expect((await staff(APPROVER, "GET", `/v1/merchants/${M}/refunds/pending`)).body.items.find((x: { id: string }) => x.id === g.body.id)).toMatchObject({ order_number: (await detail(p.id)).order_number, currency: "BDT" });
    expect((await staff(MANAGER, "POST", `/v1/refunds/${g.body.id}/approve`)).status).toBe(403);
    await admin.query(`UPDATE replica_role_bindings SET role = 'admin' WHERE principal_id = $1`, [MANAGER]);
    expect((await staff(MANAGER, "POST", `/v1/refunds/${g.body.id}/approve`)).body.code).toBe("four_eyes");
    await admin.query(`UPDATE replica_role_bindings SET role = 'order_manager' WHERE principal_id = $1`, [MANAGER]);
    expect((await staff(APPROVER, "POST", `/v1/refunds/${g.body.id}/reject`, { reason: "not justified" })).body.status).toBe("rejected");
    expect((await detail(p.id)).refundable_minor).toBe("2000");
  });

  it("a large refund split into small ones still needs a second person", async () => {
    const p = await place({ lines: [{ variant_id: VA, quantity: 1, unit: 20_000n }], captured: true });
    expect((await ask(AGENT, p.id, 3_000n)).body.status).toBe("processing");
    expect((await ask(AGENT, p.id, 2_000n)).body.status).toBe("processing");
    const over = (await ask(AGENT, p.id, 1n)).body;
    expect(over.status).toBe("pending_approval");
    await staff(APPROVER, "POST", `/v1/refunds/${over.id}/approve`);
    expect((await ask(AGENT, p.id, 1n)).body.status).toBe("pending_approval"); // one approval covers one refund
  });

  it("an unknown outcome changes nothing, a late answer to an old attempt is ignored, a repeat is harmless", async () => {
    const p = await place({ captured: true });
    const card = new Card(p.intent, p.card, true);
    const id = (await ask(AGENT, p.id, 1_000n)).body.id;
    await card.refund("outcome_unknown");
    expect((await detail(p.id)).refunds[0]).toMatchObject({ status: "processing", allocations: [{ status: "requested", outcome_unknown_at: expect.any(String) }] });
    expect((await staff(AGENT, "POST", `/v1/refunds/${id}/retry`)).body.code).toBe("wrong_status");
    const first = await card.refund("failed");
    await staff(AGENT, "POST", `/v1/refunds/${id}/retry`);
    await consume(onPayment, first);
    await card.refund("failed", 0); // attempt 1 again, as a new message
    expect((await detail(p.id)).refunds[0].status).toBe("processing");
    const done = await card.refund();
    await consume(onPayment, done);
    expect(await detail(p.id)).toMatchObject({ refunds: [{ status: "succeeded" }], tenders: [{ refunded_minor: "1000" }] });
    expect(await outbox(p.id, "refund.completed.v1")).toHaveLength(1);
  });

  it("shows support what became of refunds, returns and a cancellation, without anyone's words", async () => {
    const read = async (service: string, id: string) =>
      (await call("GET", `/internal/v1/orders/${id}`, { authorization: `Bearer ${SERVICE}`, "x-tenant-id": T, "x-caller-service": service, "x-merchant-id": M })).body;
    const p = await place({ captured: true });
    await ask(AGENT, p.id, 1_000n);
    await ship(p.id, [[1, 1]]);
    await consume(onCommand, record("commerceos.orders.command.create_return.v1", "support", OC.CreateReturnSchema, { orderId: p.id, requestedBy: AGENT, lines: [{ lineNo: 1, quantity: 1 }], method: "drop_off", reason: "call me on 0170" }));
    const seen = await read("support", p.id);
    const own = await detail(p.id);
    expect(Object.keys(seen.refunds[0]).sort()).toEqual(["allocations", "amount_minor", "created_at", "destination", "id", "requires_approval", "return_id", "source", "status"]);
    expect(seen.refunds[0]).toMatchObject({ id: own.refunds[0].id, status: own.refunds[0].status, allocations: [{ tender_index: own.refunds[0].allocations[0].tender_index, amount_minor: "1000" }] });
    expect(Object.keys(seen.returns[0]).sort()).toEqual(["closed_at", "id", "lines", "method", "requested_at", "resolution", "status"]);
    expect(seen.returns[0]).toMatchObject({ id: own.returns[0].id, status: "requested", lines: [{ line_no: 1, quantity: 1, received_qty: 0 }] });
    expect(JSON.stringify(seen)).not.toContain("call me on");
    expect(await read("fulfilment", p.id)).not.toHaveProperty("refunds");

    const q = await place();
    await staff(MANAGER, "POST", `/v1/orders/${q.id}/cancel`);
    expect((await read("support", q.id)).cancellation).toEqual({ status: "requested", reason_code: expect.any(String), refusal_code: null, requested_at: expect.any(String), finished_at: null });
  });

  it("only the payment that was asked can answer for a refund", async () => {
    const p = await place({ captured: true });
    const other = await place({ captured: true });
    await ask(AGENT, p.id, 1_000n);
    const c = (await new Card(p.intent, p.card).commands("request_refund")).at(-1)?.data;
    await consume(onPayment, record("commerceos.payments.refund.succeeded.v1", "payments", PE.RefundSucceededSchema, {
      payment: { paymentIntentId: other.intent, authorisedMinor: other.card, capturedMinor: other.card, status: "captured" },
      refund: { requester: "orders", sourceId: c.sourceId, attempt: 1, amountMinor: 1_000n },
    }));
    expect((await detail(p.id)).refunds[0].status).toBe("processing");
  });

  it("a record that fails for now is handled again, one that can never apply is passed over", async () => {
    let calls = 0;
    const flaky = async () => {
      if (++calls === 1) {
        throw new Error("the database is down");
      }
    };
    expect(await handleRecord(deps, { topic: "t", partition: 0, offset: 0n, value: undefined }, flaky, new AbortController().signal)).toBe(true);
    expect(calls).toBe(2);
    expect(await handleRecord(deps, { topic: "t", partition: 0, offset: 0n, value: Buffer.from("junk") }, onPayment, new AbortController().signal)).toBe(true);
    expect(skipped.splice(0)).toHaveLength(1);
  });

  it("a refund made at the provider counts against what is left", async () => {
    const p = await place({ captured: true });
    await consume(onPayment, record("commerceos.payments.refund.succeeded.v1", "payments", PE.RefundSucceededSchema, {
      payment: { paymentIntentId: p.intent, authorisedMinor: p.card, capturedMinor: p.card, refundedMinor: 1_800n, status: "captured" },
      refund: { requester: "exceptions", sourceId: uuidv7(), attempt: 1, amountMinor: 1_800n },
    }));
    expect((await ask(AGENT, p.id, 201n)).body.code).toBe("exceeds_refundable");
  });

  it("waits for checkout to redeem the gift card before giving it back", async () => {
    const p = await place({ lines: [{ variant_id: VA, quantity: 1, unit: 800n }], gifts: [800n] });
    fakes.redeemed.set(p.gifts[0] ?? "", 0n);
    await ask(AGENT, p.id, 800n);
    await workNow();
    expect((await detail(p.id)).refunds[0].status).toBe("processing");
    fakes.redeemed.set(p.gifts[0] ?? "", 800n);
    await workNow();
    expect((await detail(p.id)).refunds[0].status).toBe("succeeded");
  });
});

describe("returns (S6)", () => {
  const goods = { lines: [{ variant_id: VA, quantity: 3, unit: 1_000n, discount: -1n }, { variant_id: VB, quantity: 1, unit: 500n }] };
  async function shipped(s: Setup = {}) {
    const p = await place({ ...goods, ...s });
    const card = new Card(p.intent, p.card, s.captured === true);
    await ship(p.id, p.order.lines.map((l: { line_no: number; quantity: number }) => [l.line_no, l.quantity]));
    if (s.captured !== true && p.intent !== "") {
      await card.capture();
    }
    return { ...p, card };
  }
  const ret = (id: string, lines: [number, number][], k = key()) =>
    shop(ALICE, "POST", `/v1/storefront/orders/${id}/returns`, { lines: lines.map(([line_no, quantity]) => ({ line_no, quantity })), method: "ship_back", reason: "too small" }, k);
  async function inspected(id: string, lines: [number, number][], restock = true) {
    const r = (await ret(id, lines)).body.id as string;
    expect((await staff(MANAGER, "POST", `/v1/returns/${r}/approve`)).status).toBe(200);
    expect((await staff(PACKER, "POST", `/v1/returns/${r}/receive`, { lines: lines.map(([line_no, quantity]) => ({ line_no, quantity })) })).status).toBe(200);
    expect((await staff(PACKER, "POST", `/v1/returns/${r}/inspect`, { lines: lines.map(([line_no]) => ({ line_no, restock })) })).status).toBe(200);
    return r;
  }
  const settle = (r: string, body: object = { resolution: "refund" }) => staff(MANAGER, "POST", `/v1/returns/${r}/settle`, body);

  it("refunds what the units cost, restocks them, and closes when both are seen", async () => {
    const p = await shipped();
    const r = await inspected(p.id, [[1, 1], [2, 1]]);
    expect((await detail(p.id)).fulfilment_status).toBe("returned_partially");
    expect((await settle(r)).body).toMatchObject({ return: { status: "settling" }, refund: { amount_minor: "1499", status: "processing", source: "return" } });
    await p.card.refund();
    expect((await detail(p.id)).returns[0].status).toBe("settling"); // the restock is still out
    await work();
    expect((await detail(p.id)).returns[0]).toMatchObject({ status: "closed", resolution: "refund" });
    expect([...fakes.restocks].filter(([k]) => k.startsWith(`return:${r}:`)).map(([, v]) => v.quantity)).toEqual([1, 1]);
    // The rest of line 1 gives back the rest of what it cost.
    const r2 = await inspected(p.id, [[1, 2]], false);
    expect((await settle(r2)).body.refund.amount_minor).toBe("2000");
    await p.card.refund();
    expect(await detail(p.id)).toMatchObject({ payment_status: "refunded", fulfilment_status: "returned", refundable_minor: "0" });
    expect((await outbox(p.id, "return.closed.v1"))).toHaveLength(2);
  });

  it("asks back no more than was shipped, within the window, and only your own", async () => {
    const p = await shipped();
    expect((await ret(p.id, [[1, 4]])).body.code).toBe("exceeds_shipped");
    const both = await Promise.all([ret(p.id, [[1, 2]]), ret(p.id, [[1, 2]])]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await shop(BOB, "POST", `/v1/storefront/orders/${p.id}/returns`, { lines: [{ line_no: 2, quantity: 1 }], method: "drop_off", reason: "mine now" }, key())).status).toBe(404);
    await admin.query(`UPDATE orders SET last_shipped_at = now() - interval '31 days' WHERE id = $1`, [p.id]);
    expect((await ret(p.id, [[2, 1]])).body.code).toBe("return_window_closed");
  });

  it("store credit goes to the customer's account, never a guest's", async () => {
    const p = await shipped();
    const r = await inspected(p.id, [[2, 1]], false);
    expect((await settle(r, { resolution: "store_credit" })).body.refund).toMatchObject({ destination: "store_credit", amount_minor: "500" });
    await work();
    expect((await detail(p.id)).returns[0].status).toBe("closed");
    expect((await outbox(p.id, "store_credit.issued.v1"))[0]?.data).toMatchObject({ customerId: ALICE, amountMinor: 500n });
    expect((await detail(p.id)).refundable_minor).toBe("2999");
    expect(await p.card.commands("request_refund")).toHaveLength(0);
    expect((await settle(r)).status).toBe(409);
  });

  it("a declined refund sends the return back for another decision", async () => {
    const p = await shipped();
    const r = await inspected(p.id, [[1, 1]], false);
    const refund = (await settle(r)).body.refund.id;
    await p.card.refund("failed");
    expect((await detail(p.id)).returns[0].status).toBe("inspected");
    expect((await staff(MANAGER, "POST", `/v1/refunds/${refund}/retry`)).body.code).toBe("settle_again");
    expect((await settle(r, { resolution: "store_credit", amount_minor: "900" })).body.refund.amount_minor).toBe("900");
    await work();
    expect((await detail(p.id)).returns[0].status).toBe("closed");
  });

  it("does not refund goods whose capture has not succeeded, nor more than they cost", async () => {
    const p = await place(goods);
    await ship(p.id, [[1, 3], [2, 1]]);
    const r = await inspected(p.id, [[2, 1]], false);
    expect((await settle(r)).body.code).toBe("capture_pending");
    await new Card(p.intent, p.card).capture();
    expect((await settle(r, { resolution: "refund", amount_minor: "501" })).body.code).toBe("exceeds_returned");
    expect((await settle(r, { resolution: "exchange" })).body.code).toBe("not_available");
  });

  it("a rejected return frees its units; a restock inventory refuses does not hold the shopper up", async () => {
    const p = await shipped();
    const a = (await ret(p.id, [[2, 1]])).body.id;
    expect((await staff(MANAGER, "POST", `/v1/returns/${a}/reject`, { reason: "worn and washed" })).body.status).toBe("rejected");
    const b = await inspected(p.id, [[2, 1]]);
    fakes.script("restock", { status: 422, code: "archived_item" });
    await work();
    await settle(b);
    await p.card.refund();
    const d = await detail(p.id);
    expect(d.returns[1].status).toBe("closed");
    expect(d.timeline.map((e: { kind: string }) => e.kind)).toContain("restock_failed");
  });

  it("a parcel that was never paid for does not block a return, but a person names the amount", async () => {
    const p = await place(goods);
    const card = new Card(p.intent, p.card);
    await ship(p.id, [[1, 3]]);
    await card.capture();
    await ship(p.id, [[2, 1]]);
    await card.declineCapture(1);
    const r = await inspected(p.id, [[1, 1]], false);
    expect((await settle(r)).body).toMatchObject({ code: "amount_required", max_minor: "999" });
    expect((await settle(r, { resolution: "refund", amount_minor: "999" })).body.refund.amount_minor).toBe("999");
    await card.refund();
    expect((await detail(p.id)).returns[0].status).toBe("closed");
    const r2 = await inspected(p.id, [[2, 1]], false);
    expect((await settle(r2, { resolution: "refund", amount_minor: "0" })).body).toMatchObject({ return: { status: "closed" }, refund: null });
  });

  it("never closes for less because another refund holds the money for now", async () => {
    const p = await shipped({ lines: [{ variant_id: VA, quantity: 1, unit: 900n }] });
    const g = (await staff(MANAGER, "POST", `/v1/orders/${p.id}/refunds`, { amount_minor: "900", currency: "BDT", goodwill: true, reason: "sorry for this" }, key())).body.id;
    const r = await inspected(p.id, [[1, 1]], false);
    expect((await settle(r)).body).toMatchObject({ code: "amount_required", max_minor: "0" });
    expect((await detail(p.id)).returns[0].status).toBe("inspected");
    await staff(APPROVER, "POST", `/v1/refunds/${g}/reject`, { reason: "the return covers it" });
    expect((await settle(r)).body.refund.amount_minor).toBe("900");
  });

  it("goods that never came end the return, and those that came short can be returned again", async () => {
    const p = await shipped();
    const a = (await ret(p.id, [[1, 3]])).body.id;
    await staff(MANAGER, "POST", `/v1/returns/${a}/approve`);
    expect((await ret(p.id, [[1, 1]])).body.code).toBe("exceeds_shipped");
    expect((await staff(MANAGER, "POST", `/v1/returns/${a}/reject`, { reason: "never arrived" })).body.status).toBe("rejected");
    const b = (await ret(p.id, [[1, 3]])).body.id;
    await staff(MANAGER, "POST", `/v1/returns/${b}/approve`);
    await staff(PACKER, "POST", `/v1/returns/${b}/receive`, { lines: [{ line_no: 1, quantity: 1 }] });
    expect((await ret(p.id, [[1, 3]])).body.code).toBe("exceeds_shipped");
    expect((await ret(p.id, [[1, 2]])).status).toBe(201);
  });

  it("returns settled in any order give back exactly what the line cost", async () => {
    const p = await shipped({ lines: [{ variant_id: VA, quantity: 3, unit: 1_000n, discount: -2_900n }] }); // 100 for three
    const all = [await inspected(p.id, [[1, 1]], false), await inspected(p.id, [[1, 1]], false), await inspected(p.id, [[1, 1]], false)];
    const back: bigint[] = [];
    for (const r of all.reverse()) {
      back.push(BigInt((await settle(r)).body.refund.amount_minor));
      await p.card.refund();
    }
    expect(back).toEqual([33n, 33n, 34n]);
    expect((await detail(p.id)).payment_status).toBe("refunded");
  });

  it("an order completes when its window closes, unless something is open", async () => {
    const p = await shipped();
    const q = await shipped();
    await ret(q.id, [[1, 1]]);
    await admin.query(`UPDATE orders SET last_shipped_at = now() - interval '31 days' WHERE id = ANY($1::uuid[])`, [[p.id, q.id]]);
    await worker.once();
    expect((await detail(p.id)).order_status).toBe("completed");
    expect((await detail(q.id)).order_status).toBe("placed");
    expect(await outbox(p.id, "order.completed.v1")).toHaveLength(1);
    // Listed as due, but another parcel left before the worker took the lock.
    const late = await shipped();
    const w = worker as unknown as { completeOne(tx: Tx, tenant: string, id: string): Promise<void> };
    await inTenant(pool, T, (tx) => w.completeOne(tx, T, late.id));
    expect((await detail(late.id)).order_status).toBe("placed");
  });
});

describe("commands from support and exceptions", () => {
  const refund = (orderId: string, over: object = {}, source = "support", id = uuidv7()) =>
    record("commerceos.orders.command.request_order_refund.v1", source, OC.RequestOrderRefundSchema, { orderId, requestedBy: AGENT, sourceId: uuidv7(), amountMinor: 300n, currency: "BDT", reason: "late delivery", ...over }, { id });

  it("carries out a refund once, and a resolution once whatever the message", async () => {
    const p = await place({ captured: true });
    const m = refund(p.id);
    await consume(onCommand, m);
    await consume(onCommand, m);
    const sourceId = uuidv7();
    await consume(onCommand, refund(p.id, { requestedBy: RECONCILER, sourceId }, "exceptions"));
    await consume(onCommand, refund(p.id, { requestedBy: RECONCILER, sourceId }, "exceptions"));
    expect((await detail(p.id)).refunds.map((r: { source: string }) => r.source)).toEqual(["support", "exception"]);
    expect((await outbox(p.id, "refund.requested.v1")).at(-1)?.data.refund.idempotencyKey).toBe(`exception:${sourceId}`);
  });

  it("answers what it will not do, and changes nothing", async () => {
    const p = await place({ captured: true });
    const refused = async (m: Buffer, orderID = p.id) => {
      expect(await consume(onCommand, m)).toBe(true);
      return (await outbox(orderID, "command.refused.v1")).at(-1)?.data.reasonCode;
    };
    expect(await refused(refund(p.id, { requestedBy: BOT }))).toBe("not_found"); // an API key is nobody's person
    expect(await refused(refund(p.id, { requestedBy: STRANGER }))).toBe("not_found");
    expect(await refused(refund(p.id, { requestedBy: PACKER }))).toBe("forbidden");
    expect(await refused(refund(p.id, { amountMinor: 9_999n }))).toBe("exceeds_refundable");
    expect(await refused(refund(p.id, { currency: "USD" }))).toBe("currency_mismatch");
    expect(await refused(refund(p.id, { requestedBy: "assistant" }))).toBe("invalid_command");
    const cancel = record("commerceos.orders.command.cancel_order.v1", "exceptions", OC.CancelOrderSchema, { orderId: p.id, requestedBy: MANAGER, reasonCode: "x" });
    expect(await refused(cancel)).toBe("not_allowed");
    const ghost = uuidv7();
    expect(await refused(refund(ghost), ghost)).toBe("not_found");
    expect((await detail(p.id)).refunds).toEqual([]);
  });

  it("cancels and opens returns for the named person", async () => {
    const p = await place();
    await consume(onCommand, record("commerceos.orders.command.cancel_order.v1", "support", OC.CancelOrderSchema, { orderId: p.id, requestedBy: AGENT, reasonCode: "customer_request" }));
    expect((await detail(p.id)).cancellation).toMatchObject({ status: "requested", requested_by: AGENT });
    const q = await place();
    await ship(q.id, [[1, 2]]);
    await consume(onCommand, record("commerceos.orders.command.create_return.v1", "support", OC.CreateReturnSchema, { orderId: q.id, requestedBy: AGENT, lines: [{ lineNo: 1, quantity: 1 }], method: "drop_off", reason: "wrong colour" }));
    expect((await detail(q.id)).returns).toMatchObject([{ status: "requested", requested_by: `staff:${AGENT}` }]);
  });
});

describe("access", () => {
  it("shows an order to its merchant's staff and its own shopper, and to nobody else", async () => {
    const p = await place();
    expect((await staff(STRANGER, "GET", `/v1/orders/${p.id}`)).status).toBe(404);
    expect((await call("GET", `/v1/orders/${p.id}`, as(MANAGER, "user", T2))).status).toBe(404);
    expect((await internal("fulfilment", "GET", `/internal/v1/orders/${p.id}`, undefined, T2)).status).toBe(404);
    expect((await shop(BOB, "GET", `/v1/storefront/orders/${p.id}`)).status).toBe(404);
    expect((await shop(undefined, "GET", `/v1/storefront/orders/${p.id}`)).status).toBe(401);
    const mine = await shop(ALICE, "GET", `/v1/storefront/orders/${p.id}`);
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).not.toMatch(/staff:|service:|reservation|payment_intent|timeline/);
    expect((await call("GET", `/v1/orders/${p.id}`, { ...as(MANAGER), "x-gateway-token": "wrong" })).status).toBe(401);
    expect((await call("POST", "/internal/v1/orders", { ...as(MANAGER) }, {})).status).toBe(401);
  });

  it("an API key reads but never acts, and never sees who the shopper is", async () => {
    const p = await place({ captured: true });
    expect((await call("GET", `/v1/orders/${p.id}`, as(BOT, "api_key"))).status).toBe(200);
    expect((await call("GET", `/v1/orders/${p.id}/contact`, as(BOT, "api_key"))).status).toBe(403);
    expect((await call("POST", `/v1/orders/${p.id}/cancel`, as(BOT, "api_key"))).status).toBe(403);
    expect((await call("POST", `/v1/orders/${p.id}/refunds`, { ...as(BOT, "api_key"), ...key() }, { amount_minor: "1", currency: "BDT", reason: "because" })).status).toBe(403);
  });

  it("the contact is for those who need it, and each look is recorded", async () => {
    const p = await place();
    expect((await staff(APPROVER, "GET", `/v1/orders/${p.id}/contact`)).status).toBe(403);
    expect((await staff(PACKER, "GET", `/v1/orders/${p.id}/contact`)).body).toMatchObject({ erased: false, contact: { email: "alice@example.test" } });
    expect((await internal("fulfilment", "GET", `/internal/v1/orders/${p.id}/contact`)).body.contact.name).toBe("Alice Example");
    expect((await internal("ai", "GET", `/internal/v1/orders/${p.id}/contact`)).status).toBe(403);
    expect((await internal("pricing", "GET", `/internal/v1/orders/${p.id}`)).status).toBe(403);
    const forStaffOf = (merchant: string) =>
      call("GET", `/internal/v1/orders/${p.id}/contact`, { authorization: `Bearer ${SERVICE}`, "x-tenant-id": T, "x-caller-service": "support", "x-merchant-id": merchant });
    expect([(await forStaffOf(M)).status, (await forStaffOf(M2)).status]).toEqual([200, 404]);
    const d = await detail(p.id);
    expect(d.timeline).toContainEqual(expect.objectContaining({ kind: "contact_viewed", actor: `staff:${PACKER}` }));
    expect(JSON.stringify(d)).not.toContain("alice@example.test");
    await admin.query(`UPDATE order_details SET contact_sealed = NULL, erased_at = now() WHERE order_id = $1`, [p.id]);
    expect((await staff(PACKER, "GET", `/v1/orders/${p.id}/contact`)).body).toEqual({ erased: true });
  });

  it("pages newest first without gaps", async () => {
    const who = uuidv7();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.unshift((await place({ customer: who })).id);
    }
    const seen: string[] = [];
    let after = "";
    do {
      const page = (await shop(who, "GET", `/v1/storefront/orders?limit=2${after === "" ? "" : `&after=${after}`}`)).body;
      seen.push(...page.items.map((o: { id: string }) => o.id));
      after = page.next ?? "";
    } while (after !== "");
    expect(seen).toEqual(ids);
    expect((await staff(MANAGER, "GET", `/v1/merchants/${M}/orders?limit=3&status=placed`)).body.items).toHaveLength(3);
    const { order_number: number } = (await staff(MANAGER, "GET", `/v1/orders/${ids[2]}`)).body;
    const numbered = async (q: string) => (await staff(MANAGER, "GET", `/v1/merchants/${M}/orders?${q}`)).body.items.map((o: { id: string }) => o.id);
    expect(await numbered(`order_number=${number.toLowerCase()}`)).toEqual([ids[2]]);
    expect(await numbered(`order_number=${number}&status=cancelled`)).toEqual([]);
    expect((await staff(MANAGER, "GET", `/v1/merchants/${M}/orders?order_number=%25`)).status).toBe(400);
    expect((await staff(STRANGER, "GET", `/v1/merchants/${M}/orders`)).status).toBe(404);
  });
});

describe("the outbox relay", () => {
  it("survives the database dropping its connections, and publishes what is left", async () => {
    const sent: string[] = [];
    const publisher = { send: async (ms: { key: Buffer }[]) => void sent.push(...ms.map((m) => m.key.toString())) };
    const crashes: unknown[] = [];
    const crash = (err: unknown) => void crashes.push(err);
    process.on("uncaughtException", crash);
    const stop = new AbortController();
    const running = new Relay({ pool: maint, publisher: publisher as unknown as Publisher, log, idleMs: 20 }).run(stop.signal);
    try {
      const before = await place();
      await expect.poll(() => sent, { timeout: 10_000 }).toContain(before.id);
      await admin.query(`SELECT pg_terminate_backend(a.pid) FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid AND l.locktype = 'advisory' WHERE a.pid <> pg_backend_pid()`);
      const after = await place();
      await expect.poll(() => sent, { timeout: 10_000 }).toContain(after.id);
      expect(crashes).toEqual([]);
    } finally {
      stop.abort();
      await running;
      process.off("uncaughtException", crash);
    }
  }, 30_000);
});

describe("the version an event carries", () => {
  it("rises with every change, so the highest one is the latest state", async () => {
    const p = await place();
    const card = new Card(p.intent, p.card);
    await ship(p.id, [[1, 1]]);
    await card.capture();
    await ship(p.id, [[1, 1]]);
    await card.capture();
    const versions = (await outbox(p.id)).map((e) => e.data.order.version as bigint);
    expect(versions).toEqual([...versions].sort((a, b) => Number(a - b)));
    expect(new Set(versions).size).toBe(versions.length);
    expect((await outbox(p.id)).at(-1)?.data.order).toMatchObject({ paymentStatus: "captured", fulfilmentStatus: "fulfilled" });
  });
});

// WF-15

/** The write routes of a controller, as "POST v1/merchants/:m/orders". */
function writesOf(controller: { prototype: object }): string[] {
  const base = Reflect.getMetadata("path", controller) as string;
  return Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
    const handler = (controller.prototype as Record<string, unknown>)[name];
    const method = typeof handler === "function" ? (Reflect.getMetadata("method", handler) as RequestMethod | undefined) : undefined;
    return method === undefined || method === RequestMethod.GET ? [] : [`${RequestMethod[method]} ${base}/${Reflect.getMetadata("path", handler as object) as string}`];
  });
}

describe("every write is on record (WF-15)", () => {
  const FROM = { "x-client-ip": "203.0.113.9", "x-correlation-id": uuidv7() };
  const TYPED = "kingfisher"; // stands in every reason a person gives here
  const used = new Set<string>();

  /** Every audit entry of the tenant, oldest first. */
  async function entries() {
    const r = await admin.query<{ payload: Buffer }>(`SELECT payload FROM outbox_events WHERE tenant_id = $1 AND topic = 'platform.audit.v1' ORDER BY id`, [T]);
    return r.rows.map((x) => {
      const env = fromBinary(EnvelopeSchema, x.payload);
      const rec = fromBinary(AuditRecordedSchema, env.data);
      return { ...rec, merchant: env.merchantId, correlation: env.correlationId, details: JSON.parse(rec.detailsJson) as Record<string, unknown> };
    });
  }

  /** What fn leaves in the audit log. */
  async function left<R>(fn: () => Promise<R>): Promise<{ out: R; made: Awaited<ReturnType<typeof entries>> }> {
    const before = (await entries()).length;
    const out = await fn();
    return { out, made: (await entries()).slice(before) };
  }
  const send = (route: string, id: string, who: string, body?: object, k = key()) => {
    const [method, path] = route.split(" ") as ["GET" | "POST", string];
    return staff(who, method, `/${path.replace(/:\w+/, id)}`, body, { ...FROM, ...k });
  };
  /** Sends one write and expects its one entry. */
  async function write(route: string, id: string, who: string, body: object | undefined, action: string, details: object, subject?: string, k = key()): Promise<Res["body"]> {
    const { out, made } = await left(() => send(route, id, who, body, k));
    expect(out.status, `${route}: ${JSON.stringify(out.body)}`).toBeLessThan(300);
    expect(made.map((e) => e.action)).toEqual([`orders.${action}`]);
    expect(made[0]).toMatchObject({ actorType: "user", actorId: who, subjectType: action.split(".")[0], subjectId: subject ?? id, merchant: M, clientIp: FROM["x-client-ip"], correlation: FROM["x-correlation-id"] });
    expect(made[0]?.details).toEqual(details);
    used.add(route);
    return out.body;
  }
  async function silent(fn: () => Promise<unknown>): Promise<void> {
    expect((await left(fn)).made.map((e) => e.action)).toEqual([]);
  }
  const reason = `${TYPED} said so`;
  const refundBody = (amount: string, goodwill = false) => ({ amount_minor: amount, currency: "BDT", reason, goodwill });
  const command = (type: string, source: string, schema: DescMessage, data: object, id = uuidv7()) => record(`commerceos.orders.command.${type}.v1`, source, schema, data as never, { id });

  it("each once, naming who, what and from where, and nothing anybody typed", async () => {
    const start = (await entries()).length;

    // Refunds.
    const p = await place({ captured: true });
    const card = new Card(p.intent, p.card, true);
    const of = (amount_minor: string, over: object = {}) => ({ order_id: p.id, amount_minor, currency: "BDT", requires_approval: false, source: "support", destination: "tender", ...over });
    const k = key();
    const { out: first, made } = await left(() => send("POST v1/orders/:id/refunds", p.id, AGENT, refundBody("500"), k));
    expect(made).toMatchObject([{ action: "orders.refund.requested", actorId: AGENT, subjectType: "refund", subjectId: first.body.id, details: of("500") }]);
    used.add("POST v1/orders/:id/refunds");
    await silent(() => send("POST v1/orders/:id/refunds", p.id, AGENT, refundBody("500"), k)); // a replay
    await silent(() => send("POST v1/orders/:id/refunds", p.id, PACKER, refundBody("1"))); // not theirs to ask
    await silent(() => send("POST v1/orders/:id/refunds", p.id, AGENT, refundBody("9999"))); // more than there is
    await silent(() => card.refund("failed"));
    await write("POST v1/refunds/:id/retry", first.body.id, AGENT, undefined, "refund.retried", of("500", { retried_minor: "500" }));
    await silent(() => card.refund());
    const good = of("100", { requires_approval: true, source: "goodwill" });
    const yes = (await send("POST v1/orders/:id/refunds", p.id, AGENT, refundBody("100", true))).body.id as string;
    expect((await entries()).at(-1)?.details).toEqual(good);
    await silent(() => send("POST v1/refunds/:id/approve", yes, AGENT));
    await write("POST v1/refunds/:id/approve", yes, APPROVER, undefined, "refund.approved", { ...good, requested_by: AGENT });
    await silent(() => send("POST v1/refunds/:id/approve", yes, APPROVER));
    const no = (await send("POST v1/orders/:id/refunds", p.id, AGENT, refundBody("100", true))).body.id as string;
    await write("POST v1/refunds/:id/reject", no, APPROVER, { reason }, "refund.rejected", { ...good, requested_by: AGENT });

    // Whoever reads where a shopper lives.
    await write("GET v1/orders/:id/contact", p.id, PACKER, undefined, "order.contact_viewed", {});
    await silent(() => send("GET v1/orders/:id/contact", p.id, APPROVER));
    await silent(() => send("GET v1/orders/:id", p.id, PACKER));

    // Returns. Settling makes a refund, and is one entry.
    const q = await place({ captured: true });
    await silent(() => ship(q.id, [[1, 2]]));
    const back = { lines: [{ line_no: 1, quantity: 1 }], method: "ship_back", reason };
    const opened = await left(() => send("POST v1/orders/:id/returns", q.id, MANAGER, back));
    const r = opened.out.body.id as string;
    expect(opened.made).toMatchObject([{ action: "orders.return.requested", actorId: MANAGER, subjectId: r, details: { order_id: q.id, method: "ship_back", line_count: 1, lines: back.lines } }]);
    used.add("POST v1/orders/:id/returns");
    await write("POST v1/returns/:id/approve", r, MANAGER, undefined, "return.approved", { order_id: q.id });
    await silent(() => send("POST v1/returns/:id/approve", r, MANAGER));
    await write("POST v1/returns/:id/receive", r, PACKER, { lines: back.lines }, "return.received", { order_id: q.id, line_count: 1, lines: back.lines });
    const checked = [{ line_no: 1, restock: false }];
    await write("POST v1/returns/:id/inspect", r, PACKER, { lines: checked }, "return.inspected", { order_id: q.id, line_count: 1, lines: checked });
    const settled = await left(() => send("POST v1/returns/:id/settle", r, MANAGER, { resolution: "refund" }));
    expect(settled.made).toMatchObject([{ action: "orders.return.settled", actorId: MANAGER, subjectId: r }]);
    expect(settled.made[0]?.details).toEqual({ order_id: q.id, resolution: "refund", amount_minor: "1000", currency: "BDT", refund_id: settled.out.body.refund.id, requires_approval: false });
    used.add("POST v1/returns/:id/settle");
    const other = (await send("POST v1/orders/:id/returns", q.id, MANAGER, back)).body.id as string;
    await write("POST v1/returns/:id/reject", other, MANAGER, { reason }, "return.rejected", { order_id: q.id, previous_status: "requested" });

    // A cancellation; the refund that follows is the system's.
    const c = await place({ captured: true });
    await write("POST v1/orders/:id/cancel", c.id, MANAGER, { reason_code: `asked_by_${TYPED}` }, "order.cancellation_requested", { total_minor: "2000", currency: "BDT" });
    await silent(() => send("POST v1/orders/:id/cancel", c.id, MANAGER, {}));
    await silent(work);
    expect((await detail(c.id)).refunds).toMatchObject([{ source: "cancellation" }]);

    // A capture that was declined.
    const s = await place();
    await ship(s.id, [[1, 2]]);
    await new Card(s.intent, s.card).declineCapture(1);
    const shipment = (await detail(s.id)).captures[0].shipment_id as string;
    await write("POST v1/captures/:id/retry", shipment, MANAGER, undefined, "capture.retried", { order_id: s.id, amount_minor: "2000", currency: "BDT", attempt: 2 });

    const all = (await entries()).slice(start);
    expect(JSON.stringify(all.map((e) => ({ ...e, $unknown: undefined }))).toLowerCase()).not.toMatch(new RegExp(`${TYPED}|alice|test road`));
    // A write route added without a line above fails here.
    expect([...used].sort()).toEqual([...writesOf(ConsoleController), "GET v1/orders/:id/contact"].sort());
  });

  it("also for the person behind a command, once, naming the service that carried it", async () => {
    const p = await place({ captured: true });
    const id = uuidv7();
    const sourceId = uuidv7();
    const ask = { orderId: p.id, requestedBy: RECONCILER, sourceId, amountMinor: 300n, currency: "BDT", reason };
    const { made } = await left(() => consume(onCommand, command("request_order_refund", "exceptions", OC.RequestOrderRefundSchema, ask, id)));
    expect(made).toMatchObject([{ action: "orders.refund.requested", actorType: "user", actorId: RECONCILER, merchant: M, clientIp: "", requestId: id }]);
    expect(made[0]?.details).toEqual({ order_id: p.id, amount_minor: "300", currency: "BDT", requires_approval: false, source: "exception", destination: "tender", source_service: "exceptions", source_id: sourceId });
    await silent(() => consume(onCommand, command("request_order_refund", "exceptions", OC.RequestOrderRefundSchema, ask, id))); // the same message
    await silent(() => consume(onCommand, command("request_order_refund", "exceptions", OC.RequestOrderRefundSchema, ask))); // the same decision
    await silent(() => consume(onCommand, command("request_order_refund", "exceptions", OC.RequestOrderRefundSchema, { ...ask, sourceId: uuidv7(), requestedBy: PACKER }))); // refused

    const q = await place();
    await ship(q.id, [[1, 1]]);
    const back = await left(() => consume(onCommand, command("create_return", "support", OC.CreateReturnSchema, { orderId: q.id, requestedBy: AGENT, lines: [{ lineNo: 1, quantity: 1 }], method: "drop_off", reason })));
    expect(back.made).toMatchObject([{ action: "orders.return.requested", actorId: AGENT, clientIp: "", details: { order_id: q.id, source_service: "support" } }]);
    const c = await place();
    const cancel = await left(() => consume(onCommand, command("cancel_order", "support", OC.CancelOrderSchema, { orderId: c.id, requestedBy: AGENT, reasonCode: "customer_request" })));
    expect(cancel.made).toMatchObject([{ action: "orders.order.cancellation_requested", actorId: AGENT, subjectId: c.id, details: { source_service: "support" } }]);
    expect(JSON.stringify([made, back.made, cancel.made].flat().map((e) => e.details))).not.toContain(TYPED);
  });

  it("not what shoppers do: it is on the order's timeline", async () => {
    const p = await place();
    await silent(() => shop(ALICE, "POST", `/v1/storefront/orders/${p.id}/cancel`));
    expect((await detail(p.id)).cancellation).toMatchObject({ status: "requested" });
    const q = await place();
    await ship(q.id, [[1, 1]]);
    await silent(() => shop(ALICE, "POST", `/v1/storefront/orders/${q.id}/returns`, { lines: [{ line_no: 1, quantity: 1 }], method: "ship_back", reason }, key()));
    expect((await detail(q.id)).returns).toHaveLength(1);
  });

  it("believes an address only from the gateway", async () => {
    const direct = await buildApi({ pool, svc: services(cfg), cfg: { ...cfg, gatewayToken: "" }, log, ready: async () => undefined });
    try {
      const p = await place();
      expect((await direct.inject({ method: "GET", url: `/v1/orders/${p.id}/contact`, headers: { ...as(PACKER), ...FROM } })).statusCode).toBe(200);
      expect((await entries()).at(-1)).toMatchObject({ action: "orders.order.contact_viewed", subjectId: p.id, clientIp: "" });
    } finally {
      await direct.close();
    }
  });

  it("does nothing it cannot record", async () => {
    const p = await place({ captured: true });
    const waiting = (await send("POST v1/orders/:id/refunds", p.id, AGENT, refundBody("100", true))).body.id as string;
    const c = await place();
    const asked = command("request_order_refund", "support", OC.RequestOrderRefundSchema, { orderId: p.id, requestedBy: AGENT, sourceId: uuidv7(), amountMinor: 300n, currency: "BDT", reason });
    await admin.query(`CREATE FUNCTION refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$`);
    await admin.query(`CREATE TRIGGER refuse_audit BEFORE INSERT ON outbox_events FOR EACH ROW WHEN (NEW.topic = 'platform.audit.v1') EXECUTE FUNCTION refuse_audit()`);
    try {
      expect((await send("POST v1/refunds/:id/approve", waiting, APPROVER)).status).toBe(500);
      expect((await send("POST v1/orders/:id/cancel", c.id, MANAGER, {})).status).toBe(500);
      const looked = await send("GET v1/orders/:id/contact", p.id, PACKER);
      expect([looked.status, looked.body.contact]).toEqual([500, undefined]);
      await expect(onCommand(deps, asked)).rejects.toThrow(/no audit/);
    } finally {
      await admin.query(`DROP FUNCTION refuse_audit() CASCADE`);
    }
    expect(await detail(p.id)).toMatchObject({ refunds: [{ id: waiting, status: "pending_approval" }] });
    expect((await detail(c.id)).cancellation).toBeNull();
    await consume(onCommand, asked); // offered again, it is carried out
    expect((await detail(p.id)).refunds).toHaveLength(2);
  });
});
