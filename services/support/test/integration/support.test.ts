// Integration tests against PostgreSQL 18 with the real migrations (scripts/integration.sh), with orders,
// payments, fulfilment and the mail provider faked (fakes.ts). They drive support through its HTTP API, its
// inbound mail port, its consumer and its worker. All data is synthetic; the card numbers are the brands'
// published test numbers.
import { create, fromBinary, toBinary, type DescMessage, type MessageInitShape, type MessageShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import * as OC from "@commerceos/contracts/orders/v1/commands";
import * as OE from "@commerceos/contracts/orders/v1/events";
import * as SE from "@commerceos/contracts/support/v1/events";
import { AuditRecordedSchema } from "@commerceos/contracts/platform/v1/events";
import { newPool, Relay, type Pool, type Publisher } from "@commerceos/runtime";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { pino } from "pino";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { services } from "../../src/clients/services.js";
import { loadConfig, type Config } from "../../src/config.js";
import { handleRecord, onOrder } from "../../src/consumers.js";
import { buildApi } from "../../src/http/app.js";
import { buildInbound } from "../../src/http/inbound.js";
import { SandboxInbound, signSandboxMail } from "../../src/mail/inbound.js";
import { open, ticketToken } from "../../src/pii.js";
import { CARD_MARK, holdsCardNumber } from "../../src/redactor.js";
import { Worker } from "../../src/worker.js";
import { assistance, DOWNSTREAM_TOKEN, Fakes, Mailer } from "./fakes.js";

// A busy machine is slow, not wrong.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    throw new Error(`${k} is required: run scripts/integration.sh`);
  }
  return v;
};

const GATEWAY = "gateway-token-for-integration-tests-0001";
const SERVICE = "service-token-for-integration-tests-0001";
const MAIL_SECRET = "sandbox-mail-secret-for-integration-0001";
const DOMAIN = "support.example.test";
const VISA = "4111 1111 1111 1111";
/** Everything logged: nothing in it may be personal, and a skipped record must not pass unnoticed. */
const logged: string[] = [];
const log = pino({ level: "info" }, { write: (line: string) => void logged.push(line) });

let admin: pg.Pool; // superuser: seeds the replicas and inspects, bypassing RLS
let pool: Pool;
let maint: Pool;
let cfg: Config;
let fakes: Fakes;
let mailer: Mailer;
let worker: Worker;
let api: Awaited<ReturnType<typeof buildApi>>;
let mail: FastifyInstance;

const T = uuidv7();
const T2 = uuidv7();
const M = uuidv7();
const M2 = uuidv7();
const SLA = uuidv7(); // a merchant with a policy and a round-robin team
const FOREIGN = uuidv7(); // T2's merchant
const LEAD = uuidv7();
const AGENT = uuidv7();
const AGENT2 = uuidv7();
const PACKER = uuidv7(); // fulfilment_operator: no support role
const STRANGER = uuidv7(); // leads another merchant's support
const OWNER = uuidv7(); // admin of the whole tenant
const OUTSIDER = uuidv7(); // admin of the other tenant
const BOT = uuidv7(); // an API key with support_agent

interface Res {
  status: number;
  // biome-ignore lint: response bodies are inspected loosely in tests
  body: any;
  headers: Record<string, unknown>;
}
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function call(method: Method, url: string, headers: Record<string, string>, payload?: object): Promise<Res> {
  const r = await api.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
  return { status: r.statusCode, body: r.body === "" ? undefined : JSON.parse(r.body), headers: r.headers };
}
const key = () => ({ "idempotency-key": `key-${uuidv7()}` });
const as = (id: string, type = "user", tenant = T) => ({ "x-gateway-token": GATEWAY, "x-tenant-id": tenant, "x-principal-id": id, "x-principal-type": type });
const staff = (id: string, method: Method, url: string, body?: object, extra: Record<string, string> = {}) => call(method, `/v1/${url}`, { ...as(id), ...key(), ...extra }, body);
const bot = (method: Method, url: string, body?: object) => call(method, `/v1/${url}`, { ...as(BOT, "api_key"), ...key() }, body);
const shop = (customer: string | undefined, method: Method, url: string, body?: object, extra: Record<string, string> = {}) =>
  call(method, `/v1/storefront/${url}`, { "x-gateway-token": GATEWAY, "x-tenant-id": T, ...(customer === undefined ? {} : { "x-customer-id": customer }), ...key(), ...extra }, body);
const internal = (service: string, url: string, over: Record<string, string> = {}) =>
  call("GET", `/internal/v1/${url}`, { authorization: `Bearer ${SERVICE}`, "x-tenant-id": T, "x-merchant-id": M, "x-caller-service": service, ...over });

const ok = (r: Res, status = 200): Res["body"] => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const refused = (r: Res, status: number, code: string) => expect([r.status, r.body?.code], JSON.stringify(r.body)).toEqual([status, code]);

// ---------------------------------------------------------------------------- the world

interface Ticket {
  id: string;
  customer: string;
  email: string;
}

/** A signed-in customer's ticket from the help form, with an address of their own. */
async function ticket(over: { merchant?: string; customer?: string; body?: string; subject?: string; email?: string | null } = {}): Promise<Ticket> {
  const customer = over.customer ?? uuidv7();
  const email = over.email === undefined ? `c-${uuidv7()}@example.test` : (over.email ?? "");
  const r = await shop(customer, "POST", "tickets", {
    merchant_id: over.merchant ?? M,
    subject: over.subject ?? "Where is my order",
    body: over.body ?? "It has not arrived.",
    ...(email === "" ? {} : { email }),
  });
  return { id: ok(r, 201).id, customer, email };
}
const detail = async (id: string, who = LEAD) => ok(await staff(who, "GET", `tickets/${id}`));
const reply = async (id: string, body = "On its way.", over: object = {}, who = AGENT) => ok(await staff(who, "POST", `tickets/${id}/messages`, { kind: "reply", body, ...over }), 201);
const setStatus = async (id: string, status: string, who = AGENT) => ok(await staff(who, "POST", `tickets/${id}/status`, { status }));
const write = (t: Ticket, body: string) => shop(t.customer, "POST", `tickets/${t.id}/messages`, { body });

/** Runs a statement with triggers off: how a test moves time. */
async function force(sql: string, params: unknown[]): Promise<void> {
  const c = await admin.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role = replica");
    await c.query(sql, params);
    await c.query("COMMIT");
  } finally {
    c.release();
  }
}
/** Lets time pass for a ticket's clocks and timer. */
async function pass(id: string, minutes: number): Promise<void> {
  const by = `$2 * interval '1 minute'`;
  await force(`UPDATE sla_clocks SET started_at = started_at - ${by}, due_at = due_at - ${by}, warn_at = warn_at - ${by} WHERE ticket_id = $1`, [id, minutes]);
  await force(`UPDATE tickets SET timer_at = timer_at - ${by}, created_at = created_at - ${by} WHERE id = $1`, [id, minutes]);
}
const work = async (n = 4) => {
  for (let i = 0; i < n; i++) {
    await worker.once();
  }
};

let mailbox = ""; // M's address, made in beforeAll
async function email(over: Record<string, unknown> = {}, sign = MAIL_SECRET) {
  const raw = JSON.stringify({ to: [mailbox], from: "guest@example.test", subject: "Help", text: "Hello", message_id: `<${uuidv7()}@example.test>`, dmarc: "pass", ...over });
  const ts = String(Math.floor(Date.now() / 1000));
  const r = await mail.inject({ method: "POST", url: "/mail/inbound/sandbox", headers: { "content-type": "application/json", "x-sandbox-timestamp": ts, "x-sandbox-signature": signSandboxMail(sign, ts, raw) }, payload: raw });
  return r.statusCode;
}
/** The tickets an address has written, oldest first, as staff find them. */
const byEmail = async (address: string) => (ok(await staff(LEAD, "POST", `merchants/${M}/tickets/search`, { email: address })).items as { id: string }[]).map((t) => t.id).reverse();

// ---------------------------------------------------------------------------- events

async function events<D extends DescMessage>(partition: string, type: string, schema: D): Promise<{ id: string; correlationId: string; data: MessageShape<D> }[]> {
  const res = await admin.query<{ payload: Buffer }>(`SELECT payload FROM outbox_events WHERE partition_key = $1 AND event_type = $2 ORDER BY id`, [partition, `commerceos.${type}.v1`]);
  return res.rows.map((r) => {
    const e = fromBinary(EnvelopeSchema, r.payload);
    return { id: e.id, correlationId: e.correlationId, data: fromBinary(schema, e.data) };
  });
}
const types = async (id: string) =>
  (await admin.query<{ t: string }>(`SELECT event_type AS t FROM outbox_events WHERE partition_key = $1 AND topic = 'support.tickets.v1' ORDER BY id`, [id])).rows.map((r) => r.t.replace("commerceos.support.", "").replace(".v1", ""));

function record<D extends DescMessage>(type: string, schema: D, data: MessageInitShape<D>, over: Record<string, string> = {}): Buffer {
  const envelope = { id: uuidv7(), type: `commerceos.orders.${type}.v1`, source: "orders", tenantId: T, merchantId: M, correlationId: uuidv7(), schemaVersion: 1, data: toBinary(schema, create(schema, data)), ...over };
  return Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, envelope)));
}
const skipped = () => logged.filter((l) => l.includes("record skipped")).length;
async function consume(value: Buffer): Promise<void> {
  const before = skipped();
  expect(await handleRecord({ pool, log }, { topic: "orders.v1", partition: 0, offset: 0n, value }, onOrder, new AbortController().signal)).toBe(true);
  expect(skipped()).toBe(before);
}
const orderEvent = (id: string, o: { customer?: string; status?: string; version?: bigint; type?: string; number?: string; merchant?: string } = {}) =>
  record(
    o.type ?? "order.updated",
    o.type === "order.cancelled" ? OE.OrderCancelledSchema : OE.OrderUpdatedSchema,
    { order: { orderId: id, merchantId: o.merchant ?? M, orderNumber: o.number ?? `A-${id.slice(-6)}`, customerId: o.customer ?? "", orderStatus: o.status ?? "processing", placedAt: timestampFromDate(new Date("2026-12-20T10:00:00Z")), version: o.version ?? 1n } } as never,
    o.merchant === undefined ? {} : { merchantId: o.merchant },
  );

