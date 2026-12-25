// In-process fakes: orders, payments and fulfilment on one HTTP server, answering in the shapes their real
// internal APIs have, and a mail provider that remembers what it was asked. A test can script the next
// answers of either.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { v7 as uuidv7 } from "uuid";
import type { MessageProvider, OutgoingMail, SendResult } from "../../src/mail/provider.js";

export const DOWNSTREAM_TOKEN = "fake-downstream-token-for-integration-0001";
export type Script = { status: number; code?: string } | { hang: true } | { body: unknown };

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};

export class Fakes {
  private server!: Server;
  url = "";
  private readonly scripts = new Map<string, Script[]>();
  /** Records by ID, each with the merchant it belongs to. */
  readonly orders = new Map<string, Record<string, unknown>>();
  readonly intents = new Map<string, Record<string, unknown>>();
  readonly fulfilments = new Map<string, unknown[]>();
  readonly exceptions = new Map<string, Record<string, unknown>>();
  /** What ai was asked: the ticket, the task and the person. */
  readonly asked: { ticket: string; task: unknown; user: unknown }[] = [];
  /** Who may read an exception's summary. */
  readonly readers = new Set<string>();

  async start(): Promise<void> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((ok) => this.server.close(ok));
  }

  /** Scripts the next answers of a route: order, intent, activity, shipments. */
  script(route: string, ...answers: Script[]): void {
    this.scripts.set(route, [...(this.scripts.get(route) ?? []), ...answers]);
  }

  reset(): void {
    this.scripts.clear();
  }

  addOrder(merchant: string, intent: string | null, id = uuidv7()): string {
    this.orders.set(id, {
      id,
      merchant_id: merchant,
      order_number: "A-1001",
      currency: "BDT",
      total_minor: "230000",
      shipping_minor: "6000",
      discount_minor: "0",
      tax_minor: "0",
      order_status: "processing",
      payment_status: "captured",
      fulfilment_status: "unfulfilled",
      placed_at: "2026-12-20T10:00:00.000Z",
      contact: { email: "alice@example.test", name: "Alice Example" },
      lines: [{ line_no: 1, sku: "TEE-S", title: "Tee", quantity: 2, unit_price_minor: "112000", total_minor: "224000", fulfilled_qty: 0, cancelled_qty: 0, returned_qty: 0 }],
      tenders: [{ tender_index: 0, kind: "provider", payment_intent_id: intent, amount_minor: "230000", authorised_minor: "230000", captured_minor: "230000", refunded_minor: "0", voided: false }],
      refunds: [
        {
          id: uuidv7(),
          source: "console",
          return_id: null,
          destination: "original",
          amount_minor: "50000",
          requires_approval: false,
          status: "processing",
          created_at: "2026-12-21T10:00:00.000Z",
          allocations: [{ id: uuidv7(), tender_index: 0, amount_minor: "50000", status: "failed", failure_code: "timeout", outcome_unknown_at: "2026-12-21T10:01:00.000Z" }],
        },
      ],
      returns: [],
      cancellation: null,
    });
    return id;
  }

  addException(merchant: string): string {
    const id = uuidv7();
    this.exceptions.set(id, { id, merchant_id: merchant, type: "missing_payout", severity: "high", status: "open", amount: { amount_minor: "230000", currency: "BDT" }, opened_at: "2026-12-22T10:00:00Z", closed_at: null });
    return id;
  }

  addIntent(merchant: string): string {
    const id = uuidv7();
    this.intents.set(id, {
      id,
      merchant_id: merchant,
      status: "captured",
      currency: "BDT",
      amount_minor: "230000",
      authorised_minor: "230000",
      captured_minor: "230000",
      refunded_minor: "0",
      failure_code: null,
      provider_reference: "not-for-support",
    });
    return id;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const summary = /^\/v1\/exceptions\/([0-9a-f-]{36})\/summary$/.exec(req.url ?? "");
    if (summary !== null) {
      // As the edge asks: with the person, and no word of the service.
      const seen = req.headers["x-gateway-token"] === DOWNSTREAM_TOKEN && req.headers["x-principal-type"] === "user" && this.readers.has(String(req.headers["x-principal-id"]));
      const x = this.exceptions.get(summary[1] as string);
      return seen && x !== undefined ? send(res, 200, x) : send(res, 404, { code: "not_found" });
    }
    const assist = /^\/internal\/v1\/tickets\/([0-9a-f-]{36})\/assist$/.exec(req.url ?? "");
    if (assist !== null && req.method === "POST") {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        if (req.headers.authorization !== `Bearer ${DOWNSTREAM_TOKEN}` || req.headers["x-caller-service"] !== "support" || req.headers["x-merchant-id"] === undefined) {
          return send(res, 401, { code: "unauthenticated" });
        }
        this.asked.push({ ticket: assist[1] as string, task: (JSON.parse(raw) as { task: unknown }).task, user: req.headers["x-on-behalf-of"] });
        const s = this.scripts.get("assist")?.shift();
        if (s !== undefined) {
          return "hang" in s ? undefined : "body" in s ? send(res, 200, s.body) : send(res, s.status, { code: s.code ?? "scripted" });
        }
        return send(res, 200, assistance(this.asked.at(-1)?.task));
      });
      return;
    }
    const merchant = req.headers["x-merchant-id"];
    if (req.method !== "GET" || req.headers.authorization !== `Bearer ${DOWNSTREAM_TOKEN}` || req.headers["x-caller-service"] !== "support" || req.headers["x-tenant-id"] === undefined || merchant === undefined) {
      return send(res, 401, { code: "unauthenticated" });
    }
    const m = /^\/internal\/v1\/(orders|payment-intents)\/([0-9a-f-]{36})(?:\/([a-z]+))?$/.exec(req.url ?? "");
    const id = m?.[2] ?? "";
    const route = m?.[3] ?? (m?.[1] === "orders" ? "order" : "intent");
    const s = this.scripts.get(route)?.shift();
    if (s !== undefined) {
      return "hang" in s ? undefined : "body" in s ? send(res, 200, s.body) : send(res, s.status, { code: "scripted" });
    }
    const owner = route === "order" || route === "shipments" ? this.orders.get(id) : this.intents.get(id);
    if (owner === undefined || owner.merchant_id !== merchant) {
      return send(res, 404, { code: "not_found" });
    }
    switch (route) {
      case "activity":
        return send(res, 200, {
          captures: [{ id: uuidv7(), payment_intent_id: id, requester: "orders", source_id: uuidv7(), attempt: 1, amount_minor: "230000", currency: "BDT", status: "succeeded", failure_code: null }],
          refunds: [],
        });
      case "shipments":
        return send(res, 200, { fulfilment_orders: this.fulfilments.get(id) ?? [] });
      default:
        return send(res, 200, owner);
    }
  }
}

