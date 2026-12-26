// The door for shoppers. A storefront names its shop (X-Shop), platform says whose shop that is, and
// the request goes on with that tenant and no principal: nobody of the staff is ever signed in here. A
// shopper who signed in shows their session (X-Customer-Token), and platform says which customer that is.
// What everybody else may see of a cart or a checkout is decided by the token they were given with it.
import type { Forwarder } from "./forward.js";
import type { Upstream } from "./config.js";
import { Problem } from "./problem.js";
import type { Kind } from "./limits.js";
import type { ServiceName } from "./routes.js";

export interface Shop {
  tenantID: string;
  merchantID: string;
  handle: string;
  name: string;
  currency: string;
}

export interface ShopRoute {
  service: ServiceName;
  method: "GET" | "POST";
  /** Served under /api. */
  path: string;
  /** The service's own path when it names the merchant there; :merchant is the shop's. */
  to?: string;
  /** Where the service expects the merchant. A shopper never chooses it: the shop's is put there. */
  merchant?: "query" | "body";
  /** What one address may do only so often. */
  limit?: Kind;
  /** It matters who is asking: a session that is shown is looked up, and one that is over is refused. */
  customer?: true;
}

export const SHOP_ROUTES: readonly ShopRoute[] = [
  { service: "catalog", method: "GET", path: "/v1/storefront/search", merchant: "query" },
  { service: "catalog", method: "GET", path: "/v1/storefront/products/:handle", merchant: "query" },
  { service: "catalog", method: "GET", path: "/v1/storefront/variants", merchant: "query" },
  { service: "inventory", method: "GET", path: "/v1/storefront/availability", merchant: "query" },
  { service: "pricing", method: "GET", path: "/v1/storefront/shipping-options", to: "/v1/storefront/merchants/:merchant/shipping-options" },
  { service: "pricing", method: "POST", path: "/v1/storefront/quotes", merchant: "body", limit: "asks", customer: true },
  { service: "checkout", method: "POST", path: "/v1/storefront/carts", merchant: "body", limit: "starts", customer: true },
  { service: "checkout", method: "GET", path: "/v1/storefront/carts/current", customer: true },
  { service: "checkout", method: "GET", path: "/v1/storefront/carts/:id", customer: true },
  { service: "checkout", method: "POST", path: "/v1/storefront/carts/:id/lines", limit: "asks", customer: true },
  { service: "checkout", method: "POST", path: "/v1/storefront/carts/:id/merge", limit: "starts", customer: true },
  { service: "checkout", method: "POST", path: "/v1/storefront/checkouts", limit: "starts", customer: true },
  { service: "checkout", method: "GET", path: "/v1/storefront/checkouts/:id", customer: true },
  { service: "checkout", method: "POST", path: "/v1/storefront/checkouts/:id/pay", limit: "asks", customer: true },
  { service: "checkout", method: "POST", path: "/v1/storefront/checkouts/:id/payment-return", customer: true },
  { service: "checkout", method: "POST", path: "/v1/storefront/checkouts/:id/abandon", customer: true },
  { service: "orders", method: "GET", path: "/v1/storefront/orders", customer: true },
  { service: "orders", method: "GET", path: "/v1/storefront/orders/:id", customer: true },
  { service: "orders", method: "POST", path: "/v1/storefront/orders/:id/cancel", limit: "asks", customer: true },
  { service: "platform", method: "POST", path: "/v1/storefront/account/links", merchant: "body", limit: "signs" },
  { service: "platform", method: "POST", path: "/v1/storefront/account/links/look", merchant: "body", limit: "asks" },
  { service: "platform", method: "POST", path: "/v1/storefront/account/links/use", merchant: "body", limit: "signs" },
  { service: "platform", method: "POST", path: "/v1/storefront/account/sessions", merchant: "body", limit: "signs" },
  { service: "platform", method: "POST", path: "/v1/storefront/account/sign-out", merchant: "body" },
  { service: "platform", method: "GET", path: "/v1/storefront/account", customer: true },
  { service: "platform", method: "POST", path: "/v1/storefront/account/profile", limit: "asks", customer: true },
  { service: "platform", method: "POST", path: "/v1/storefront/account/password", limit: "signs", customer: true },
  { service: "platform", method: "POST", path: "/v1/storefront/account/addresses", limit: "asks", customer: true },
  { service: "platform", method: "POST", path: "/v1/storefront/account/addresses/:id", limit: "asks", customer: true },
  { service: "platform", method: "POST", path: "/v1/storefront/account/addresses/:id/remove", limit: "asks", customer: true },
];

const HANDLE = /^[a-z0-9][a-z0-9-]{1,62}$/;
/** A shop that was closed stays open this long at most; one just opened may stay unknown for less. */
const KNOWN_MS = 30_000;
const UNKNOWN_MS = 5_000;
/** Names are the visitor's to choose, so what is remembered about them is bounded. */
const REMEMBERED = 1_000;

const noShop = (): Problem => new Problem(404, "shop_not_found", "no shop has this name");

export class Shops {
  private readonly known = new Map<string, { shop: Shop; until: number }>();
  /** Apart from the shops, so that made-up names do not push those out. */
  private readonly unknown = new Map<string, number>();
  private readonly asking = new Map<string, Promise<Shop | null>>();

  constructor(
    private readonly forwarder: Pick<Forwarder, "shop">,
    private readonly platform: Upstream,
    private readonly now: () => number = Date.now,
  ) {}

  /** The shop a request names, or 404: without one there is nothing to show. */
  async of(header: string | string[] | undefined, correlationID: string): Promise<Shop> {
    if (typeof header !== "string" || !HANDLE.test(header)) {
      throw noShop();
    }
    const had = this.known.get(header);
    if (had !== undefined && had.until > this.now()) {
      return had.shop;
    }
    if ((this.unknown.get(header) ?? 0) > this.now()) {
      throw noShop();
    }
    // Asked once, however many wait for it.
    let ask = this.asking.get(header);
    if (ask === undefined) {
      ask = this.forwarder.shop(this.platform, header, correlationID).finally(() => this.asking.delete(header));
      this.asking.set(header, ask);
    }
    const shop = await ask;
    if (shop === null) {
      this.known.delete(header);
      remember(this.unknown, header, this.now() + UNKNOWN_MS);
      throw noShop();
    }
    this.unknown.delete(header);
    remember(this.known, header, { shop, until: this.now() + KNOWN_MS });
    return shop;
  }
}

function remember<T>(seen: Map<string, T>, name: string, v: T): void {
  seen.delete(name);
  if (seen.size >= REMEMBERED) {
    seen.delete(seen.keys().next().value as string); // the oldest answer
  }
  seen.set(name, v);
}

/** The query with the shop's merchant in it, whatever the visitor sent. */
export function withMerchant(query: string, merchantID: string): string {
  const q = new URLSearchParams(query);
  q.delete("merchant_id");
  q.set("merchant_id", merchantID);
  return `?${q.toString()}`;
}

/** The body with the shop's merchant in it. Anything but an object is the service's to refuse. */
export function bodyWithMerchant(body: string, merchantID: string): string {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    throw new Problem(400, "invalid_json", "the body must be one JSON object");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Problem(400, "invalid_json", "the body must be one JSON object");
  }
  return JSON.stringify({ ...v, merchant_id: merchantID });
}