/** A ticket with an order of its customer linked. */
async function withOrder(): Promise<Ticket & { order: string }> {
  const t = await ticket();
  const order = uuidv7();
  await consume(orderEvent(order, { customer: t.customer }));
  ok(await staff(AGENT, "POST", `tickets/${t.id}/links`, { kind: "order", ref_id: order }));
  return { ...t, order };
}
const refundBody = (order: string) => ({ kind: "refund", order_id: order, amount_minor: "50000", currency: "BDT", reason_code: "damaged" });
const refundEvent = (action: string, order: string, what: string, status = "approved", refund = uuidv7()) =>
  record(`refund.${what}`, { requested: OE.OrderRefundRequestedSchema, approved: OE.OrderRefundApprovedSchema, rejected: OE.OrderRefundRejectedSchema, completed: OE.OrderRefundCompletedSchema, failed: OE.OrderRefundFailedSchema }[what] as DescMessage, {
    refund: { refundId: refund, orderId: order, idempotencyKey: `support:${action}`, status, amountMinor: 50_000n, currency: "BDT" },
  } as never);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: env("SUPPORT_TEST_ADMIN_URL"), max: 4 });
  pool = newPool(env("SUPPORT_TEST_APP_URL"), 20, () => undefined);
  maint = newPool(env("SUPPORT_TEST_MAINT_URL"), 20, () => undefined, "svc_maintenance");
  fakes = new Fakes();
  await fakes.start();
  mailer = new Mailer();
  const dep = (name: string) => ({ [`SUPPORT_${name}_URL`]: fakes.url, [`SUPPORT_${name}_TOKEN`]: DOWNSTREAM_TOKEN });
  cfg = loadConfig({
    SUPPORT_DATABASE_URL: "unused",
    SUPPORT_MAINT_DATABASE_URL: "unused",
    SUPPORT_GATEWAY_TOKEN: GATEWAY,
    SUPPORT_SERVICE_TOKEN: SERVICE,
    ...dep("ORDERS"),
    ...dep("PAYMENTS"),
    ...dep("FULFILMENT"),
    ...dep("EXCEPTIONS"),
    ...dep("AI"),
    SUPPORT_AI_TIMEOUT: "400ms",
    SUPPORT_PII_KEYS: `test/1=${randomBytes(32).toString("base64")}`,
    SUPPORT_LOOKUP_KEY: randomBytes(32).toString("base64"),
    SUPPORT_MAIL_DOMAIN: DOMAIN,
    SUPPORT_SANDBOX_MAIL_SECRET: MAIL_SECRET,
    SUPPORT_CALL_TIMEOUT: "300ms",
    SUPPORT_RETRY_BASE: "1ms",
  });
  const deps = { pool, maint, svc: services(cfg), cfg };
  worker = new Worker({ pool, maint, provider: mailer, cfg, log });
  api = await buildApi({ ...deps, log, ready: async () => void (await pool.query("SELECT 1")) });
  mail = buildInbound(deps, [new SandboxInbound(MAIL_SECRET)], log);

  for (const [tenant, merchant] of [[T, M], [T, M2], [T, SLA], [T2, FOREIGN]] as const) {
    await admin.query(`INSERT INTO replica_merchants VALUES ($1, $2, 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, $3, now())`, [tenant, merchant, uuidv7()]);
  }
  const bind = (id: string, role: string, merchant: string | null, type = "user", tenant = T) =>
    admin.query(`INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id) VALUES ($1, $2, $3, $4, $5, $6, 1, $7)`, [
      tenant,
      uuidv7(),
      type,
      id,
      role,
      merchant,
      uuidv7(),
    ]);
  for (const m of [M, SLA]) {
    await bind(LEAD, "support_lead", m);
    await bind(AGENT, "support_agent", m);
    await bind(AGENT2, "support_agent", m);
  }
  await bind(PACKER, "fulfilment_operator", M);
  await bind(STRANGER, "support_lead", M2);
  await bind(OWNER, "admin", null);
  await bind(OUTSIDER, "admin", null, "user", T2);
  await bind(BOT, "support_agent", M, "api_key");
  mailbox = ok(await staff(LEAD, "POST", "support/mailboxes", { merchant_id: M, name: "Shop", label: "shop" }), 201).address;
});

afterAll(async () => {
  await Promise.allSettled([api?.close(), mail?.close(), fakes?.stop()]);
  await Promise.allSettled([admin?.end(), pool?.end(), maint?.end()]);
});

beforeEach(() => {
  fakes.reset();
  mailer.next = [];
});

// ---------------------------------------------------------------------------- tickets

describe("a ticket from the help form", () => {
  it("is stored redacted and sealed, and announced without a word of it (SUP-3, INV-SUP-4)", async () => {
    const t = await ticket({ subject: `Charged twice on ${VISA}`, body: `My card is\n4111-1111-\n1111-1111, cvv: 123. Call Alice Example.`, email: "Alice.Secret@Example.test" });
    const d = await detail(t.id);
    expect(d).toMatchObject({ status: "new", channel: "web_form", customer_id: t.customer, subject: `Charged twice on ${CARD_MARK}` });
    expect(d.messages[0].body).not.toMatch(/\d{3}/);
    expect(d.messages[0].redactions).toBe(3);
    // The address is not in the view: it has a route of its own that leaves a trace.
    expect(JSON.stringify(d).toLowerCase()).not.toContain("alice.secret");
    expect(ok(await staff(AGENT, "GET", `tickets/${t.id}/requester`))).toEqual({ customer_id: t.customer, email: "alice.secret@example.test" });
    expect((await detail(t.id)).timeline.map((e: { kind: string }) => e.kind)).toContain("requester_viewed");
    const rows = await admin.query<{ row: string }>(`SELECT t::text || m::text AS row FROM tickets t JOIN ticket_messages m ON m.ticket_id = t.id WHERE t.id = $1`, [t.id]);
    const raw = await admin.query<{ body_ciphertext: Buffer; body_key_ref: string; id: string }>(`SELECT id::text, body_ciphertext, body_key_ref FROM ticket_messages WHERE ticket_id = $1`, [t.id]);
    const m = raw.rows[0] as { body_ciphertext: Buffer; body_key_ref: string; id: string };
    expect(holdsCardNumber(open(cfg.piiKeys, m.body_key_ref, T, "body", m.id, m.body_ciphertext))).toBe(false);
    expect(rows.rows[0]?.row).not.toMatch(/alice|charged/i);
    expect(await types(t.id)).toEqual(["ticket.created", "ticket.message_added"]);
  });

  it("answers a guest by email only, and never shows them a ticket", async () => {
    refused(await shop(undefined, "POST", "tickets", { merchant_id: M, subject: "x", body: "y" }), 400, "invalid_request");
    const g = ok(await shop(undefined, "POST", "tickets", { merchant_id: M, subject: "x", body: "y", email: "g@example.test" }), 201);
    expect(Object.keys(g).sort()).toEqual(["created_at", "id", "number"]);
    refused(await shop(undefined, "GET", `tickets/${g.id}`), 401, "sign_in_required");
  });

  it("happens once per Idempotency-Key, also for two at once", async () => {
    const customer = uuidv7();
    const body = { merchant_id: M, subject: "Once", body: "Only once" };
    const k = key();
    const [a, b] = await Promise.all([shop(customer, "POST", "tickets", body, k), shop(customer, "POST", "tickets", body, k)]);
    expect(ok(a, 201).id).toBe(ok(b, 201).id);
    expect([a.headers["idempotent-replayed"], b.headers["idempotent-replayed"]].filter(Boolean)).toEqual(["true"]);
    refused(await shop(customer, "POST", "tickets", { ...body, body: "Another" }, k), 422, "idempotency_key_reused");
    refused(await shop(customer, "POST", "tickets", body, { "idempotency-key": "" }), 428, "idempotency_key_required");
    // The key is the customer's: somebody else's same key is their own request.
    expect(ok(await shop(uuidv7(), "POST", "tickets", body, k), 201).id).not.toBe(a.body.id);
    expect(ok(await shop(customer, "GET", "tickets")).items).toHaveLength(1);
  });

  it("links the customer's own order and nobody else's", async () => {
    const customer = uuidv7();
    const [mine, theirs] = [uuidv7(), uuidv7()];
    await consume(orderEvent(mine, { customer }));
    await consume(orderEvent(theirs, { customer: uuidv7() }));
    const open = async (order_id: string) => detail(ok(await shop(customer, "POST", "tickets", { merchant_id: M, subject: "x", body: "y", order_id }), 201).id);
    expect((await open(mine)).links).toMatchObject([{ kind: "order", ref_id: mine }]);
    const other = await open(theirs);
    expect(other.links).toEqual([]);
    expect(other.timeline).toContainEqual(expect.objectContaining({ kind: "order_not_linked", payload: { order_id: theirs } }));
  });

  it("refuses an unknown merchant and unknown fields", async () => {
    refused(await shop(uuidv7(), "POST", "tickets", { merchant_id: uuidv7(), subject: "x", body: "y" }), 404, "not_found");
    refused(await shop(uuidv7(), "POST", "tickets", { merchant_id: FOREIGN, subject: "x", body: "y" }), 404, "not_found");
    refused(await shop(uuidv7(), "POST", "tickets", { merchant_id: M, subject: "x", body: "y", status: "solved" }), 400, "invalid_request");
  });
});