/** Remembers every send by its key; a test scripts what the next ones answer. */
export class Mailer implements MessageProvider {
  readonly name = "recorder";
  readonly simulated = true;
  readonly sent: { key: string; mail: OutgoingMail }[] = [];
  next: (SendResult | "hang" | "throw")[] = [];

  async send(mail: OutgoingMail, key: string): Promise<SendResult> {
    this.sent.push({ key, mail });
    const s = this.next.shift();
    if (s === "hang") {
      return new Promise(() => undefined);
    }
    if (s === "throw") {
      throw new TypeError("connection reset");
    }
    return s ?? { kind: "accepted", id: `r-${key}` };
  }

  to = (messageID: string) => this.sent.filter((s) => s.key === messageID);
}

/** What ai answers, as services/ai builds it (service.py assist, answers.py render). */
export function assistance(task: unknown): Record<string, unknown> {
  const id = uuidv7();
  const text = (shown: string, template = shown) => ({ text: shown, template });
  const citations = [{ claim_id: "c1", tool_call: 1, kind: "order", record_id: uuidv7(), field: "total", shown: "BDT 1,250.50" }];
  const results: Record<string, unknown> = {
    classify: { category: "delivery", priority: "normal", reason: text("The customer asks where the parcel is."), citations: [] },
    summarise: { summary: text("An order of BDT 1,250.50 is late.", "An order of {{c1}} is late."), open_questions: [text("Which address?")], citations },
    draft: { body: text("Your order of BDT 1,250.50 is on its way.", "Your order of {{c1}} is on its way."), check_before_sending: [text("The address.")], citations },
  };
  return {
    id,
    task,
    drafted_by: `ai:${id}`,
    status: "completed",
    missing_evidence: [{ tool_call: 2, tool: "get_payment", error: "forbidden", meaning: "not read" }],
    older_messages_left_out: false,
    result: results[String(task)],
  };
}
