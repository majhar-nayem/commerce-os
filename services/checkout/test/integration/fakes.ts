// In-process fakes of pricing, inventory, payments and orders, on one HTTP server, speaking the wire
// contract src/clients/services.ts expects. Each keeps the idempotency its real counterpart promises
// (a retried key returns what the first call made), so the saga's retries are tested against callees
// that behave like the real ones. A test can script the next answers of any route: a status and body,
// a hang past checkout's call timeout, or "do it, then lose the reply" (the unknown outcome).
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { v7 as uuidv7 } from "uuid";

export const DOWNSTREAM_TOKEN = "fake-downstream-token-for-integration-0001";

/** What a scripted answer does instead of the fake's own behaviour. */
export type Script =
  | { status: number; body?: unknown }
  /** Never answer: checkout's call times out. */
  | { hang: true }
  /** Do the work, then answer 502: the effect happened, the caller cannot know. */
  | { lose: true };

export interface Seen {
  method: string;
  path: string;
  key: string | undefined;
  body: unknown;
}

interface Quote {
  id: string;
  checkout_id: string;
  currency: string;
  total_minor: bigint;
  expires_at: Date;
}

interface GiftHold {
  account_id: string;
  quote_id: string;
  amount_minor: bigint;
  status: "reserved" | "redeemed" | "released";
}

interface Reservation {
  id: string;
  owner: string;
  status: "held" | "confirmed" | "released" | "expired" | "fulfilled";
  order_id: string | null;
  lines: { variant_id: string; quantity: number }[];
}

interface Intent {
  id: string;
  key: string;
  status: string;
  currency: string;
  amount_minor: bigint;
}

const send = (res: ServerResponse, status: number, body?: unknown) => {
  res.statusCode = status;
  if (body === undefined) {
    res.end();
    return;
  }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
};
const problem = (res: ServerResponse, status: number, code: string) => send(res, status, { type: "about:blank", title: code, status, code });

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString("utf8");
  return s === "" ? undefined : JSON.parse(s);
}

const routeRe = (pattern: string) => new RegExp(`^${pattern.replace(/:id/g, "[^/?]+")}(\\?.*)?$`);

export class Fakes {
  private server!: Server;
  url = "";
  readonly seen: Seen[] = [];
  private readonly scripts = new Map<string, Script[]>();

  // pricing
  totals = new Map<string, bigint>();
  defaultTotal = 10_000n;
  quoteTtlMs = 10 * 60_000;
  readonly quotes = new Map<string, Quote>();
  /** Gift-card codes pricing knows: code → account id and balance. */
  readonly giftCards = new Map<string, { account: string; balance: bigint }>();
  readonly holds = new Map<string, { quote_id: string; state: "reserved" | "redeemed" | "released"; gifts: GiftHold[] }>();

  // inventory: available stock per variant; a variant not listed has plenty
  readonly stock = new Map<string, number>();
  readonly reservations = new Map<string, Reservation>();

  // payments
  readonly intents = new Map<string, Intent>();
  newIntentStatus = "requires_payment_method";