describe("who sees what (INV-SUP-5)", () => {
  it("another merchant's, another tenant's and other roles' people find nothing", async () => {
    const t = await ticket();
    for (const who of [STRANGER, PACKER, uuidv7()]) {
      refused(await staff(who, "GET", `tickets/${t.id}`), 404, "not_found");
      refused(await staff(who, "POST", `tickets/${t.id}/messages`, { kind: "reply", body: "hi" }), 404, "not_found");
      refused(await staff(who, "GET", `tickets/${t.id}/evidence`), 404, "not_found");
      refused(await staff(who, "GET", `merchants/${M}/tickets`), 404, "not_found");
    }
    refused(await call("GET", `/v1/tickets/${t.id}`, as(OUTSIDER, "user", T2)), 404, "not_found");
    refused(await call("GET", `/v1/tickets/${t.id}`, as(LEAD, "user", T2)), 404, "not_found");
    ok(await staff(OWNER, "GET", `tickets/${t.id}`));
  });

  it("a customer finds only their own", async () => {
    const t = await ticket();
    const other = uuidv7();
    refused(await shop(other, "GET", `tickets/${t.id}`), 404, "not_found");
    refused(await shop(other, "POST", `tickets/${t.id}/messages`, { body: "x" }), 404, "not_found");
    refused(await shop(other, "POST", `tickets/${t.id}/csat`, { score: 5 }), 404, "not_found");
    ok(await staff(AGENT, "POST", `tickets/${t.id}/messages`, { kind: "note", body: "A difficult customer" }), 201);
    await reply(t.id);
    const mine = ok(await shop(t.customer, "GET", `tickets/${t.id}`));
    expect(mine.messages.map((m: { from: string }) => m.from)).toEqual(["you", "support"]);
    expect(JSON.stringify(mine)).not.toContain("difficult");
    expect(JSON.stringify(mine)).not.toContain(AGENT);
  });

  it("an API key reads and opens tickets, and does nothing else", async () => {
    const t = await withOrder();
    ok(await bot("GET", `tickets/${t.id}`));
    ok(await bot("GET", `merchants/${M}/tickets`));
    const made = ok(await bot("POST", `merchants/${M}/tickets`, { email: "api@example.test", subject: "From a bot", body: "x" }), 201);
    expect((await detail(made.id)).channel).toBe("api");
    const tries: [Method, string, object?][] = [
      ["GET", `tickets/${t.id}/requester`],
      ["PATCH", `tickets/${t.id}`, { priority: "low" }],
      ["POST", `tickets/${t.id}/status`, { status: "solved" }],
      ["POST", `tickets/${t.id}/assign`, { user_id: AGENT }],
      ["POST", `tickets/${t.id}/messages`, { kind: "reply", body: "I am a bot" }],
      ["POST", `tickets/${t.id}/messages`, { kind: "note", body: "I am a bot" }],
      ["POST", `tickets/${t.id}/merge`, { into: made.id }],
      ["POST", `tickets/${t.id}/links`, { kind: "return", ref_id: uuidv7() }],
      ["POST", `tickets/${t.id}/actions`, refundBody(t.order)],
      ["POST", "support/macros", { merchant_id: M, name: "x", body_template: "y" }],
    ];
    for (const [method, url, body] of tries) {
      refused(await bot(method, url, body), 403, "forbidden");
    }
    expect((await admin.query(`SELECT 1 FROM outbox_events WHERE topic = 'orders.commands.v1' AND partition_key = $1`, [t.order])).rowCount).toBe(0);
  });

  it("nobody gets in without the edge", async () => {
    const t = await ticket();
    refused(await call("GET", `/v1/tickets/${t.id}`, { ...as(LEAD), "x-gateway-token": "wrong" }), 401, "unauthenticated");
    refused(await call("GET", `/v1/storefront/tickets/${t.id}`, { "x-tenant-id": T, "x-customer-id": t.customer }), 401, "unauthenticated");
    refused(await internal("ai", `tickets/${t.id}/thread`, { authorization: `Bearer ${GATEWAY}` }), 401, "unauthenticated");
    refused(await call("GET", "/nothing/here", {}), 401, "unauthenticated");
    refused(await call("GET", "/v1/nothing", as(LEAD)), 404, "not_found");
  });
});

// ---------------------------------------------------------------------------- the conversation

