// The edge's shop API. Only this server calls it: the browser never sees a cart or checkout token.
import "server-only";
import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { config, type Config } from "./config";
import { signInTo } from "./next";
import { held } from "./session";

/** The API said no. `code` is the problem's code; `status` 0 means nobody answered. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: Record<string, unknown> = {},
    options: ErrorOptions = {},
  ) {
    super(`${status} ${code}`, options);
    this.name = "ApiError";
  }
  /** Trying again later may work; anything else will be refused again. */
  get passing(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

const MINOR = z.union([z.string().regex(/^-?\d{1,19}$/), z.int().transform(String)]);

const Shop = z.object({ handle: z.string(), name: z.string(), currency: z.string() });
const Bucket = z.object({ key: z.string(), count: z.number() });
const Hit = z.object({
  product_id: z.string(),
  handle: z.string(),
  title: z.string(),
  currency: z.string().optional(),
  price_min_minor: MINOR.nullable(),
  price_max_minor: MINOR.nullable(),
  in_stock: z.boolean(),
});
const Search = z.object({ total: z.number(), products: z.array(Hit), facets: z.record(z.string(), z.array(Bucket)) });
const Attributes = z.record(z.string(), z.unknown());
const Variant = z.object({ id: z.string(), sku: z.string(), option_values: z.array(z.string()) });
const Product = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  description: z.string(),
  attributes: Attributes,
  seo: z.looseObject({ title: z.string().optional(), description: z.string().optional() }),
  options: z.array(z.string()),
  variants: z.array(Variant),
  media: z.array(z.object({ variant_id: z.string().optional(), object_key: z.string(), alt_text: z.string() })),
  categories: z.array(z.object({ path: z.string(), name: z.string() })),
});
const VariantInfo = Variant.extend({ options: z.array(z.string()), handle: z.string(), title: z.string(), attributes: Attributes, weight_grams: z.int().nullable() });
const Availability = z.object({ variants: z.array(z.object({ variant_id: z.string(), in_stock: z.boolean() })) });
const Rate = z.object({ id: z.string(), name: z.string(), amount_minor: MINOR, free_over_minor: MINOR.nullable() });
const Quote = z.object({
  tax_inclusive: z.boolean(),
  lines: z.array(z.object({ line_id: z.string(), unit_price_minor: MINOR, subtotal_minor: MINOR, total_minor: MINOR })),
  subtotal_minor: MINOR,
  discount_minor: MINOR,
  shipping_minor: MINOR,
  tax_minor: MINOR,
  total_minor: MINOR,
  not_applied: z.array(z.object({ code: z.string().nullish(), reason: z.string() })),
});
const Cart = z.object({ id: z.string(), version: z.number(), currency: z.string(), lines: z.array(z.object({ variant_id: z.string(), quantity: z.number() })), merged_into: z.string().nullish() });
const Checkout = z.object({
  id: z.string(),
  status: z.enum(["open", "awaiting_payment", "placing_order", "completed", "compensating", "abandoned", "failed", "expired"]),
  cart_id: z.string(),
  cart_version: z.string(),
  currency: z.string(),
  quote: z.object({ id: z.string(), total_minor: MINOR, expires_at: z.string() }).nullable(),
  payment: z.object({ intent_id: z.string(), status_seen: z.string().nullable() }).nullable(),
  order_number: z.string().nullable(),
  failure_reason: z.string().nullable(),
});

const Session = z.object({ token: z.string(), expires_at: z.string() });
const Address = z.object({
  id: z.string(),
  is_default: z.boolean(),
  country: z.string(),
  name: z.string(),
  phone: z.string(),
  line1: z.string(),
  line2: z.string(),
  city: z.string(),
  region: z.string(),
  postal_code: z.string(),
});
const Account = z.object({ id: z.string(), email: z.string(), name: z.string(), phone: z.string(), addresses: z.array(Address) });
const OrderStatus = {
  order_status: z.enum(["placed", "cancellation_pending", "cancelled", "completed"]),
  payment_status: z.enum(["pending", "authorised", "partially_captured", "captured", "partially_refunded", "refunded", "voided"]),
  fulfilment_status: z.enum(["unfulfilled", "partially_fulfilled", "fulfilled", "returned_partially", "returned"]),
};
const OrderItem = z.object({ id: z.string(), order_number: z.string(), currency: z.string(), total_minor: MINOR, placed_at: z.string(), ...OrderStatus });
const Order = OrderItem.extend({
  tax_inclusive: z.boolean(),
  subtotal_minor: MINOR,
  discount_minor: MINOR,
  shipping_minor: MINOR,
  tax_minor: MINOR,
  refunded_minor: MINOR,
  cancellation: z.string().nullable(),
  lines: z.array(z.object({ line_no: z.number(), title: z.string(), sku: z.string(), quantity: z.number(), total_minor: MINOR })),
});