  // orders
  readonly orders = new Map<string, { id: string; checkout_id: string; order_number: string; key: string; body: unknown }>();
  readonly closedCheckouts = new Set<string>();

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => problem(res, 500, String(err)));
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** The next answers of `METHOD /path-pattern` (":id" matches one segment), in order. */
  script(route: string, ...answers: Script[]): void {
    this.scripts.set(route, [...(this.scripts.get(route) ?? []), ...answers]);
  }

  clearScripts(): void {
    this.scripts.clear();
  }

  calls(route: string): Seen[] {
    const [m, p] = route.split(" ") as [string, string];
    const re = routeRe(p);
    return this.seen.filter((s) => s.method === m && re.test(s.path));
  }

  /** Sets the intent's status as the provider would after the shopper paid (or failed to). */
  setIntent(id: string, status: string, amount?: bigint): void {
    const i = this.intents.get(id);
    if (i === undefined) {
      throw new Error(`no intent ${id}`);
    }
    i.status = status;
    if (amount !== undefined) {
      i.amount_minor = amount;
    }
  }

  intentFor(checkoutID: string): Intent | undefined {
    return [...this.intents.values()].find((i) => i.key === `checkout:${checkoutID}:create_payment_intent`);
  }

  reservationOf(checkoutID: string): Reservation | undefined {
    return [...this.reservations.values()].find((r) => r.owner === `checkout:${checkoutID}`);
  }

  private take(method: string, path: string): Script | undefined {
    for (const [route, answers] of this.scripts) {
      const [m, p] = route.split(" ") as [string, string];
      if (m === method && routeRe(p).test(path) && answers.length > 0) {
        return answers.shift();
      }
    }
    return undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const b = await readBody(req);
    const key = req.headers["idempotency-key"] as string | undefined;
    this.seen.push({ method, path, key, body: b });
    if (req.headers.authorization !== `Bearer ${DOWNSTREAM_TOKEN}` || req.headers["x-caller-service"] !== "checkout" || req.headers["x-tenant-id"] === undefined) {
      return problem(res, 401, "unauthenticated");
    }
    const s = this.take(method, path);
    if (s !== undefined && "hang" in s) {
      return; // the client's timeout ends it
    }
    if (s !== undefined && "status" in s) {
      return send(res, s.status, s.body ?? { type: "about:blank", title: "scripted", status: s.status, code: `scripted_${s.status}` });
    }
    const [status, out] = this.route(method, path, key, b);
    if (s !== undefined && "lose" in s) {
      return problem(res, 502, "bad_gateway");
    }
    if (typeof out === "string") {
      return problem(res, status, out);
    }
    return send(res, status, out);
  }

  /** The fakes' own behaviour: [status, body] or [status, error code]. */
  private route(method: string, path: string, key: string | undefined, b: unknown): [number, unknown] {
    const u = new URL(path, "http://fake");
    const rest = u.pathname.split("/").slice(3); // after /internal/v1
    const body = (b ?? {}) as Record<string, unknown>;

    // ------------------------------------------------------------ pricing
    if (method === "POST" && rest[0] === "quotes") {
      const checkoutID = body.checkout_id as string;
      const prior = [...this.quotes.values()].find((q) => q.checkout_id === checkoutID);
      const q: Quote = prior ?? {
        id: uuidv7(),
        checkout_id: checkoutID,
        currency: body.currency as string,
        total_minor: this.totals.get(checkoutID) ?? this.defaultTotal,
        expires_at: new Date(Date.now() + this.quoteTtlMs),
      };
      this.quotes.set(q.id, q);
      return [201, this.quoteWire(q)];
    }
    if (method === "POST" && rest[0] === "checkouts" && rest.length === 3) {
      const checkoutID = rest[1] as string;
      const h = this.holds.get(checkoutID);
      switch (rest[2]) {
        case "reserve": {
          if (h !== undefined && h.state === "reserved") {
            return [200, this.holdsWire(checkoutID)];
          }
          const quote = this.quotes.get(body.quote_id as string);
          if (quote === undefined) {
            return [404, "not_found"];
          }
          if (quote.expires_at.getTime() <= Date.now()) {
            return [409, "quote_expired"];
          }
          const gifts: GiftHold[] = [];
          let total = 0n;
          for (const g of (body.gift_cards ?? []) as { code: string; amount_minor: string }[]) {
            const card = this.giftCards.get(g.code);
            const amount = BigInt(g.amount_minor);
            if (card === undefined || card.balance < amount) {
              return [422, "gift_card_unavailable"];
            }
            gifts.push({ account_id: card.account, quote_id: quote.id, amount_minor: amount, status: "reserved" });
            total += amount;
          }
          if (total > quote.total_minor) {
            return [422, "gift_cards_exceed_total"];
          }
          this.holds.set(checkoutID, { quote_id: quote.id, state: "reserved", gifts });
          return [200, this.holdsWire(checkoutID)];
        }
        case "redeem":
          if (h === undefined || h.state === "released") {
            return [409, "nothing_held"];
          }
          h.state = "redeemed";
          h.gifts.forEach((g) => (g.status = "redeemed"));
          return [200, this.holdsWire(checkoutID)];
        case "release":
          if (h === undefined) {
            return [200, { checkout_id: checkoutID, redemptions: [], gift_cards: [] }];
          }
          if (h.state === "redeemed") {
            return [409, "checkout_redeemed"];
          }
          h.state = "released";
          h.gifts.forEach((g) => (g.status = "released"));
          return [200, this.holdsWire(checkoutID)];
      }
    }

    // ------------------------------------------------------------ inventory
    if (rest[0] === "reservations") {
      if (method === "POST" && rest.length === 1) {
        const owner = body.owner as string;
        const prior = [...this.reservations.values()].find((r) => r.owner === owner);
        if (prior !== undefined) {
          return [200, this.resWire(prior)];
        }
        const ls = body.lines as { variant_id: string; quantity: number }[];
        const hold = body.hold_seconds as number;
        if (hold < 60 || hold > 3600) {
          return [400, "invalid_hold_seconds"];
        }
        if (ls.some((l) => (this.stock.get(l.variant_id) ?? 1_000_000) < l.quantity)) {
          return [409, "out_of_stock"];
        }
        for (const l of ls) {
          const have = this.stock.get(l.variant_id);
          if (have !== undefined) {
            this.stock.set(l.variant_id, have - l.quantity);
          }
        }
        const r: Reservation = { id: uuidv7(), owner, status: "held", order_id: null, lines: ls };
        this.reservations.set(r.id, r);
        return [201, this.resWire(r)];
      }
      if (method === "GET" && rest.length === 1) {
        const owner = u.searchParams.get("owner");
        const r = [...this.reservations.values()].find((x) => x.owner === owner);
        return r === undefined ? [404, "not_found"] : [200, this.resWire(r)];
      }
      const r = this.reservations.get(rest[1] as string);
      if (r === undefined) {
        return [404, "not_found"];
      }
      if (rest[2] === "release") {
        if (r.status === "confirmed" || r.status === "fulfilled") {
          return [409, "reservation_confirmed"];
        }
        if (r.status === "held") {
          r.status = "released";
          for (const l of r.lines) {
            const have = this.stock.get(l.variant_id);
            if (have !== undefined) {
              this.stock.set(l.variant_id, have + l.quantity);
            }
          }
        }
        return [200, this.resWire(r)];
      }
      if (rest[2] === "confirm") {
        if (r.status === "confirmed" && r.order_id === body.order_id) {
          return [200, this.resWire(r)];
        }
        if (r.status !== "held") {
          return [409, "reservation_not_held"];
        }
        r.status = "confirmed";
        r.order_id = body.order_id as string;
        return [200, this.resWire(r)];
      }
    }

    // ------------------------------------------------------------ payments
    if (rest[0] === "payment-intents") {
      if (method === "POST" && rest.length === 1) {
        if (key === undefined) {
          return [400, "idempotency_key_required"];
        }
        const prior = [...this.intents.values()].find((i) => i.key === key);
        const i = prior ?? { id: uuidv7(), key, status: this.newIntentStatus, currency: body.currency as string, amount_minor: BigInt(body.amount_minor as string) };
        this.intents.set(i.id, i);
        return [prior === undefined ? 201 : 200, { ...this.intentWire(i), client_secret_ref: `pi_secret_${createHash("sha256").update(i.id).digest("hex").slice(0, 16)}` }];
      }
      const i = this.intents.get(rest[1] as string);
      if (i === undefined) {
        return [404, "not_found"];
      }
      if (method === "GET") {
        return [200, this.intentWire(i)];
      }
      if (rest[2] === "cancel") {
        i.status = "canceled";
        return [200, this.intentWire(i)];
      }
    }

    // ------------------------------------------------------------ orders
    if (rest[0] === "orders") {
      if (method === "POST" && rest.length === 1) {
        if (key === undefined) {
          return [400, "idempotency_key_required"];
        }
        const prior = [...this.orders.values()].find((o) => o.checkout_id === body.checkout_id);
        if (prior !== undefined) {
          return [200, { id: prior.id, checkout_id: prior.checkout_id, order_number: prior.order_number }];
        }
        if (this.closedCheckouts.has(body.checkout_id as string)) {
          return [409, "checkout_closed"];
        }
        const o = { id: uuidv7(), checkout_id: body.checkout_id as string, order_number: `N${this.orders.size + 1}`, key, body: b };
        this.orders.set(o.id, o);
        return [201, { id: o.id, checkout_id: o.checkout_id, order_number: o.order_number }];
      }
      if (method === "GET" && rest[1] === "by-checkout") {
        const o = [...this.orders.values()].find((x) => x.checkout_id === rest[2]);
        if (o === undefined) {
          this.closedCheckouts.add(rest[2] ?? ""); // a no is final, as in the real service
          return [404, "not_found"];
        }
        return [200, { id: o.id, checkout_id: o.checkout_id, order_number: o.order_number }];
      }
    }
    return [404, "no_such_route"];
  }

  private quoteWire(q: Quote) {
    return {
      id: q.id,
      checkout_id: q.checkout_id,
      binding: true,
      currency: q.currency,
      total_minor: q.total_minor.toString(),
      quote_hash: createHash("sha256").update(q.id).digest("hex"),
      expires_at: q.expires_at.toISOString(),
    };
  }

  private holdsWire(checkoutID: string) {
    const h = this.holds.get(checkoutID);
    return {
      checkout_id: checkoutID,
      redemptions: [],
      gift_cards: (h?.gifts ?? []).map((g) => ({ ...g, code_last4: "0000", amount_minor: g.amount_minor.toString() })),
    };
  }

  private resWire(r: Reservation) {
    return { id: r.id, owner: r.owner, status: r.status, order_id: r.order_id };
  }

  private intentWire(i: Intent) {
    return { id: i.id, status: i.status, currency: i.currency, amount_minor: i.amount_minor.toString() };
  }
}
