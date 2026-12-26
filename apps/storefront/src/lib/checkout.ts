// Pricing an order before it is placed, starting its checkout, and seeing it through. The amounts are
// the shop's own quotes: nothing here adds money up.
import "server-only";
import { createHash } from "node:crypto";
import { api, ApiError, newKey, type Cart, type Checkout, type Held, type Quote, type Rate, type Start } from "./api";
import type { Form } from "./form";
import type { CheckoutRef } from "./session";
import type { BagView } from "./shop";

export interface Priced {
  rates: Rate[];
  rate: string;
  quote: Quote | undefined;
  /** What was wrong with the code, if it did not count. */
  codeProblem: string | undefined;
}

export const codesOf = (code: string): string[] => (code.trim() === "" ? [] : [code.trim()]);

/** The bag delivered to a country: the ways to get it there, and what it all comes to. */
export async function priceOrder(bag: BagView, country: string, rate: string, code: string): Promise<Priced> {
  const rates = await api.rates({ country, currency: bag.cart.currency, weight_grams: String(bag.weight) });
  const chosen = rates.find((r) => r.id === rate) ?? rates[0];
  if (chosen === undefined) {
    return { rates, rate: "", quote: undefined, codeProblem: undefined };
  }
  const quote = await api.quote({ currency: bag.cart.currency, lines: bag.cart.lines, codes: codesOf(code), ship_to: { country }, shipping_rate_id: chosen.id });
  const refused = codesOf(code).length > 0 && quote.not_applied.some((n) => typeof n.code === "string" && n.code.toLowerCase() === code.trim().toLowerCase());
  return { rates, rate: chosen.id, quote, codeProblem: refused ? "This code does not apply to your bag." : undefined };
}

const OVER: readonly Checkout["status"][] = ["compensating", "abandoned", "failed", "expired"];
export const over = (c: Pick<Checkout, "status">): boolean => OVER.includes(c.status);

/**
 * Starts the checkout. The key is made of what is asked, so that a double click or a retry after a
 * lost answer finds the same checkout; one that is already over is not worth finding again.
 */
export async function start(bag: Held, version: number, form: Form, nonce: string): Promise<{ checkout: Checkout; held: Held }> {
  const { rate, code, line1, line2, city, region, postal_code, country, phone, ...who } = form;
  const body: Start = {
    cart_id: bag.id,
    cart_version: version,
    contact: { ...who, ...(phone === "" ? {} : { phone }), address: { line1, line2, city, region, postal_code, country } },
    ship_to: { country },
    shipping_rate_id: rate,
    codes: codesOf(code),
  };
  const key = createHash("sha256").update(JSON.stringify([nonce, body])).digest("hex");
  let c = await api.start(bag, key, body);
  if (over(c)) {
    const first = c.id;
    c = await api.start(bag, newKey(), body);
    if (c.id === first) throw new ApiError(502, "unexpected_answer");
  }
  return { checkout: c, held: { id: c.id, token: c.access_token } };
}

/**
 * Lets go of what a checkout holds. "ordered": it was too late, its payment is becoming an order.
 * When the shop does not answer, nobody knows, and that is thrown.
 */
export async function letGo(h: Held): Promise<"gone" | "ordered"> {
  try {
    await api.abandon(h);
  } catch (err) {
    if (!(err instanceof ApiError) || err.passing) throw err;
    if (err.code === "too_late") return "ordered";
  }
  return "gone";
}

/** Its payment went through, whether or not the shopper ever came back to hear of it. */
export const paidFor = (c: Checkout | null | undefined): boolean => c?.status === "placing_order" || c?.status === "completed";
/** A checkout of this bag that can still be gone on with. It may hold goods even before a payment is due. */
export const underWay = (c: Checkout | null | undefined, cart: Cart): boolean => (c?.status === "open" || c?.status === "awaiting_payment") && c.cart_id === cart.id;
/** What it holds is this very bag: nothing was changed since. */
export const holds = (c: Checkout | null | undefined, cart: Cart): boolean => underWay(c, cart) && c?.cart_version === String(cart.version);
/** The bank had agreed when it ended: somebody who saw that must hear what becomes of the money. */
export const givenBack = (c: Checkout): boolean => over(c) && (c.payment?.status_seen === "authorised" || c.payment?.status_seen === "captured");

/** Null when the shop does not know it (any more). */
export async function checkoutOf(ref: CheckoutRef | undefined): Promise<Checkout | null> {
  if (ref === undefined) return null;
  try {
    return await api.checkout(ref);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}