export type Shop = z.infer<typeof Shop>;
export type Hit = z.infer<typeof Hit>;
export type Search = z.infer<typeof Search>;
export type Product = z.infer<typeof Product>;
export type VariantInfo = z.infer<typeof VariantInfo>;
export type Rate = z.infer<typeof Rate>;
export type Quote = z.infer<typeof Quote>;
export type Cart = z.infer<typeof Cart>;
export type Checkout = z.infer<typeof Checkout>;
export type Session = z.infer<typeof Session>;
export type Address = z.infer<typeof Address>;
export type Account = z.infer<typeof Account>;
export type OrderItem = z.infer<typeof OrderItem>;
export type Order = z.infer<typeof Order>;

/** A cart or a checkout, with the token that opens it. A customer's has none: their session opens it. */
export interface Held {
  id: string;
  token?: string | undefined;
}

interface Ask {
  query?: URLSearchParams | Record<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
  /** It is about whoever is here: the customer's session goes along, if there is one. */
  mine?: true;
}

const TIMEOUT_MS = 10_000;

/** The address our outermost proxy saw. What stands further left in the header is anybody's word. */
export const addressIn = (forwarded: string | null, proxies: number): string | undefined => (proxies === 0 ? undefined : forwarded?.split(",").at(-proxies)?.trim());

/** Who is asking, for the edge to count: only what changes something is limited there. */
async function shopper(c: Config): Promise<Record<string, string>> {
  if (c.edgeToken === undefined) return {};
  const address = addressIn((await headers()).get("x-forwarded-for"), c.trustedProxies);
  return { "x-storefront-token": c.edgeToken, ...(address === undefined ? {} : { "x-shopper-address": address }) };
}