describe("replies", () => {
  it("have a human author, take the ticket and are delivered once (INV-SUP-3, SUP-5)", async () => {
    const t = await ticket({ subject: "Late parcel" });
    const r = await reply(t.id, `Sorry! Never send ${VISA} by mail.`, { status: "pending", drafted_by: `ai:${uuidv7()}` });
    expect(r.ticket).toMatchObject({ status: "pending", assignee_user_id: AGENT });
    // Two workers at once.
    const second = new Worker({ pool, maint, provider: mailer, cfg, log });
    await Promise.all([worker.once(), second.once()]);
    await work();
    const sent = mailer.to(r.message.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.mail).toMatchObject({ to: t.email, text: `Sorry! Never send ${CARD_MARK} by mail.`, messageID: `${r.message.id}@${DOMAIN}` });
    expect(sent[0]?.mail.subject).toMatch(/^Re: Late parcel \[#\d+\]$/);
    expect(sent[0]?.mail.replyTo).toMatch(/^shop-[a-z0-9]{10}\+[a-z2-7]{42}@support\.example\.test$/);
    const m = (await detail(t.id)).messages.at(-1);
    expect(m).toMatchObject({ direction: "outbound", sent_by_user_id: AGENT, delivery: "simulated" });
    expect((await events(t.id, "support.ticket.message_added", SE.TicketMessageAddedSchema)).at(-1)?.data).toMatchObject({ direction: "outbound", aiDrafted: true });
    expect(await types(t.id)).toEqual(["ticket.created", "ticket.message_added", "ticket.message_added", "ticket.assigned", "ticket.status_changed", "ticket.status_changed"]);
  });

  it("are asked for again under the same key when the provider does not say", async () => {
    const r = await reply((await ticket()).id);
    mailer.next = ["throw", "hang", { kind: "unknown", reason: "503" }];
    for (let i = 0; i < 8 && mailer.to(r.message.id).length < 4; i++) {
      await new Promise((go) => setTimeout(go, 20));
      await worker.once();
    }
    expect(mailer.to(r.message.id)).toHaveLength(4);
    expect((await admin.query(`SELECT status, attempts FROM message_deliveries WHERE message_id = $1`, [r.message.id])).rows).toEqual([{ status: "simulated", attempts: 4 }]);
  });

  it("wait for a worker that has the key they are sealed with", async () => {
    const r = await reply((await ticket()).id);
    const old = new Worker({ pool, maint, provider: mailer, cfg: { ...cfg, piiKeys: [{ ref: "test/0", key: randomBytes(32) }] }, log });
    await old.once();
    expect((await admin.query(`SELECT status FROM message_deliveries WHERE message_id = $1`, [r.message.id])).rows).toEqual([{ status: "queued" }]);
    await work();
    expect(mailer.to(r.message.id)).toHaveLength(1);
  });

  it("that a provider refuses, or that have no address, say so", async () => {
    const t = await ticket();
    const r = await reply(t.id);
    mailer.next = [{ kind: "refused", code: "mailbox_unavailable" }];
    await work();
    const d = await detail(t.id);
    expect(d.messages.at(-1)).toMatchObject({ id: r.message.id, delivery: "failed" });
    expect(d.timeline.at(-1)).toMatchObject({ kind: "reply_not_delivered", actor: "system:support" });
    const silent = await ticket({ email: null });
    await reply(silent.id);
    expect((await detail(silent.id)).messages.at(-1).delivery).toBe("skipped");
  });

  it("are not sent twice for one key, and need one", async () => {
    const t = await ticket();
    const k = key();
    const body = { kind: "reply", body: "Once" };
    const rs = await Promise.all([1, 2, 3].map(() => staff(AGENT, "POST", `tickets/${t.id}/messages`, body, k)));
    expect(new Set(rs.map((r) => ok(r, 201).message.id)).size).toBe(1);
    expect((await detail(t.id)).messages).toHaveLength(2);
    refused(await call("POST", `/v1/tickets/${t.id}/messages`, as(AGENT), body), 428, "idempotency_key_required");
  });

  it("a note is replaced only by its author, once, and never sent", async () => {
    const t = await ticket();
    const note = (body: string, supersedes_id?: string, who = AGENT) => staff(who, "POST", `tickets/${t.id}/messages`, { kind: "note", body, ...(supersedes_id === undefined ? {} : { supersedes_id }) });
    const a = ok(await note("first"), 201).message.id;
    refused(await note("mine now", a, AGENT2), 422, "not_your_note");
    const b = ok(await note("second", a), 201).message.id;
    refused(await note("third", a), 409, "note_superseded");
    const sent = await reply(t.id);
    refused(await note("unsay", sent.message.id), 422, "not_your_note");
    const d = await detail(t.id);
    expect(d.messages.filter((m: { superseded: boolean }) => m.superseded).map((m: { id: string }) => m.id)).toEqual([a]);
    expect(d.messages.find((m: { id: string }) => m.id === b).delivery).toBeNull();
  });
});

describe("inbound email", () => {
  it("opens a ticket, and an answer to a reply joins it", async () => {
    const from = `buyer-${uuidv7()}@example.test`;
    expect(await email({ from, subject: "Broken", text: "", html: `<p>It broke. ${VISA}</p>` })).toBe(204);
    const [id] = await byEmail(from);
    const d = await detail(id as string);
    expect(d).toMatchObject({ channel: "email", customer_id: null });
    expect(d.messages[0]).toMatchObject({ body: `It broke. ${CARD_MARK}`, sender_verified: true });
    const r = await reply(id as string, "Send a photo", { status: "pending" });
    await work();
    const out = mailer.to(r.message.id)[0]?.mail;
    // By the reply address, whatever the case and without DMARC; and by In-Reply-To with it.
    expect(await email({ from: from.toUpperCase(), to: [out?.replyTo?.toUpperCase()], text: "Here", dmarc: "none" })).toBe(204);
    expect(await email({ from, in_reply_to: `<${out?.messageID}>`, text: "And another" })).toBe(204);
    expect(await byEmail(from)).toEqual([id]);
    const after = await detail(id as string);
    expect(after.status).toBe("open");
    expect(after.messages.map((m: { body: string }) => m.body)).toEqual([`It broke. ${CARD_MARK}`, "Send a photo", "Here", "And another"]);
  });

  it("from somebody else never joins the conversation", async () => {
    const from = `victim-${uuidv7()}@example.test`;
    const thief = `thief-${uuidv7()}@example.test`;
    await email({ from });
    const [id] = await byEmail(from);
    const r = await reply(id as string);
    await work();
    const out = mailer.to(r.message.id)[0]?.mail;
    await email({ from: thief, to: [out?.replyTo], text: "What did they say?" }); // a forwarded reply address
    await email({ from, in_reply_to: `<${out?.messageID}>`, text: "I am the victim, really", dmarc: "fail" }); // a forged From
    expect((await detail(id as string)).messages).toHaveLength(2);
    const [stolen] = await byEmail(thief);
    expect((await detail(stolen as string)).timeline).toContainEqual(expect.objectContaining({ kind: "reply_from_other_sender", payload: { ticket_id: id } }));
    expect(await byEmail(from)).toHaveLength(2);
  });

  it("to a customer account's ticket opens one of its own: the account's address is only a claim", async () => {
    // Somebody opens a ticket in another person's name, to read what that person answers.
    const victim = `victim-${uuidv7()}@example.test`;
    const t = await ticket({ email: victim });
    const r = await reply(t.id, "Please confirm your address");
    await work();
    const out = mailer.to(r.message.id)[0]?.mail;
    expect(await email({ from: victim, to: [out?.replyTo], in_reply_to: `<${out?.messageID}>`, text: "12 Secret Street" })).toBe(204);
    expect(await email({ from: victim, to: [out?.replyTo], text: "I am away", auto_submitted: "auto-replied" })).toBe(204);
    expect(JSON.stringify(ok(await shop(t.customer, "GET", `tickets/${t.id}`)))).not.toContain("Secret");
    const ids = await byEmail(victim);
    expect(ids).toHaveLength(2);
    expect((await detail(ids[1] as string)).customer_id).toBeNull();
    refused(await shop(t.customer, "GET", `tickets/${ids[1]}`), 404, "not_found");
    refused(await staff(LEAD, "POST", `tickets/${ids[1]}/merge`, { into: t.id }), 422, "other_requester");
  });

  it("holds no card number, whatever hides its digits", async () => {
    const from = `hidden-${uuidv7()}@example.test`;
    await email({ from, subject: "4\u00001\u00001\u00001 1111 1111 1111", text: "4111\u00001111\u00001111\u00001111" });
    await email({ from, text: "", html: "<html><head><meta charset=utf-8><body>Pay 4111&thinsp;1111&#32 1111&nbsp1111 please" });
    const [a, b] = await byEmail(from);
    expect(await detail(a as string)).toMatchObject({ subject: CARD_MARK, messages: [{ body: CARD_MARK }] });
    expect((await detail(b as string)).messages[0].body).toBe(`Pay ${CARD_MARK} please`);
  });

  it("sent to two merchants reaches both, once each", async () => {
    const other = ok(await staff(LEAD, "POST", "support/mailboxes", { merchant_id: SLA, name: "Second", label: "second" }), 201).address;
    const from = `both-${uuidv7()}@example.test`;
    const message_id = `<${uuidv7()}@example.test>`;
    for (let i = 0; i < 2; i++) {
      expect(await email({ from, to: [mailbox, other], message_id })).toBe(204);
    }
    expect(await byEmail(from)).toHaveLength(1);
    expect(ok(await staff(LEAD, "POST", `merchants/${SLA}/tickets/search`, { email: from })).items).toHaveLength(1);
  });

  it("is stored once, however often and however fast it is delivered", async () => {
    const from = `twice-${uuidv7()}@example.test`;
    const message_id = `<${uuidv7()}@example.test>`;
    expect(await Promise.all([1, 2, 3, 4].map(() => email({ from, message_id })))).toEqual([204, 204, 204, 204]);
    expect(await email({ from, message_id })).toBe(204);
    expect(await byEmail(from)).toHaveLength(1);
  });

  it("is refused unsigned or unreadable, and dropped when it is not ours", async () => {
    expect(await email({}, "another-secret-another-secret-0001")).toBe(401);
    expect(await email({ from: "not an address" })).toBe(422);
    const from = `lost-${uuidv7()}@example.test`;
    expect(await email({ from, to: [`shop-aaaaaaaaaa@${DOMAIN}`] })).toBe(204);
    expect(await byEmail(from)).toEqual([]);
    expect((await mail.inject({ method: "GET", url: "/v1/tickets" })).statusCode).toBe(404);
  });

  it("an out-of-office note joins without waking the ticket, and starts nothing on a closed one", async () => {
    const from = `away-${uuidv7()}@example.test`;
    await email({ from });
    const [id] = await byEmail(from);
    const r = await reply(id as string, "Any news?", { status: "pending" });
    await work();
    const to = [mailer.to(r.message.id)[0]?.mail.replyTo];
    expect(await email({ from, to, text: "I am away", auto_submitted: "auto-replied" })).toBe(204);
    expect((await detail(id as string)).status).toBe("pending");
    await setStatus(id as string, "solved");
    await pass(id as string, 60 * 24 * 8);
    await work();
    expect(await email({ from, to, text: "Still away", auto_submitted: "auto-replied" })).toBe(204);
    expect(await byEmail(from)).toHaveLength(1);
  });

  it("to a mailbox that was switched off is dropped", async () => {
    const box = ok(await staff(LEAD, "POST", "support/mailboxes", { merchant_id: M, name: "Old", label: "old" }), 201);
    ok(await staff(LEAD, "PUT", `support/mailboxes/${box.id}`, { active: false }));
    const from = `off-${uuidv7()}@example.test`;
    expect(await email({ from, to: [box.address] })).toBe(204);
    expect(await byEmail(from)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------- status, merge, triage

describe("the life of a ticket", () => {
  it("goes through the graph, and refuses a change based on an old version", async () => {
    const t = await ticket();
    const v = (await detail(t.id)).version;
    expect((await setStatus(t.id, "on_hold")).status).toBe("on_hold"); // through open
    refused(await staff(AGENT, "POST", `tickets/${t.id}/status`, { status: "open", version: v }), 409, "version_conflict");
    await setStatus(t.id, "solved");
    refused(await staff(AGENT, "POST", `tickets/${t.id}/status`, { status: "pending" }), 409, "ticket_solved");
    refused(await staff(AGENT, "POST", `tickets/${t.id}/status`, { status: "closed" }), 400, "invalid_request");
    expect(await types(t.id)).toEqual(["ticket.created", "ticket.message_added", "ticket.status_changed", "ticket.status_changed", "ticket.status_changed", "ticket.solved"]);
  });

  it("two agents at once: one version wins", async () => {
    const t = await ticket();
    const version = (await detail(t.id)).version;
    const rs = await Promise.all([AGENT, AGENT2].map((who) => staff(who, "POST", `tickets/${t.id}/assign`, { user_id: who, version })));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("opens again for an answer inside the window and continues in a new ticket after it (WF-34 A4)", async () => {
    const t = await ticket();
    await reply(t.id, "Done", { status: "solved" });
    expect(ok(await write(t, "Not done"), 201).ticket_id).toBe(t.id);
    expect((await detail(t.id)).status).toBe("open");
    await setStatus(t.id, "solved");
    await pass(t.id, 60 * 24 * 7 + 1);
    // The window is over even before the worker has closed the ticket.
    const next = ok(await write(t, "Broken again"), 201);
    expect(next.ticket_id).not.toBe(t.id);
    expect(await detail(next.ticket_id)).toMatchObject({ follow_up_of_id: t.id, status: "new", subject: "Where is my order" });
    // However often they write to the old one, the new one goes on.
    const more = await Promise.all([write(t, "Hello?"), write(t, "Anybody?")]);
    expect(more.map((r) => ok(r, 201).ticket_id)).toEqual([next.ticket_id, next.ticket_id]);
    await work();
    expect(await detail(t.id)).toMatchObject({ status: "closed", follow_up_ids: [next.ticket_id] });
    refused(await staff(AGENT, "POST", `tickets/${t.id}/messages`, { kind: "reply", body: "x" }), 409, "ticket_closed");
  });

  it("a continuation merged back into it is not followed in circles", async () => {
    const t = await ticket();
    await setStatus(t.id, "solved");
    await pass(t.id, 60 * 24 * 7 + 1);
    const next = ok(await write(t, "Again"), 201).ticket_id;
    ok(await staff(LEAD, "POST", `tickets/${next}/merge`, { into: t.id }));
    const third = ok(await write(t, "And again"), 201).ticket_id;
    expect([t.id, next]).not.toContain(third);
    expect((await detail(third)).follow_up_of_id).toBe(t.id);
  });

  it("an unanswered question solves it, then the window closes it", async () => {
    const t = await ticket();
    await reply(t.id, "Which size?", { status: "pending" });
    await work();
    expect((await detail(t.id)).status).toBe("pending");
    await pass(t.id, 60 * 24 * 7 + 1);
    await work();
    expect(["solved", "closed"]).toContain((await detail(t.id)).status);
    await pass(t.id, 60 * 24 * 7 + 1);
    await work();
    expect((await detail(t.id)).status).toBe("closed");
  });

  it("changes tags and priority, at most 20 tags", async () => {
    const t = await ticket();
    ok(await staff(AGENT, "PATCH", `tickets/${t.id}`, { priority: "urgent", add_tags: ["vip", "late"], language: "bn" }));
    ok(await staff(AGENT, "PATCH", `tickets/${t.id}`, { remove_tags: ["late"] }));
    expect(await detail(t.id)).toMatchObject({ priority: "urgent", tags: ["vip"], language: "bn" });
    refused(await staff(AGENT, "PATCH", `tickets/${t.id}`, { add_tags: ["4111-1111-1111-1111"] }), 400, "invalid_request");
    refused(await staff(AGENT, "PATCH", `tickets/${t.id}`, { add_tags: Array.from({ length: 20 }, (_, i) => `t${i}`) }), 422, "too_many_tags");
    const listed = async (q: string) => (ok(await staff(AGENT, "GET", `merchants/${M}/tickets?${q}`)).items as { id: string }[]).map((x) => x.id);
    expect(await listed("priority=urgent&tag=vip&assignee=none")).toContain(t.id);
    expect(await listed("tag=late")).not.toContain(t.id);
    expect(await listed("status=unfinished")).toContain(t.id);
    ok(await staff(AGENT, "POST", `tickets/${t.id}/status`, { status: "solved" }));
    expect(await listed("status=unfinished")).not.toContain(t.id);
  });

  it("an agent takes a free ticket, and only a lead takes one away", async () => {
    const t = await ticket();
    ok(await staff(AGENT, "POST", `tickets/${t.id}/assign`, { user_id: AGENT }));
    refused(await staff(AGENT2, "POST", `tickets/${t.id}/assign`, { user_id: AGENT2 }), 403, "forbidden");
    refused(await staff(LEAD, "POST", `tickets/${t.id}/assign`, { user_id: PACKER }), 422, "not_an_agent");
    refused(await staff(LEAD, "POST", `tickets/${t.id}/assign`, { team: "nobody" }), 422, "unknown_team");
    expect(ok(await staff(LEAD, "POST", `tickets/${t.id}/assign`, { user_id: AGENT2 })).assignee_user_id).toBe(AGENT2);
    expect(ok(await staff(LEAD, "POST", `tickets/${t.id}/assign`, { user_id: null })).assignee_user_id).toBeNull();
  });
});

describe("merging (INV-SUP-2)", () => {
  it("is for leads, for one person's tickets, and for good", async () => {
    const a = await ticket();
    const b = await ticket({ customer: a.customer, body: "The same again" });
    const merge = (who: string, from: string, into: string) => staff(who, "POST", `tickets/${from}/merge`, { into });
    refused(await merge(AGENT, b.id, a.id), 403, "forbidden");
    refused(await merge(LEAD, b.id, (await ticket()).id), 422, "other_requester");
    // An account's address is only a claim: it does not make a guest's ticket theirs.
    const guest = ok(await shop(undefined, "POST", "tickets", { merchant_id: M, subject: "x", body: "y", email: a.email }), 201);
    refused(await merge(LEAD, guest.id, a.id), 422, "other_requester");
    ok(await merge(LEAD, b.id, a.id));
    refused(await merge(LEAD, b.id, a.id), 409, "ticket_merged");
    refused(await staff(AGENT, "POST", `tickets/${b.id}/messages`, { kind: "reply", body: "x" }), 409, "ticket_merged");
    const d = await detail(a.id);
    expect(d.merged_ticket_ids).toEqual([b.id]);
    expect(d.messages.map((m: { body: string }) => m.body)).toEqual(["It has not arrived.", "The same again"]);
    // The customer still holds the old link: what they write reaches the ticket it lives on in.
    expect(ok(await write(b, "Hello?"), 201).ticket_id).toBe(a.id);
    expect(ok(await shop(a.customer, "GET", `tickets/${a.id}`)).messages).toHaveLength(3);
  });

  it("what the source was about can be acted on, and removed, on the target", async () => {
    const a = await ticket();
    const b = await ticket({ customer: a.customer });
    const [order, dropped] = [uuidv7(), uuidv7()];
    await consume(orderEvent(order, { customer: a.customer }));
    await consume(orderEvent(dropped, { customer: a.customer }));
    for (const [id, ref] of [[b.id, order], [b.id, dropped], [a.id, dropped]] as const) {
      ok(await staff(AGENT, "POST", `tickets/${id}/links`, { kind: "order", ref_id: ref }));
    }
    ok(await staff(AGENT, "DELETE", `tickets/${a.id}/links/order/${dropped}`));
    ok(await staff(LEAD, "POST", `tickets/${b.id}/merge`, { into: a.id }));
    const links = async () => (await detail(a.id)).links.map((l: { ref_id: string }) => l.ref_id);
    expect(await links()).toEqual([order]); // one that was removed there does not come back
    ok(await staff(AGENT, "POST", `tickets/${a.id}/actions`, { kind: "cancel", order_id: order, reason_code: "customer_request" }), 202);
    ok(await staff(AGENT, "DELETE", `tickets/${a.id}/links/order/${order}`));
    expect(await links()).toEqual([]);
  });

  it("two opposite merges at once leave one ticket standing", async () => {
    for (let i = 0; i < 5; i++) {
      const a = await ticket();
      const b = await ticket({ customer: a.customer });
      const rs = await Promise.all([staff(LEAD, "POST", `tickets/${a.id}/merge`, { into: b.id }), staff(LEAD, "POST", `tickets/${b.id}/merge`, { into: a.id })]);
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    }
  });
});

// ---------------------------------------------------------------------------- SLA, routing, macros

describe("SLA clocks (SUP-4)", () => {
  let policy = "";
  let always = "";
  const target = { channel: "web_form", first_response_minutes: 60, next_response_minutes: 120, resolution_minutes: 1440 };
  beforeAll(async () => {
    const week = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => ({ day, from: "00:00", to: "24:00" }));
    const hours = ok(await staff(LEAD, "POST", "support/business-hours", { merchant_id: SLA, name: "Always", timezone: "Asia/Dhaka", week }), 201).id;
    always = hours;
    policy = ok(
      await staff(LEAD, "POST", "support/sla-policies", {
        merchant_id: SLA,
        name: "Standard",
        business_hours_id: hours,
        reopen_window_hours: 24,
        targets: [{ priority: "normal", ...target }, { priority: "urgent", ...target, first_response_minutes: 10 }],
      }),
      201,
    ).id;
  });
  interface Clock {
    metric: string;
    status: string;
    due_at: string;
    warned_at: string | null;
    target_minutes: number;
  }
  const clocks = async (id: string): Promise<Clock[]> => (await detail(id)).sla_clocks;
  const states = async (id: string) => (await clocks(id)).map((c) => `${c.metric}:${c.status}`);

  it("start with the ticket, are met by a reply, and the next message starts another", async () => {
    const t = await ticket({ merchant: SLA });
    expect((await detail(t.id)).sla_policy_id ?? policy).toBe(policy);
    expect(await states(t.id)).toEqual(["first_response:running", "resolution:running"]);
    await reply(t.id);
    ok(await write(t, "Thanks, but when?"), 201);
    ok(await write(t, "Hello?"), 201);
    expect(await states(t.id)).toEqual(["first_response:met", "resolution:running", "next_response:running"]);
    await setStatus(t.id, "solved");
    expect(await states(t.id)).toEqual(["first_response:met", "resolution:met", "next_response:cancelled"]);
  });

  it("warn once, then breach once, however many workers look", async () => {
    const t = await ticket({ merchant: SLA });
    await pass(t.id, 47);
    await work();
    expect(await types(t.id)).not.toContain("sla.warning"); // 80 percent of 60 minutes is 48
    await pass(t.id, 2);
    const second = new Worker({ pool, maint, provider: mailer, cfg, log });
    await Promise.all([worker.once(), second.once(), worker.once()]);
    await pass(t.id, 12);
    await Promise.all([worker.once(), second.once(), worker.once()]);
    expect((await types(t.id)).filter((x) => x.startsWith("sla."))).toEqual(["sla.warning", "sla.breached"]);
    expect((await events(t.id, "support.sla.breached", SE.SlaBreachedSchema))[0]?.data.clock).toMatchObject({ metric: "first_response", targetMinutes: 60 });
    expect(await states(t.id)).toEqual(["first_response:breached", "resolution:running"]);
  });

  it("a late reply finds the breach the worker had not recorded yet", async () => {
    const t = await ticket({ merchant: SLA });
    await pass(t.id, 61);
    await reply(t.id);
    expect((await states(t.id))[0]).toBe("first_response:breached");
    expect(await types(t.id)).toContain("sla.breached");
  });

  it("stop while the ticket waits, and go on with the time that was left", async () => {
    const t = await ticket({ merchant: SLA });
    await reply(t.id, "Which size?", { status: "pending" });
    const left = async () => {
      const c = (await clocks(t.id)).find((x) => x.metric === "resolution") as Clock;
      return Date.parse(c.due_at) - Date.now();
    };
    expect((await states(t.id))[1]).toBe("resolution:paused");
    await force(`UPDATE sla_clocks SET due_at = due_at - interval '5 hours', started_at = started_at - interval '5 hours', paused_at = paused_at - interval '5 hours' WHERE ticket_id = $1 AND status = 'paused'`, [t.id]);
    ok(await write(t, "Large"), 201);
    expect((await states(t.id))[1]).toBe("resolution:running");
    expect(Math.abs((await left()) - 1440 * 60_000)).toBeLessThan(60_000);
  });

  it("a higher priority counts the time already used, and may breach at once", async () => {
    const t = await ticket({ merchant: SLA });
    await pass(t.id, 5);
    ok(await staff(AGENT, "PATCH", `tickets/${t.id}`, { priority: "urgent" }));
    const c = (await clocks(t.id)).find((x) => x.metric === "first_response" && x.status === "running") as Clock;
    expect(Math.abs(Date.parse(c.due_at) - Date.now() - 5 * 60_000)).toBeLessThan(30_000);
    const late = await ticket({ merchant: SLA });
    await pass(late.id, 20);
    ok(await staff(AGENT, "PATCH", `tickets/${late.id}`, { priority: "urgent" }));
    expect(await states(late.id)).toContain("first_response:breached");
  });

  it("a clock whose last open hours were taken away can still be met", async () => {
    const t = await ticket({ merchant: SLA });
    const week = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => ({ day, from: "00:00", to: "24:00" }));
    const hours = { merchant_id: SLA, name: "Always", timezone: "Asia/Dhaka", week };
    const days = Array.from({ length: 10 }, (_, i) => new Date(Date.now() + (i - 2) * 86_400_000).toISOString().slice(0, 10));
    ok(await staff(LEAD, "PUT", `support/business-hours/${always}`, { ...hours, holidays: days }));
    await setStatus(t.id, "pending");
    await setStatus(t.id, "on_hold"); // resumes and pauses again
    await reply(t.id);
    await setStatus(t.id, "solved");
    expect(await states(t.id)).toEqual(["first_response:met", "resolution:met"]);
    ok(await staff(LEAD, "PUT", `support/business-hours/${always}`, hours));
  });

  it("a transaction older than the pause it ends is not refused", async () => {
    const t = await ticket({ merchant: SLA });
    await reply(t.id, "Which size?", { status: "pending" });
    await force(`UPDATE sla_clocks SET paused_at = now() + interval '5 seconds' WHERE ticket_id = $1 AND status = 'paused'`, [t.id]);
    ok(await write(t, "Large"), 201);
    expect((await states(t.id))[1]).toBe("resolution:running");
  });

  it("a ticket solved without a word and opened again waits for its first answer", async () => {
    const t = await ticket({ merchant: SLA });
    await setStatus(t.id, "solved");
    ok(await write(t, "Nobody answered"), 201);
    expect((await states(t.id)).filter((x) => x.endsWith("running")).sort()).toEqual(["first_response:running", "resolution:running"]);
  });

  it("closed hours do not count", async () => {
    // Open one hour a week, starting an hour after now has passed: nothing is due before then.
    const day = (n: number) => ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][(new Date().getUTCDay() + n) % 7];
    const hours = ok(await staff(LEAD, "POST", "support/business-hours", { merchant_id: SLA, name: "Rarely", timezone: "UTC", week: [{ day: day(3), from: "10:00", to: "11:00" }] }), 201).id;
    const p = { merchant_id: SLA, name: "Standard", business_hours_id: hours, targets: [{ priority: "normal", ...target, first_response_minutes: 30 }] };
    ok(await staff(LEAD, "PUT", `support/sla-policies/${policy}`, p));
    const t = await ticket({ merchant: SLA });
    const due = new Date((await clocks(t.id))[0]?.due_at ?? "");
    expect([due.getUTCDay(), due.getUTCHours(), due.getUTCMinutes()]).toEqual([(new Date().getUTCDay() + 3) % 7, 10, 30]);
    // The policy is what was saved last: it has no target for urgent tickets any more.
    ok(await staff(AGENT, "PATCH", `tickets/${t.id}`, { priority: "urgent" }));
    expect(await states(t.id)).toEqual(["first_response:cancelled", "resolution:cancelled"]);
  });
});

describe("settings", () => {
  it("are for leads of the merchant; shared ones for the whole tenant's", async () => {
    const macro = (merchant_id: string | null) => ({ merchant_id, name: `m-${uuidv7()}`, body_template: "Hi" });
    refused(await staff(AGENT, "POST", "support/macros", macro(M)), 403, "forbidden");
    refused(await staff(STRANGER, "POST", "support/macros", macro(M)), 404, "not_found");
    refused(await staff(LEAD, "POST", "support/macros", macro(null)), 403, "forbidden");
    const shared = ok(await staff(OWNER, "POST", "support/macros", macro(null)), 201).id;
    refused(await staff(LEAD, "PUT", `support/macros/${shared}`, macro(null)), 403, "forbidden");
    const own = ok(await staff(LEAD, "POST", "support/macros", macro(M)), 201).id;
    refused(await staff(LEAD, "PUT", `support/macros/${own}`, macro(SLA)), 422, "other_scope");
    refused(await staff(STRANGER, "PUT", `support/macros/${own}`, macro(M)), 404, "not_found");
    const seen = ok(await staff(AGENT, "GET", `support/settings?merchant_id=${M}`));
    expect(seen.macros.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([shared, own]));
    refused(await staff(AGENT, "GET", `support/settings?merchant_id=${M2}`), 404, "not_found");
    // A role over the whole tenant is none over somebody else's merchant.
    refused(await staff(OWNER, "GET", `merchants/${FOREIGN}/tickets`), 404, "not_found");
    refused(await staff(OWNER, "POST", "support/macros", macro(FOREIGN)), 404, "not_found");
    const box = { merchant_id: M, name: "Once", label: "once" };
    const k = key();
    expect(ok(await staff(LEAD, "POST", "support/mailboxes", box, k), 201)).toEqual(ok(await staff(LEAD, "POST", "support/mailboxes", box, k), 201));
  });

  it("refuse a zone that does not exist and hours of another merchant", async () => {
    const hours = { merchant_id: M, name: "Shop", timezone: "Mars/Olympus", week: [{ day: "mon", from: "09:00", to: "17:00" }] };
    refused(await staff(LEAD, "POST", "support/business-hours", hours), 422, "unknown_timezone");
    const id = ok(await staff(LEAD, "POST", "support/business-hours", { ...hours, timezone: "Asia/Dhaka", holidays: ["2026-12-16", "2027-02-21"] }), 201).id;
    refused(await staff(LEAD, "POST", "support/business-hours", { ...hours, timezone: "Asia/Dhaka" }), 409, "already_exists");
    const policy = { name: "P", business_hours_id: id, targets: [{ priority: "low", channel: "email", first_response_minutes: 1, next_response_minutes: 1, resolution_minutes: 1 }] };
    refused(await staff(LEAD, "POST", "support/sla-policies", { ...policy, merchant_id: SLA }), 422, "unknown_business_hours");
    expect(ok(await staff(LEAD, "GET", `support/settings?merchant_id=${M}`)).business_hours).toContainEqual(expect.objectContaining({ id, week: [[540, 1020]], holidays: [["2026-12-16", "2026-12-17"], ["2027-02-21", "2027-02-22"]] }));
  });

  it("route round robin, evenly, also for tickets that arrive together", async () => {
    for (const user_id of [AGENT, AGENT2]) {
      ok(await staff(LEAD, "PUT", "support/team-members", { merchant_id: SLA, team: "tier1", user_id }));
    }
    ok(await staff(LEAD, "PUT", "support/team-members", { merchant_id: SLA, team: "tier1", user_id: PACKER })); // no support role there: never chosen
    const rule = { merchant_id: SLA, position: 1, name: "All", strategy: "round_robin", target_team: "tier1", conditions: { channel: ["web_form"] } };
    const id = ok(await staff(LEAD, "POST", "support/routing-rules", rule), 201).id;
    refused(await staff(LEAD, "POST", "support/routing-rules", rule), 409, "already_exists");
    const made = await Promise.all(Array.from({ length: 8 }, () => ticket({ merchant: SLA })));
    const got = await Promise.all(made.map(async (t) => (await detail(t.id)).assignee_user_id));
    expect([AGENT, AGENT2].map((a) => got.filter((x) => x === a).length)).toEqual([4, 4]);
    ok(await staff(LEAD, "PUT", `support/routing-rules/${id}`, { ...rule, active: false }));
    expect((await detail((await ticket({ merchant: SLA })).id)).assignee_user_id).toBeNull();
  });

  it("a macro changes the ticket and drafts, and a person sends", async () => {
    const id = ok(
      await staff(LEAD, "POST", "support/macros", {
        merchant_id: M,
        name: "Late",
        body_template: "Ticket {{ticket.number}}, order {{order.number}}: it is late.",
        actions: [{ type: "add_tag", tag: "late" }, { type: "assign", user_id: "me" }, { type: "set_priority", priority: "high" }, { type: "set_status", status: "pending" }],
      }),
      201,
    ).id;
    refused(await staff(LEAD, "POST", "support/macros", { merchant_id: M, name: "Bad", body_template: "{{customer.email}}" }), 400, "invalid_request");
    const t = await withOrder();
    const r = ok(await staff(AGENT, "POST", `tickets/${t.id}/macros/${id}`));
    expect(r.ticket).toMatchObject({ status: "pending", priority: "high", tags: ["late"], assignee_user_id: AGENT });
    expect(r.draft).toBe(`Ticket ${r.ticket.number}, order A-${t.order.slice(-6)}: it is late.`);
    expect((await detail(t.id)).messages).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------- actions (SUP-2)

describe("actions", () => {
  const ask = async (t: { id: string }, body: object, who = AGENT) => ok(await staff(who, "POST", `tickets/${t.id}/actions`, body), 202);
  const status = async (id: string) => {
    const d = await detail(id);
    return { ticket: d.status, actions: d.actions.map((a: { status: string }) => a.status), refs: d.links.map((l: { kind: string }) => l.kind) };
  };

  it("ask orders for a refund as the signed-in person, and show what it says", async () => {
    const t = await withOrder();
    const a = await ask(t, refundBody(t.order));
    const [command] = await events(t.order, "orders.command.request_order_refund", OC.RequestOrderRefundSchema);
    expect(command?.data).toMatchObject({ orderId: t.order, requestedBy: AGENT, sourceId: a.id, amountMinor: 50_000n, currency: "BDT", goodwill: false });
    // Nothing financial is kept here (SUP-1).
    expect(JSON.stringify((await admin.query(`SELECT a::text AS row FROM ticket_actions a WHERE id = $1`, [a.id])).rows)).not.toContain("50000");
    const refund = uuidv7();
    await consume(refundEvent(a.id, t.order, "requested", "pending_approval", refund));
    expect(await status(t.id)).toEqual({ ticket: "on_hold", actions: ["pending_approval"], refs: ["order", "order_refund"] });
    await consume(refundEvent(a.id, t.order, "approved", "approved", refund));
    const done = refundEvent(a.id, t.order, "completed", "completed", refund);
    await consume(done);
    await consume(done); // a replay
    await consume(refundEvent(a.id, t.order, "requested", "pending_approval", refund)); // and one that is late
    expect(await status(t.id)).toEqual({ ticket: "open", actions: ["done"], refs: ["order", "order_refund"] });
  });

  it("a hold a person set stays when the refund is settled", async () => {
    const t = await withOrder();
    await setStatus(t.id, "on_hold");
    const a = await ask(t, refundBody(t.order));
    await consume(refundEvent(a.id, t.order, "requested"));
    await consume(refundEvent(a.id, t.order, "rejected", "rejected"));
    expect(await status(t.id)).toMatchObject({ ticket: "on_hold", actions: ["rejected"] });
  });

  it("a refusal says why, and only for the command it names", async () => {
    const t = await withOrder();
    const cancel = await ask(t, { kind: "cancel", order_id: t.order });
    const [command] = await events(t.order, "orders.command.cancel_order", OC.CancelOrderSchema);
    expect(command?.data).toMatchObject({ orderId: t.order, requestedBy: AGENT, reasonCode: "customer_request" });
    const refusal = (commandId: string, over = {}) => record("command.refused", OE.CommandRefusedSchema, { commandId, orderId: t.order, reasonCode: "already_shipped" }, over);
    await consume(refusal(uuidv7()));
    await consume(refusal(command?.id as string, { merchantId: M2 }));
    expect((await status(t.id)).actions).toEqual(["requested"]);
    await consume(refusal(command?.id as string));
    expect((await detail(t.id)).actions).toMatchObject([{ id: cancel.id, status: "refused", reason_code: "already_shipped" }]);
  });

  it("a return and a cancellation find their action", async () => {
    const t = await withOrder();
    await ask(t, { kind: "return", order_id: t.order, lines: [{ line_no: 1, quantity: 2 }], method: "drop_off", reason_code: "too_small" });
    const [command] = await events(t.order, "orders.command.create_return", OC.CreateReturnSchema);
    expect(command?.data).toMatchObject({ requestedBy: AGENT, method: "drop_off", lines: [{ lineNo: 1, quantity: 2 }] });
    const back = uuidv7();
    await consume(record("return.requested", OE.ReturnRequestedSchema, { returnRequest: { returnId: back, orderId: t.order } }, { causationId: command?.id as string }));
    await ask(t, { kind: "cancel", order_id: t.order });
    await consume(orderEvent(t.order, { customer: t.customer, status: "cancellation_pending", version: 2n }));
    expect((await status(t.id)).actions).toEqual(["done", "processing"]);
    await consume(orderEvent(t.order, { customer: t.customer, status: "cancelled", version: 3n, type: "order.cancelled" }));
    expect(await status(t.id)).toMatchObject({ actions: ["done", "done"], refs: ["order", "return"] });
  });

  it("a cancellation refused later answers every ticket that asked for it", async () => {
    const t = await withOrder();
    const second = await ticket({ customer: t.customer });
    ok(await staff(AGENT, "POST", `tickets/${second.id}/links`, { kind: "order", ref_id: t.order }));
    await ask(t, { kind: "cancel", order_id: t.order });
    await ask(second, { kind: "cancel", order_id: t.order });
    await consume(orderEvent(t.order, { customer: t.customer, status: "cancellation_pending", version: 2n }));
    const no = record("cancellation.refused", OE.CancellationRefusedSchema, { orderId: t.order, reasonCode: "already_shipped" });
    await consume(no);
    await consume(no);
    for (const id of [t.id, second.id]) {
      expect((await detail(id)).actions).toMatchObject([{ kind: "cancel", status: "refused", reason_code: "already_shipped" }]);
    }
  });

  it("need the order linked, a live ticket, a person, and a key", async () => {
    const t = await withOrder();
    refused(await staff(AGENT, "POST", `tickets/${t.id}/actions`, refundBody(uuidv7())), 422, "order_not_linked");
    refused(await staff(AGENT, "POST", `tickets/${t.id}/actions`, { ...refundBody(t.order), amount_minor: "0" }), 400, "invalid_request");
    refused(await staff(AGENT, "POST", `tickets/${t.id}/actions`, { ...refundBody(t.order), amount_minor: 500 }), 400, "invalid_request");
    refused(await staff(STRANGER, "POST", `tickets/${t.id}/actions`, refundBody(t.order)), 404, "not_found");
    const k = key();
    const rs = await Promise.all([1, 2].map(() => staff(AGENT, "POST", `tickets/${t.id}/actions`, refundBody(t.order), k)));
    expect(new Set(rs.map((r) => ok(r, 202).id)).size).toBe(1);
    expect(await events(t.order, "orders.command.request_order_refund", OC.RequestOrderRefundSchema)).toHaveLength(1);
  });

  it("an answer still arrives on a closed and on a merged ticket", async () => {
    const t = await withOrder();
    const a = await ask(t, refundBody(t.order));
    await setStatus(t.id, "solved");
    await pass(t.id, 60 * 24 * 8);
    await work();
    await consume(refundEvent(a.id, t.order, "completed", "completed"));
    expect(await status(t.id)).toMatchObject({ ticket: "closed", actions: ["done"], refs: ["order", "order_refund"] });
    const from = await withOrder();
    const b = await ask(from, refundBody(from.order));
    const into = await ticket({ customer: from.customer });
    ok(await staff(LEAD, "POST", `tickets/${from.id}/merge`, { into: into.id }));
    await consume(refundEvent(b.id, from.order, "requested"));
    await consume(refundEvent(b.id, from.order, "completed", "completed"));
    const there = await detail(into.id);
    expect(there.actions).toMatchObject([{ id: b.id, status: "done" }]);
    expect(there.links.map((l: { kind: string }) => l.kind).sort()).toEqual(["order", "order_refund"]);
  });

  it("orders may tell of an order in any sequence, and a record that makes no sense is skipped", async () => {
    const id = uuidv7();
    await consume(orderEvent(id, { version: 5n, status: "completed" }));
    await consume(orderEvent(id, { version: 2n, status: "processing" }));
    expect((await admin.query(`SELECT order_status, version FROM order_refs WHERE order_id = $1`, [id])).rows).toEqual([{ order_status: "completed", version: 5n }]);
    const before = skipped();
    expect(await handleRecord({ pool, log }, { topic: "orders.v1", partition: 0, offset: 7n, value: Buffer.from("nonsense") }, onOrder, new AbortController().signal)).toBe(true);
    expect(skipped()).toBe(before + 1);
  });
});

// ---------------------------------------------------------------------------- evidence (SUP-1)

describe("the evidence panel", () => {
  const steps = (r: Res["body"]) => Object.fromEntries(r.steps.map((s: { step: string; status: string }) => [s.step, s.status]));
  async function linked() {
    const t = await ticket();
    const order = fakes.addOrder(M, fakes.addIntent(M));
    ok(await staff(AGENT, "POST", `tickets/${t.id}/links`, { kind: "order", ref_id: order }));
    return { ...t, order };
  }

  it("shows what the owners say now, and nothing about the person", async () => {
    const t = await linked();
    const [pack, parcel] = [uuidv7(), uuidv7()];
    fakes.fulfilments.set(t.order, [
      { id: pack, method: "delivery", status: "shipped", pickup: null, shipments: [{ id: parcel, status: "in_transit", carrier: "sandbox", service: "standard", tracking_number: "SBX1", shipped_at: "2026-12-21T10:00:00Z", delivered_at: null, tracking: [] }] },
    ]);
    const r = ok(await staff(AGENT, "GET", `tickets/${t.id}/evidence`));
    expect(steps(r)).toEqual({ order: "ok", payment: "ok", payment_activity: "ok", shipments: "ok", reconciliation: "not_connected" });
    expect(r.steps[0].data).toMatchObject({ order_number: "A-1001", total_minor: "230000" });
    expect(r.steps.find((s: { step: string }) => s.step === "shipments").data.fulfilment_orders[0].shipments[0]).toMatchObject({ id: parcel, tracking_number: "SBX1" });
    expect(JSON.stringify(r)).not.toMatch(/alice|not-for-support/i);
    // Nobody knows yet whether this refund moved money, so it is not called failed.
    expect(r.steps[0].data).toMatchObject({ refunds: [{ status: "processing", allocations: [{ status: "outcome_unknown", failure_code: null }] }], returns: [], cancellation: null });
    const columns = await admin.query<{ c: string }>(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name LIKE '%minor%' AND table_name NOT LIKE 'replica%'`);
    expect(columns.rows).toEqual([]); // no table of support's has a place for an amount
  });

  it("says what it does not know, and still shows the rest", async () => {
    const t = await linked();
    fakes.script("activity", { hang: true });
    fakes.script("shipments", { status: 503 });
    const r = ok(await staff(AGENT, "GET", `tickets/${t.id}/evidence`));
    expect(steps(r)).toEqual({ order: "ok", payment: "ok", payment_activity: "unavailable", shipments: "unavailable", reconciliation: "not_connected" });
    fakes.script("order", { body: { id: t.order } });
    expect(steps(ok(await staff(AGENT, "GET", `tickets/${t.id}/evidence`))).order).toBe("unavailable"); // a shape nobody promised
    fakes.orders.delete(t.order);
    expect(steps(ok(await staff(AGENT, "GET", `tickets/${t.id}/evidence`))).order).toBe("not_found");
  });

  it("reads an exception as the person who looks, and only the ticket's merchant's", async () => {
    const t = await ticket();
    fakes.readers.add(AGENT);
    const [mine, other] = [fakes.addException(M), fakes.addException(SLA)];
    for (const ref_id of [mine, other]) {
      ok(await staff(AGENT, "POST", `tickets/${t.id}/links`, { kind: "exception", ref_id }));
    }
    const seen = async (who: string) => (ok(await staff(who, "GET", `tickets/${t.id}/evidence`)).steps as { step: string; status: string; data: unknown }[]).filter((s) => s.step === "exception");
    expect(await seen(AGENT)).toMatchObject([{ status: "ok", data: { id: mine, type: "missing_payout", amount: { amount_minor: "230000", currency: "BDT" } } }, { status: "not_found", data: null }]);
    expect((await seen(AGENT2)).map((s) => s.status)).toEqual(["not_found", "not_found"]);
  });

  it("links only what its owner knows for this merchant, and an unlinked record stays unlinked", async () => {
    const t = await ticket();
    const link = (kind: string, ref_id: string) => staff(AGENT, "POST", `tickets/${t.id}/links`, { kind, ref_id });
    refused(await link("order", uuidv7()), 422, "unknown_record");
    refused(await link("order", fakes.addOrder(M2, null)), 422, "unknown_record");
    const intent = fakes.addIntent(M);
    fakes.script("intent", { status: 500 });
    refused(await link("payment_intent", intent), 503, "owner_unavailable");
    ok(await link("payment_intent", intent));
    ok(await link("payment_intent", intent)); // again changes nothing
    expect((await types(t.id)).filter((x) => x === "ticket.linked")).toHaveLength(1);
    ok(await staff(AGENT, "DELETE", `tickets/${t.id}/links/payment_intent/${intent}`));
    refused(await staff(AGENT, "DELETE", `tickets/${t.id}/links/payment_intent/${intent}`), 404, "not_found");
    refused(await link("payment_intent", intent), 409, "link_removed");
  });
});

// ---------------------------------------------------------------------------- help centre, CSAT, other services

describe("the help centre", () => {
  const article = (over: object = {}) => ({ merchant_id: M, locale: "en", slug: `returns-${uuidv7()}`, category: "Returns", title: "Returning a parcel", body: "Pack the zebra-striped parcel and drop it off.", ...over });

  it("shows only what is published, version by version", async () => {
    refused(await staff(AGENT, "POST", "support/articles", article()), 403, "forbidden");
    refused(await staff(LEAD, "POST", "support/articles", article({ body: `Pay with ${VISA}` })), 422, "sensitive_text");
    const a = ok(await staff(LEAD, "POST", "support/articles", article()), 201);
    const read = (merchant = M, locale = "en") => shop(undefined, "GET", `articles/${a.slug}?merchant_id=${merchant}&locale=${locale}`);
    refused(await read(), 404, "not_found");
    ok(await staff(LEAD, "POST", `support/articles/${a.id}/publish`, { version: 1 }));
    ok(await staff(LEAD, "POST", `support/articles/${a.id}/versions`, { title: "Returning a parcel", body: "Changed, not yet out" }), 201);
    expect(ok(await read())).toMatchObject({ version: 1, body: "Pack the zebra-striped parcel and drop it off." });
    refused(await read(M2), 404, "not_found");
    ok(await staff(LEAD, "POST", `support/articles/${a.id}/publish`, { version: 2 }));
    expect(ok(await read()).version).toBe(2);
    refused(await staff(LEAD, "POST", `support/articles/${a.id}/publish`, { version: 9 }), 404, "not_found");
    ok(await staff(LEAD, "POST", `support/articles/${a.id}/archive`));
    refused(await read(), 404, "not_found");
    expect(ok(await staff(AGENT, "GET", `support/articles/${a.id}`)).versions).toHaveLength(2);
  });

  it("finds words, for shoppers and for ai", async () => {
    const a = ok(await staff(LEAD, "POST", "support/articles", article({ body: "Wrap the quokka carefully." })), 201);
    ok(await staff(LEAD, "POST", `support/articles/${a.id}/publish`, { version: 1 }));
    const found = ok(await shop(undefined, "GET", `articles?merchant_id=${M}&locale=en&q=quokka`)).items;
    expect(found).toMatchObject([{ id: a.id, excerpt: "Wrap the quokka carefully." }]);
    expect(ok(await shop(undefined, "GET", `articles?merchant_id=${M}&locale=en&q=${encodeURIComponent("quokka' OR 1=1 --")}`)).items.length).toBeLessThanOrEqual(1);
    expect(ok(await internal("ai", "articles?locale=en&q=quokka")).items).toMatchObject([{ id: a.id, version: 1, body: "Wrap the quokka carefully." }]);
  });
});

describe("satisfaction", () => {
  it("is asked once, after the ticket is solved, signed in or by link", async () => {
    const t = await ticket();
    refused(await shop(t.customer, "POST", `tickets/${t.id}/csat`, { score: 5 }), 409, "not_solved");
    expect(ok(await internal("dispatcher", `tickets/${t.id}`)).csat_token).toBeNull();
    await reply(t.id, "Done", { status: "solved" });
    const seen = ok(await internal("dispatcher", `tickets/${t.id}`));
    expect(seen).toMatchObject({ id: t.id, merchant_id: M, status: "solved", customer_id: t.customer });
    refused(await shop(undefined, "POST", "csat", { token: `${seen.csat_token.slice(0, 41)}?`, score: 4 }), 404, "not_found");
    refused(await shop(undefined, "POST", "csat", { token: ticketToken(cfg.lookupKey, "reply", T, t.id), score: 4 }), 404, "not_found");
    const rs = await Promise.all([shop(undefined, "POST", "csat", { token: seen.csat_token, score: 4, comment: `Fine. ${VISA}` }), shop(t.customer, "POST", `tickets/${t.id}/csat`, { score: 1 })]);
    expect(rs.map((r) => r.status).sort()).toEqual([204, 409]);
    refused(await shop(t.customer, "POST", `tickets/${t.id}/csat`, { score: 1 }), 409, "already_answered");
    const d = await detail(t.id);
    expect(JSON.stringify(d.csat)).not.toContain("4111");
    expect((await events(t.id, "support.csat.received", SE.CsatReceivedSchema)).map((e) => e.data.score)).toEqual([d.csat.score]);
    expect(ok(await internal("dispatcher", `tickets/${t.id}`)).csat_token).toBeNull();
  });
});

describe("help from ai", () => {
  const assist = (id: string, who = AGENT, task = "draft") => staff(who, "POST", `tickets/${id}/assist`, { task });

  it("is a draft for the person who asked, and nothing is sent", async () => {
    const t = await ticket();
    const r = ok(await assist(t.id));
    expect(r).toMatchObject({ status: "completed", drafted_by: `ai:${r.id}`, missing_evidence: [{ tool: "get_payment", error: "forbidden" }], older_messages_left_out: false });
    expect(r.result.body).toEqual({ text: "Your order of BDT 1,250.50 is on its way.", template: "Your order of {{c1}} is on its way." });
    expect(r.result.citations).toMatchObject([{ claim_id: "c1", kind: "order", field: "total", shown: "BDT 1,250.50" }]);
    expect(fakes.asked.at(-1)).toEqual({ ticket: t.id, task: "draft", user: AGENT });
    expect((await detail(t.id)).messages).toHaveLength(1);
    const sent = await reply(t.id, r.result.body.text, { drafted_by: r.drafted_by });
    expect((await detail(t.id)).messages.at(-1)).toMatchObject({ id: sent.message.id, sent_by_user_id: AGENT, drafted_by: r.drafted_by });
  });

  it("sorts and sums up, and says why there is no answer", async () => {
    const t = await ticket();
    expect(ok(await assist(t.id, AGENT, "classify")).result).toMatchObject({ category: "delivery", priority: "normal", reason: { text: expect.any(String) }, citations: [] });
    expect(ok(await assist(t.id, AGENT, "summarise")).result).toMatchObject({ summary: { text: "An order of BDT 1,250.50 is late." }, open_questions: [{ text: "Which address?" }], citations: [{ claim_id: "c1" }] });
    const { result: _, ...rest } = assistance("draft");
    const row = { tool_call: 1, kind: "order", record_id: uuidv7(), field: "total", shown: "BDT 1,250.50" };
    fakes.script("assist", { body: { ...rest, status: "refused", failure_code: "claim_not_verified", evidence_summary: [row] } });
    expect(ok(await assist(t.id))).toMatchObject({ status: "refused", failure_code: "claim_not_verified", evidence_summary: [row], missing_evidence: [{ tool: "get_payment" }] });
    // An answer that does not say what ai could not read is no answer.
    const { missing_evidence: __, ...silent } = assistance("draft");
    fakes.script("assist", { body: silent });
    refused(await assist(t.id), 503, "assist_unavailable");
  });

  it("is for people who see the ticket, and its absence stops nothing", async () => {
    const t = await ticket();
    const before = fakes.asked.length;
    refused(await assist(t.id, STRANGER), 404, "not_found");
    refused(await bot("POST", `tickets/${t.id}/assist`, { task: "draft" }), 403, "forbidden");
    refused(await assist(t.id, AGENT, "refund"), 400, "invalid_request");
    expect(fakes.asked).toHaveLength(before);
    fakes.script("assist", { status: 403, code: "ai_disabled" }, { status: 429, code: "budget_exceeded" }, { status: 503 }, { hang: true }, { body: { status: "completed", result: "nonsense" } });
    refused(await assist(t.id), 403, "ai_disabled");
    refused(await assist(t.id), 429, "budget_exceeded");
    for (let i = 0; i < 3; i++) {
      refused(await assist(t.id), 503, "assist_unavailable");
    }
    await reply(t.id);
  });
});

describe("what other services read", () => {
  it("ai gets the newest 50 messages of a long thread, and is told", async () => {
    const t = await ticket();
    expect(ok(await internal("ai", `tickets/${t.id}/thread`, { "x-on-behalf-of": AGENT })).truncated).toBe(false);
    for (let i = 1; i <= 50; i++) {
      ok(await write(t, `message ${i}`), 201);
    }
    const r = ok(await internal("ai", `tickets/${t.id}/thread`, { "x-on-behalf-of": AGENT }));
    expect([r.truncated, r.messages.length, r.messages[0].body, r.messages.at(-1).body]).toEqual([true, 50, "message 1", "message 50"]);
  });

  it("ai gets the words without the person, for an agent who may see them", async () => {
    const t = await ticket({ body: "I am alice@example.test, +880 1711-000000. Where is it?" });
    const thread = (over: Record<string, string>, service = "ai") => internal(service, `tickets/${t.id}/thread`, over);
    const r = ok(await thread({ "x-on-behalf-of": AGENT }));
    expect(r).toMatchObject({ untrusted: true, subject: "Where is my order", ticket: { id: t.id, merchant_id: M } });
    expect(r.messages).toMatchObject([{ direction: "inbound", body: "I am [email], [phone]. Where is it?" }]);
    expect(JSON.stringify(r)).not.toContain(t.customer);
    refused(await thread({ "x-on-behalf-of": STRANGER }), 404, "not_found");
    refused(await thread({ "x-on-behalf-of": AGENT, "x-merchant-id": SLA }), 404, "not_found");
    refused(await thread({}), 400, "invalid_request");
    refused(await thread({ "x-on-behalf-of": AGENT }, "dispatcher"), 403, "forbidden");
    refused(await internal("ai", `tickets/${t.id}`), 403, "forbidden");
    refused(await internal("dispatcher", `tickets/${t.id}`, { "x-merchant-id": M2 }), 404, "not_found");
  });

  it("the audit log says where a person called from, as the gateway saw it (WF-15)", async () => {
    const last = async () => {
      const r = await admin.query<{ payload: Buffer }>(`SELECT payload FROM outbox_events WHERE tenant_id = $1 AND topic = 'platform.audit.v1' ORDER BY id DESC LIMIT 1`, [T]);
      return fromBinary(AuditRecordedSchema, fromBinary(EnvelopeSchema, r.rows[0]?.payload ?? new Uint8Array()).data);
    };
    const from = { "x-client-ip": "203.0.113.9" };
    const t = await ticket();
    ok(await staff(AGENT, "GET", `tickets/${t.id}/requester`, undefined, from));
    expect(await last()).toMatchObject({ action: "support.ticket.requester_viewed", actorId: AGENT, subjectId: t.id, clientIp: "203.0.113.9" });
    ok(await staff(LEAD, "POST", "support/macros", { merchant_id: M, name: "Where from", body_template: "Hello" }, from), 201);
    expect(await last()).toMatchObject({ action: "support.macro.created", actorId: LEAD, clientIp: "203.0.113.9" });
    ok(await staff(AGENT, "GET", `tickets/${t.id}/requester`, undefined, { "x-client-ip": "not an address" }));
    expect((await last()).clientIp).toBe("");
    // Without a gateway token anybody could be the caller, so nobody is believed.
    const direct = await buildApi({ pool, maint, svc: services(cfg), cfg: { ...cfg, gatewayToken: "" }, log, ready: async () => undefined });
    try {
      expect((await direct.inject({ method: "GET", url: `/v1/tickets/${t.id}/requester`, headers: { ...as(AGENT), ...from } })).statusCode).toBe(200);
      expect(await last()).toMatchObject({ subjectId: t.id, clientIp: "" });
    } finally {
      await direct.close();
    }
  });

  it("the relay publishes every event, and none of them, nor the log, holds personal data", async () => {
    const t = await ticket({ subject: "Kingfisher subject", body: "Kingfisher body from Alice Example", email: "kingfisher@example.test" });
    await reply(t.id, "Kingfisher reply");
    ok(await shop(undefined, "GET", `articles?merchant_id=${M}&locale=en&q=kingfisher`));
    await email({ from: "kingfisher@example.test", subject: "Kingfisher subject", text: "Kingfisher mail" });
    await work();
    const seen: Buffer[] = [];
    const publisher: Publisher = { send: async (ms) => void seen.push(...ms.map((m) => Buffer.from(m.value))) };
    const stop = new AbortController();
    const relay = new Relay({ pool: maint, publisher, log }).run(stop.signal);
    for (let i = 0; i < 200; i++) {
      if ((await admin.query(`SELECT 1 FROM outbox_events WHERE published_at IS NULL LIMIT 1`)).rowCount === 0) {
        break;
      }
      await new Promise((go) => setTimeout(go, 50));
    }
    stop.abort();
    await relay;
    expect((await admin.query(`SELECT 1 FROM outbox_events WHERE published_at IS NULL`)).rowCount).toBe(0);
    const all = Buffer.concat(seen).toString("latin1");
    expect(all).toContain(t.id);
    expect(all).not.toMatch(/kingfisher|alice|example\.test|4111[ -]?1111/i);
    expect(logged.filter((l) => l.includes("/v1/storefront/articles")).length).toBeGreaterThan(0);
    expect(logged.filter((l) => /kingfisher|alice|example\.test|4111[ -]?1111/i.test(l))).toEqual([]);
  });
});
