// Forwarding: platform says who the caller is, and the request goes on with that identity and the
// service's gateway token. Headers are copied by name in both directions, so nothing a client invents
// (X-Tenant-Id above all) reaches a service, and nothing internal comes back.
import { Transform, type Readable } from "node:stream";
import { Agent, errors, request, type Dispatcher } from "undici";
import type { Upstream } from "./config.js";
import { Problem } from "./problem.js";
import type { Shop } from "./shops.js";

const REQUEST_HEADERS = ["accept", "content-type", "content-length", "idempotency-key"];
/** What a shopper shows for the cart or checkout they were given. */
const SHOPPER_HEADERS = ["x-cart-token", "x-checkout-token"];
const RESPONSE_HEADERS = ["content-type", "content-length", "location", "retry-after", "content-disposition", "x-as-of", "x-lagging"]; // the last two: how fresh a report is

export interface Identity {
  tenantID: string;
  type: string;
  id: string;
}

/** Somebody in a shop: whose shop it is, and which customer they are when they signed in there. */
export interface Visitor {
  shopOf: string;
  customerID?: string | undefined;
}

/** An answer from platform that says no: passed on as it is. */
export interface Refusal {
  status: number;
  body: string;
}

export interface Outgoing {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  /** A string is a body the edge has read and rewritten. */
  body: Readable | string | undefined;
  correlationID: string;
  clientIP: string;
  /** Who is calling, or their access token for a route that comes before having an identity. */
  caller: Identity | Visitor | { token: string };
  signal: AbortSignal;
  maxBody: number;
  /** For the whole body to arrive, and then for the answer to begin. */
  bodyMs: number;
  timeoutMs: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class Forwarder {
  private readonly agent = new Agent({ connect: { timeout: 3_000 }, bodyTimeout: 30_000, keepAliveTimeout: 30_000 });

  /** Asks platform on every request, so that a revoked role or a disabled user is refused at the next one. */
  async identify(platform: Upstream, token: string, tenantSlug: string | undefined, correlationID: string): Promise<Identity | Refusal> {
    let res: Dispatcher.ResponseData;
    let body: string;
    try {
      res = await request(`${platform.url}/v1/authn`, {
        dispatcher: this.agent,
        headersTimeout: 10_000,
        headers: {
          authorization: `Bearer ${token}`,
          "x-gateway-token": platform.gatewayToken,
          "x-correlation-id": correlationID,
          ...(tenantSlug === undefined ? {} : { "x-tenant-slug": tenantSlug }),
        },
      });
      body = await res.body.text();
    } catch (err) {
      throw new Problem(503, "platform_unavailable", "the service that says who you are did not answer", { cause: err });
    }
    if (res.statusCode === 401) {
      return { status: 401, body };
    }
    const id = { tenantID: String(res.headers["x-tenant-id"]), type: String(res.headers["x-principal-type"]), id: String(res.headers["x-principal-id"]) };
    if (res.statusCode !== 204 || !UUID.test(id.tenantID) || !UUID.test(id.id) || (id.type !== "user" && id.type !== "api_key")) {
      throw new Problem(503, "platform_unavailable", "the service that says who you are could not", { cause: new Error(`authn answered ${res.statusCode}`) });
    }
    return id;
  }

  /** Whose shop a handle names; null when there is no such shop. */
  async shop(platform: Upstream, handle: string, correlationID: string): Promise<Shop | null> {
    let status: number;
    let s: Record<string, unknown> = {};
    try {
      const res = await request(`${platform.url}/v1/shops/${handle}`, {
        dispatcher: this.agent,
        headersTimeout: 10_000,
        headers: { "x-gateway-token": platform.gatewayToken, "x-correlation-id": correlationID },
      });
      status = res.statusCode;
      if (status === 200) {
        s = (await res.body.json()) as Record<string, unknown>;
      } else {
        await res.body.dump();
      }
    } catch (err) {
      throw new Problem(503, "platform_unavailable", "the service that knows the shops did not answer", { cause: err });
    }
    if (status === 404) {
      return null;
    }
    const shop = { tenantID: String(s.tenant_id), merchantID: String(s.merchant_id), handle, name: String(s.name), currency: String(s.currency) };
    if (status !== 200 || !UUID.test(shop.tenantID) || !UUID.test(shop.merchantID)) {
      throw new Problem(503, "platform_unavailable", "the service that knows the shops could not say", { cause: new Error(`shops answered ${status}`) });
    }
    return shop;
  }

  /** Whose session a shopper shows. Asked on every request, so that one that was ended is over at once. */
  async customer(platform: Upstream, shop: Shop, token: string, correlationID: string): Promise<string> {
    if (!/^[\x21-\x7e]{1,100}$/.test(token)) {
      throw sessionOver();
    }
    let res: Dispatcher.ResponseData;
    try {
      res = await request(`${platform.url}/v1/storefront/authn?merchant_id=${shop.merchantID}`, {
        dispatcher: this.agent,
        headersTimeout: 10_000,
        headers: { "x-gateway-token": platform.gatewayToken, "x-tenant-id": shop.tenantID, "x-customer-token": token, "x-correlation-id": correlationID },
      });
      await res.body.dump();
    } catch (err) {
      throw new Problem(503, "platform_unavailable", "the service that knows the customers did not answer", { cause: err });
    }
    if (res.statusCode === 401) {
      throw sessionOver();
    }
    const id = String(res.headers["x-customer-id"]);
    if (res.statusCode !== 204 || !UUID.test(id)) {
      throw new Problem(503, "platform_unavailable", "the service that knows the customers could not say", { cause: new Error(`authn answered ${res.statusCode}`) });
    }
    return id;
  }

  async forward(up: Upstream, o: Outgoing): Promise<{ status: number; headers: Record<string, string>; body: Readable }> {
    const headers: Record<string, string> = {
      "x-gateway-token": up.gatewayToken,
      "x-correlation-id": o.correlationID,
      "x-client-ip": o.clientIP,
    };
    const visitor = "shopOf" in o.caller;
    for (const name of visitor ? [...REQUEST_HEADERS, ...SHOPPER_HEADERS] : REQUEST_HEADERS) {
      const v = o.headers[name];
      if (typeof v === "string") {
        headers[name] = v;
      }
    }
    if ("token" in o.caller) {
      headers.authorization = `Bearer ${o.caller.token}`;
    } else if ("shopOf" in o.caller) {
      headers["x-tenant-id"] = o.caller.shopOf;
      if (o.caller.customerID !== undefined) {
        headers["x-customer-id"] = o.caller.customerID;
      }
    } else {
      headers["x-tenant-id"] = o.caller.tenantID;
      headers["x-principal-type"] = o.caller.type;
      headers["x-principal-id"] = o.caller.id;
    }
    if (typeof o.body === "string") {
      headers["content-length"] = String(Buffer.byteLength(o.body));
    }
    if (Number(headers["content-length"] ?? 0) > o.maxBody) {
      throw tooLarge();
    }
    let res: Dispatcher.ResponseData;
    try {
      res = await request(up.url + o.path, {
        dispatcher: this.agent,
        method: o.method as Dispatcher.HttpMethod,
        headers,
        body: o.body === undefined ? null : typeof o.body === "string" ? o.body : o.body.pipe(limited(o.body, o.maxBody, o.bodyMs)),
        headersTimeout: o.timeoutMs,
        signal: o.signal,
      });
    } catch (err) {
      throw failure(err, o.method);
    }
    const out: Record<string, string> = {};
    for (const name of RESPONSE_HEADERS) {
      const v = res.headers[name];
      if (typeof v === "string") {
        out[name] = v;
      }
    }
    return { status: res.statusCode, headers: out, body: res.body };
  }

  async close(): Promise<void> {
    await this.agent.close();
  }
}

/** Reads a small body whole, for a route whose body the edge completes. */
export async function readBody(body: Readable, max: number, ms: number): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of body.pipe(limited(body, max, ms))) {
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const sessionOver = (): Problem => new Problem(401, "session_over", "sign in again");
const tooLarge = (): Problem => new Problem(413, "body_too_large", "the request body is too large");

/** Counts what passes, as a chunked body does not say its length, and gives it so long to arrive. */
function limited(from: Readable, max: number, ms: number): Transform {
  let seen = 0;
  const t = new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      done(seen > max ? tooLarge() : null, chunk);
    },
  });
  const late = setTimeout(() => t.destroy(new Problem(408, "body_timeout", "the request body did not arrive in time")), ms);
  t.once("close", () => clearTimeout(late));
  from.once("error", (err) => t.destroy(err));
  return t;
}

const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

/**
 * A service that was not reached did nothing. One that was reached and did not answer may have: a
 * write that ends like that is not reported as failed, or somebody would do it twice.
 */
function failure(err: unknown, method: string): Problem {
  if (err instanceof Problem) {
    return err;
  }
  const code = (err as { code?: string }).code ?? "";
  if (method === "GET" || err instanceof errors.ConnectTimeoutError || NEVER_SENT.has(code)) {
    return new Problem(503, "service_unavailable", "the service did not answer: try again", { cause: err });
  }
  return new Problem(504, "outcome_unknown", "the service did not answer in time, and may have done it: reload before trying again", { cause: err });
}
