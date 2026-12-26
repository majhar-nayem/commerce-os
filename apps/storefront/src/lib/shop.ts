// What the pages show, put together from the shop API.
import "server-only";
import { api, ApiError, type Cart, type Held, type Product, type Quote, type Search, type VariantInfo } from "./api";
import { Memo } from "./memo";
import { held, hold } from "./session";

const shops = new Memo(30_000);
const products = new Memo(30_000);

export const shop = () => shops.get("shop", api.shop);

/** The product, or null when this shop has none by that name (any more). */
export const product = (handle: string): Promise<Product | null> =>
  products.get(handle, async () => {
    try {
      return await api.product(handle);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 422)) return null;
      throw err;
    }
  });

/** Search results carry no picture, so each product is looked up, once in a while, for its own. */
export async function pictured(s: Search): Promise<Map<string, Product>> {
  const found = await Promise.allSettled(s.products.map((h) => product(h.handle)));
  return new Map(found.flatMap((r) => (r.status === "fulfilled" && r.value !== null ? [[r.value.handle, r.value] as const] : [])));
}

export interface Shelf {
  path: string;
  name: string;
}
const shelves = new Memo(30_000);
const plainly = (path: string): string => {
  const last = path.split(".").at(-1) ?? path;
  return last.charAt(0).toUpperCase() + last.slice(1).replaceAll(/[_-]/g, " ");
};

/** The shop's categories that hold something. Search knows their paths; products know their names. */
export const categories = (): Promise<Shelf[]> =>
  shelves.get("all", async () => {
    const s = await api.search({ limit: "50", sort: "newest" });
    const names = new Map<string, string>();
    for (const p of (await pictured(s)).values()) for (const c of p.categories) names.set(c.path, c.name);
    return (s.facets.categories ?? []).map((b) => ({ path: b.key, name: names.get(b.key) ?? plainly(b.key) })).sort((x, y) => x.path.localeCompare(y.path));
  });

/** Something that makes the page better but is not worth losing it for. */
export async function optional<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof ApiError) {
      console.warn("shop api:", err.message);
      return undefined;
    }
    throw err;
  }
}

/** Today's price of each variant. One without a price is not in the answer, and cannot be bought. */
export async function prices(ids: readonly string[], currency: string): Promise<Map<string, string>> {
  const ask = async (some: readonly string[]) => (await api.quote({ currency, lines: some.map((variant_id) => ({ variant_id, quantity: 1 })) })).lines.map((l) => [l.line_id, l.unit_price_minor] as const);
  if (ids.length === 0) return new Map();
  try {
    return new Map(await ask(ids));
  } catch (err) {
    if (!refusedLines(err)) throw err;
    if (ids.length === 1) return new Map();
    // One of them has none, which refuses them all: ask for each.
    const each = await Promise.all(ids.map((id) => ask([id]).catch((e: unknown) => (refusedLines(e) ? [] : Promise.reject(e)))));
    return new Map(each.flat());
  }
}

const refusedLines = (err: unknown): boolean => err instanceof ApiError && err.status === 422 && ["variant_not_priced", "variant_unavailable", "no_price_list"].includes(err.code);

export interface BagLine {
  id: string;
  quantity: number;
  /** Undefined: the shop does not sell it any more. */
  item: VariantInfo | undefined;
  /** Undefined: nobody could say. */
  inStock: boolean | undefined;
  unit: string | undefined;
  /** Undefined as long as some line keeps the bag from being priced as a whole. */
  subtotal: string | undefined;
}
export interface BagView {
  cart: Cart;
  lines: BagLine[];
  quote: Quote | undefined;
  weight: number;
  /** Every line can be bought as it stands. */
  ready: boolean;
}

/** The bag, or null when there is none behind the cookie: carts expire, and one that joined a customer's is closed. */
export async function cartOf(h: Held | undefined): Promise<Cart | null> {
  if (h === undefined) return null;
  try {
    const cart = await api.cart(h);
    return (cart.merged_into ?? null) === null ? cart : null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * The bag of whoever is here. A customer's is the one the shop keeps for them, whichever device filled
 * it; one with a token is still a guest's, also after signing in, when it could not join theirs.
 */
export async function myBag(): Promise<{ held: Held; cart: Cart } | null> {
  const [h, customer] = [await held("bag"), await held("customer")];
  if (h?.token !== undefined || customer === undefined) {
    const cart = await cartOf(h);
    if (h !== undefined && cart !== null) return { held: { id: h.id, token: h.token }, cart };
    if (customer === undefined) return null;
  }
  try {
    const cart = await api.currentCart();
    return { held: { id: cart.id }, cart };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export const keepBag = (h: Held, c: Cart): Promise<void> => hold("bag", { id: h.id, token: h.token, count: c.lines.reduce((n, l) => n + l.quantity, 0) });

/** With `holding`, a checkout of this bag has goods put aside: that they are gone from the shelf says nothing. */
export async function bagView(cart: Cart, holding = false): Promise<BagView> {
  const ids = cart.lines.map((l) => l.variant_id);
  const [items, stock] = await Promise.all([api.variants(ids), optional(api.inStock(ids))]);
  const byID = new Map(items.map((v) => [v.id, v]));
  const sold = cart.lines.filter((l) => byID.has(l.variant_id));
  let quote: Quote | undefined;
  let priced = new Map<string, string>();
  if (sold.length > 0) {
    try {
      quote = await api.quote({ currency: cart.currency, lines: sold });
      priced = new Map(quote.lines.map((l) => [l.line_id, l.unit_price_minor]));
    } catch (err) {
      if (!refusedLines(err)) throw err;
      priced = await prices(sold.map((l) => l.variant_id), cart.currency);
    }
  }
  const lines = cart.lines.map((l): BagLine => {
    const unit = priced.get(l.variant_id);
    return { id: l.variant_id, quantity: l.quantity, item: byID.get(l.variant_id), inStock: holding ? undefined : stock?.get(l.variant_id), unit, subtotal: quote?.lines.find((q) => q.line_id === l.variant_id)?.subtotal_minor };
  });
  return {
    cart,
    lines,
    quote,
    weight: lines.reduce((w, l) => w + (l.item?.weight_grams ?? 0) * l.quantity, 0),
    ready: lines.length > 0 && lines.every((l) => l.item !== undefined && l.unit !== undefined && l.inStock !== false),
  };
}