async function call<T>(method: "GET" | "POST", path: string, schema: z.ZodType<T>, ask: Ask = {}): Promise<T> {
  const c = config();
  const q = ask.query === undefined ? "" : `?${new URLSearchParams(ask.query).toString()}`;
  const from = method === "POST" ? await shopper(c) : {};
  const customer = ask.mine === true ? await held("customer") : undefined;
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${c.edgeURL}/api/v1/storefront/${path}${q}`, {
      method,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json", "x-shop": c.shop, ...(ask.body === undefined ? {} : { "content-type": "application/json" }), ...from, ...(customer === undefined ? {} : { "x-customer-token": customer.token }), ...ask.headers },
      ...(ask.body === undefined ? {} : { body: JSON.stringify(ask.body) }),
    });
    text = await res.text();
  } catch (cause) {
    throw new ApiError(0, "unreachable", {}, { cause });
  }
  let body: unknown;
  try {
    body = text === "" ? {} : JSON.parse(text);
  } catch (cause) {
    throw new ApiError(res.status >= 400 ? res.status : 502, "not_json", {}, { cause });
  }
  if (!res.ok) {
    const b = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    if (res.status === 401 && b.code === "session_over") redirect(signInTo((await headers()).get("x-path"), true));
    throw new ApiError(res.status, typeof b.code === "string" ? b.code : "unknown", b);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError(502, "unexpected_answer", {}, { cause: parsed.error });
  }
  return parsed.data;
}

const cartToken = (h: Held): Record<string, string> => (h.token === undefined ? {} : { "x-cart-token": h.token });
const checkoutToken = (h: Held): Record<string, string> => (h.token === undefined ? {} : { "x-checkout-token": h.token });
const NewAddress = Address.omit({ id: true });
export type NewAddress = z.infer<typeof NewAddress>;

export interface QuoteAsk {
  currency: string;
  lines: ReadonlyArray<{ variant_id: string; quantity: number }>;
  codes?: string[];
  ship_to?: { country: string };
  shipping_rate_id?: string;
}

export interface Start {
  cart_id: string;
  cart_version: number;
  contact: { email: string; name: string; phone?: string; address: { line1: string; line2: string; city: string; region: string; postal_code: string; country: string } };
  ship_to: { country: string };
  shipping_rate_id: string;
  codes: string[];
}

export const api = {
  shop: () => call("GET", "shop", Shop),
  search: (query: Record<string, string>) => call("GET", "search", Search, { query }),
  product: (handle: string) => call("GET", `products/${encodeURIComponent(handle)}`, Product),
  variants: async (ids: readonly string[]): Promise<VariantInfo[]> =>
    ids.length === 0 ? [] : (await call("GET", "variants", z.object({ variants: z.array(VariantInfo) }), { query: many(ids) })).variants,
  inStock: async (ids: readonly string[]): Promise<Map<string, boolean>> => {
    const out = new Map<string, boolean>();
    if (ids.length > 0) {
      for (const v of (await call("GET", "availability", Availability, { query: many(ids) })).variants) out.set(v.variant_id, v.in_stock);
    }
    return out;
  },
  rates: async (query: { country: string; currency: string; weight_grams: string }) => (await call("GET", "shipping-options", z.object({ items: z.array(Rate) }), { query })).items,
  quote: (q: QuoteAsk) => call("POST", "quotes", Quote, { mine: true, body: { ...q, lines: q.lines.map((l) => ({ line_id: l.variant_id, ...l })) } }),

  newCart: async (currency: string): Promise<{ cart: Cart; held: Held }> => {
    const c = await call("POST", "carts", Cart.extend({ token: z.string().optional() }), { mine: true, body: { currency } });
    return { cart: c, held: { id: c.id, token: c.token } };
  },
  cart: (h: Held) => call("GET", `carts/${h.id}`, Cart, { mine: true, headers: cartToken(h) }),
  /** The signed-in customer's bag, on whatever device they filled it. */
  currentCart: () => call("GET", "carts/current", Cart, { mine: true }),
  /** A bag filled before signing in becomes part of the customer's. */
  merge: (h: Held) => call("POST", `carts/${h.id}/merge`, Cart, { mine: true, headers: cartToken(h) }),
  changeLine: (h: Held, variant_id: string, delta: number, expected_version?: number) =>
    call("POST", `carts/${h.id}/lines`, Cart, { mine: true, headers: cartToken(h), body: { variant_id, delta, ...(expected_version === undefined ? {} : { expected_version }) } }),

  start: (cart: Held, key: string, body: Start) =>
    call("POST", "checkouts", Checkout.extend({ access_token: z.string().optional() }), { mine: true, headers: { ...cartToken(cart), "idempotency-key": key }, body }),
  checkout: (h: Held) => call("GET", `checkouts/${h.id}`, Checkout, { mine: true, headers: checkoutToken(h) }),
  pay: (h: Held, quote_id: string) =>
    call("POST", `checkouts/${h.id}/pay`, z.object({ checkout: Checkout, payment: z.object({ client_secret_ref: z.string() }).nullable() }), { mine: true, headers: checkoutToken(h), body: { quote_id } }),
  returned: (h: Held) => call("POST", `checkouts/${h.id}/payment-return`, Checkout, { mine: true, headers: checkoutToken(h) }),
  abandon: (h: Held) => call("POST", `checkouts/${h.id}/abandon`, Checkout, { mine: true, headers: checkoutToken(h) }),

  askLink: (email: string) => call("POST", "account/links", z.object({ sent: z.literal(true) }), { body: { email } }),
  lookLink: (link: string) => call("POST", "account/links/look", z.object({ email: z.string(), purpose: z.enum(["register", "reset"]) }), { body: { link } }),
  useLink: (body: { link: string; password: string; name?: string }) => call("POST", "account/links/use", Session, { body }),
  signIn: (email: string, password: string) => call("POST", "account/sessions", Session, { body: { email, password } }),
  signOut: (token: string) => call("POST", "account/sign-out", z.object({ signed_out: z.literal(true) }), { body: { token } }),
  account: () => call("GET", "account", Account, { mine: true }),
  saveProfile: (body: { name: string; phone: string }) => call("POST", "account/profile", Account, { mine: true, body }),
  changePassword: (current: string, password: string) => call("POST", "account/password", Session, { mine: true, body: { current, password } }),
  saveAddress: (id: string | undefined, body: NewAddress) => call("POST", id === undefined ? "account/addresses" : `account/addresses/${id}`, Account, { mine: true, body }),
  removeAddress: (id: string) => call("POST", `account/addresses/${id}/remove`, Account, { mine: true }),
  orders: (after?: string) => call("GET", "orders", z.object({ items: z.array(OrderItem), next: z.string().nullish() }), { mine: true, query: { limit: "20", ...(after === undefined ? {} : { after }) } }),
  order: (id: string) => call("GET", `orders/${id}`, Order, { mine: true }),
  cancelOrder: (id: string) => call("POST", `orders/${id}/cancel`, z.object({ status: z.string() }), { mine: true }),
};

const many = (ids: readonly string[]) => new URLSearchParams(ids.map((id) => ["variant_id", id]));

export const newKey = (): string => randomUUID();
