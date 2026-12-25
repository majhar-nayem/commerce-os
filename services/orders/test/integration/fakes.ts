// In-process fakes of pricing, inventory and payments on one HTTP server, speaking the contracts
// src/clients/services.ts expects and keeping the idempotency their real counterparts promise. A test can
// script the next answers of a route: a status and code, no answer, or "do it, then lose the reply".
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { v7 as uuidv7 } from "uuid";

export const DOWNSTREAM_TOKEN = "fake-downstream-token-for-integration-0001";

export type Script = { status: number; code?: string } | { hang: true } | { lose: true };

export interface QuoteLine {
  variant_id: string;
  quantity: number;
  unit: bigint;
  discount?: bigint;
}

interface Reservation {
  id: string;
  status: "held" | "confirmed" | "released" | "expired" | "fulfilled";
  order_id: string | null;
  shipped: boolean;
  lines: { stock_item_id: string; variant_id: string; quantity: number }[];
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
};

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString("utf8");
  return s === "" ? {} : (JSON.parse(s) as Record<string, unknown>);
}

export class Fakes {
  private server!: Server;
  url = "";
  private readonly scripts = new Map<string, Script[]>();
  readonly quotes = new Map<string, Record<string, unknown>>();
  readonly intents = new Map<string, Record<string, unknown>>();
  readonly reservations = new Map<string, Reservation>();
  /** Gift card account → what checkout redeemed on it and can still come back. */
  readonly redeemed = new Map<string, bigint>();
  /** Credits by the key that makes them happen once. */
  readonly refundCredits = new Map<string, { account: string; amount: bigint }>();
  readonly storeCredits = new Map<string, { customer: string; amount: bigint }>();
  readonly restocks = new Map<string, { item: string; quantity: number }>();

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => send(res, 500, { code: "fake_failed", detail: String(err) }));
    });
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((ok) => this.server.close(ok));
  }

  /** Scripts the next answers of a route: quote, intent, reservation, cancel, release, refund-credit, store-credit, restock. */
  script(route: string, ...answers: Script[]): void {
    this.scripts.set(route, [...(this.scripts.get(route) ?? []), ...answers]);
  }

  reset(): void {
    this.scripts.clear();
  }

  addQuote(q: { checkout: string; merchant: string; lines: QuoteLine[]; shipping?: bigint; hash: string }): { id: string; total: bigint } {
    const id = uuidv7();
    const lines = q.lines.map((l, n) => {
      const subtotal = l.unit * BigInt(l.quantity);
      const discount = l.discount ?? 0n;
      return {
        line_id: `l${n}`,
        variant_id: l.variant_id,
        quantity: l.quantity,
        unit_price_minor: l.unit,
        subtotal_minor: subtotal,
        line_discount_minor: discount,
        allocated_discount_minor: 0n,
        tax_minor: 0n,
        total_minor: subtotal + discount,
      };
    });
    const add = (f: "subtotal_minor" | "line_discount_minor" | "total_minor") => lines.reduce((a, l) => a + l[f], 0n);
    const shipping = q.shipping ?? 0n;
    const total = add("total_minor") + shipping;
    this.quotes.set(id, {
      id,
      checkout_id: q.checkout,
      merchant_id: q.merchant,
      currency: "BDT",
      tax_inclusive: true,
      lines,
      subtotal_minor: add("subtotal_minor"),
      discount_minor: add("line_discount_minor"),
      shipping_minor: shipping,
      shipping_tax_minor: 0n,
      tax_minor: 0n,
      total_minor: total,
      quote_hash: q.hash,
    });
    return { id, total };
  }

  addIntent(i: { checkout: string; amount: bigint; captured?: boolean }): string {
    const id = uuidv7();
    this.intents.set(id, {
      id,
      status: i.captured === true ? "captured" : "authorised",
      currency: "BDT",
      amount_minor: i.amount,
      authorised_minor: i.amount,
      captured_minor: i.captured === true ? i.amount : 0n,
      refunded_minor: 0n,
      checkout_id: i.checkout,
      order_id: null,
    });
    return id;
  }

  addReservation(lines: { variant_id: string; quantity: number }[]): string {
    const id = uuidv7();
    this.reservations.set(id, { id, status: "held", order_id: null, shipped: false, lines: lines.map((l) => ({ stock_item_id: uuidv7(), ...l })) });
    return id;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const refuse = (status: number, code: string) => send(res, status, { status, code });
    if (req.headers.authorization !== `Bearer ${DOWNSTREAM_TOKEN}` || req.headers["x-caller-service"] !== "orders" || req.headers["x-tenant-id"] === undefined) {
      return refuse(401, "unauthenticated");
    }
    const path = (req.url ?? "").replace("/internal/v1/", "");
    const [, id = "", action] = /^[a-z-]+\/([0-9a-f-]{36})(?:\/([a-z-]+))?$/.exec(path) ?? [];
    const route = path.startsWith("quotes/") ? "quote" : path.startsWith("payment-intents/") ? "intent" : (action ?? "reservation");
    const s = this.scripts.get(route)?.shift();
    if (s !== undefined && "hang" in s) {
      return;
    }
    if (s !== undefined && "status" in s) {
      return refuse(s.status, s.code ?? "scripted");
    }
    const answer = (status: number, b: unknown) => (s !== undefined ? refuse(502, "lost") : send(res, status, b));
    switch (route) {
      case "quote": {
        const q = this.quotes.get(id);
        return q === undefined ? refuse(404, "not_found") : answer(200, q);
      }
      case "intent": {
        const i = this.intents.get(id);
        return i === undefined || req.headers["x-merchant-id"] === undefined ? refuse(404, "not_found") : answer(200, i);
      }
      case "refund-credit": {
        const key = String(body.refund_id);
        if (!this.refundCredits.has(key)) {
          const left = this.redeemed.get(id) ?? 0n;
          const amount = BigInt(String(body.amount_minor));
          if (amount > left) {
            return refuse(409, "refund_exceeds_redeemed");
          }
          this.redeemed.set(id, left - amount);
          this.refundCredits.set(key, { account: id, amount });
        }
        return answer(200, { id });
      }
      case "store-credit": {
        const key = String(body.source_id);
        if (!this.storeCredits.has(key)) {
          this.storeCredits.set(key, { customer: String(body.customer_id), amount: BigInt(String(body.amount_minor)) });
        }
        return answer(200, { id: uuidv7() });
      }
      case "restock": {
        const key = String(body.reference);
        if (!this.restocks.has(key)) {
          this.restocks.set(key, { item: id, quantity: Number(body.quantity) });
        }
        return answer(200, { id });
      }
    }
    const r = this.reservations.get(id);
    if (r === undefined) {
      return refuse(404, "not_found");
    }
    if (route === "cancel" && r.status !== "released") {
      if (r.status === "held") {
        return refuse(409, "not_confirmed");
      }
      if (r.status === "expired" || r.order_id !== body.order_id) {
        return refuse(409, "order_mismatch");
      }
      if (r.shipped) {
        return refuse(409, "already_shipped");
      }
      r.status = "released";
    }
    if (route === "release") {
      if (r.status !== "held" && r.status !== "released") {
        return refuse(409, "not_held");
      }
      r.status = "released";
    }
    return answer(200, r);
  }
}
