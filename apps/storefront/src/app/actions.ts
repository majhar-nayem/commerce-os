"use server";
// Everything a shopper can do. Each is reachable by anybody with any arguments, so each checks its own.
import { redirect, unstable_rethrow } from "next/navigation";
import { z } from "zod";
import { joinBags } from "@/lib/account";
import { api, ApiError, type Held } from "@/lib/api";
import { checkoutOf, letGo, over, paidFor, priceOrder, start, type Priced } from "@/lib/checkout";
import { config } from "@/lib/config";
import { AddressForm, check, Form, typed, type Field, type Typed } from "@/lib/form";
import { drop, held, hold, type CheckoutRef } from "@/lib/session";
import { bagView, cartOf, keepBag, myBag, optional, shop } from "@/lib/shop";
import { UNREACHABLE, why } from "@/lib/words";

const ID = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const QUANTITY = z.coerce.number().int().min(0).max(99);

/** The shopper's words for a refusal; anything that is not one is a fault, and stays one. */
function said(err: unknown): string {
  if (!(err instanceof ApiError)) throw err;
  console.warn("shop api:", err.message);
  return err.passing ? UNREACHABLE : why(err.code);
}

export interface Told {
  ok: boolean;
  message: string;
}

export async function addToBag(_: Told | null, f: FormData): Promise<Told> {
  const variant = ID.safeParse(f.get("variant"));
  const quantity = QUANTITY.min(1).safeParse(f.get("quantity"));
  if (!variant.success || !quantity.success) return { ok: false, message: "Choose how many, from 1 to 99." };
  try {
    // One that could not join the customer's when they signed in has another chance now.
    if ((await held("customer")) !== undefined && (await held("bag"))?.token !== undefined && (await held("checkout")) === undefined) await joinBags();
    // Without one, or when it expired, a new one.
    const h: Held = (await myBag())?.held ?? (await api.newCart((await shop()).currency)).held;
    await keepBag(h, await api.changeLine(h, variant.data, quantity.data));
    return { ok: true, message: quantity.data === 1 ? "In your bag." : `${String(quantity.data)} in your bag.` };
  } catch (err) {
    return { ok: false, message: said(err) };
  }
}

/** Sets a line to a quantity; 0 takes it out. */
export async function setQuantity(_: Told | null, f: FormData): Promise<Told> {
  const variant = ID.safeParse(f.get("variant"));
  const quantity = QUANTITY.safeParse(f.get("quantity"));
  if (!variant.success || !quantity.success) return { ok: false, message: "Choose how many, up to 99." };
  try {
    // Another tab may change the bag between reading and writing it: then read it again.
    for (let tries = 0; tries < 3; tries++) {
      const bag = await myBag();
      if (bag === null) break;
      const { held: h, cart } = bag;
      const delta = quantity.data - (cart.lines.find((l) => l.variant_id === variant.data)?.quantity ?? 0);
      if (delta === 0) {
        await keepBag(h, cart);
        return { ok: true, message: "Your bag is up to date." };
      }
      try {
        await keepBag(h, await api.changeLine(h, variant.data, delta, cart.version));
        return { ok: true, message: quantity.data === 0 ? "Taken out of your bag." : "Your bag is up to date." };
      } catch (err) {
        if (!(err instanceof ApiError && err.code === "version_mismatch")) throw err;
      }
    }
    return { ok: false, message: "Your bag changed in the meantime. Look it over and try again." };
  } catch (err) {
    return { ok: false, message: said(err) };
  }
}

export interface Reckoned {
  priced?: Priced;
  problem?: string;
}

/** What the order comes to, as the shopper changes the country, the delivery or the code. */
export async function reckon(country: string, rate: string, code: string): Promise<Reckoned> {
  const ask = z.object({ country: z.enum(config().countries), rate: z.string().max(40), code: z.string().max(64) }).safeParse({ country, rate, code });
  if (!ask.success) return { problem: "Choose a country from the list." };
  try {
    const bag = await myBag();
    if (bag === null) return { problem: why("cart_empty") };
    return { priced: await priceOrder(await bagView(bag.cart), ask.data.country, ask.data.rate, ask.data.code) };
  } catch (err) {
    return { problem: said(err) };
  }
}

export type Placing = Typed<Field>;

/**
 * Starts the checkout and, when it comes to the amount the shopper was looking at, accepts it and puts
 * the goods aside. When it does not, nothing is held: the next page shows the new amount and asks.
 */
export async function placeOrder(_: Placing | null, f: FormData): Promise<Placing> {
  const values = typed(Form, f);
  const c = check(Form, values);
  if ("errors" in c) return { values, errors: c.errors };
  if (!config().countries.includes(c.ok.country)) return { values, errors: { country: "Choose a country from the list." } };
  let next: string;
  try {
    const mine = await myBag();
    if (mine === null || mine.cart.lines.length === 0) return { values, errors: {}, problem: why("cart_empty") };
    const { held: bag, cart } = mine;
    if (String(cart.version) !== f.get("version")) return { values, errors: {}, problem: why("cart_changed") };

    const before = await held("checkout");
    if (paidFor(await checkoutOf(before))) redirect("/checkout/return"); // it is an order already: not another
    const { checkout, held: h } = await start(bag, cart.version, c.ok, String(f.get("nonce")).slice(0, 64));
    // Before asking for the same goods again. Until it has let go, it stays the one this browser knows.
    if (before !== undefined && before.id !== h.id && (await letGo(before)) === "ordered") {
      await optional(letGo(h));
      redirect("/checkout/return");
    }
    if (over(checkout)) return { values, errors: {}, problem: why(checkout.failure_reason) };
    const ref: CheckoutRef = { ...h, bag, country: c.ok.country, rate: c.ok.rate, codes: c.ok.code === "" ? [] : [c.ok.code] };
    await hold("checkout", ref);
    if (checkout.status === "open" && checkout.quote !== null && checkout.quote.total_minor === f.get("seen_total")) {
      await api.pay(h, checkout.quote.id);
    }
    if (f.get("save") === "yes" && (await held("customer")) !== undefined) {
      await optional(api.saveAddress(undefined, { ...AddressForm.parse(c.ok), is_default: false })); // the order goes on without it
    }
    next = "/checkout/pay";
  } catch (err) {
    unstable_rethrow(err); // a redirect
    return { values, errors: {}, problem: said(err) };
  }
  redirect(next);
}

/** The shopper accepts the amount on the page. */
export async function accept(_: Told | null, f: FormData): Promise<Told> {
  const quote = ID.safeParse(f.get("quote"));
  const ref = await held("checkout");
  if (ref === undefined || !quote.success) redirect("/bag");
  try {
    await api.pay(ref, quote.data);
  } catch (err) {
    return { ok: false, message: said(err) };
  }
  redirect("/checkout/pay");
}

/** What the payment form needs to open: only while a payment is due. */
export async function paymentSecret(): Promise<{ secret?: string; problem?: string }> {
  const ref = await held("checkout");
  try {
    const c = await checkoutOf(ref);
    if (ref === undefined || c === null || c.status !== "awaiting_payment" || c.quote === null) return {};
    const { payment } = await api.pay(ref, c.quote.id); // the same answer again: nothing new is made
    return payment === null ? {} : { secret: payment.client_secret_ref };
  } catch (err) {
    return { problem: said(err) };
  }
}

export async function cancelCheckout(_: Told | null, _f: FormData): Promise<Told> {
  const ref = await held("checkout");
  let to = "/bag";
  if (ref !== undefined) {
    try {
      if ((await letGo(ref)) === "ordered") to = "/checkout/return";
      else await drop("checkout");
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      console.warn("shop api:", err.message);
      return { ok: false, message: "It could not be cancelled just now: a payment may still be on its way. Try again in a moment." };
    }
  }
  redirect(to);
}

export type Settled = "waiting" | "unpaid" | "ordered" | "over" | "none";

/** Back from the payment: the shop asks the provider how it went. Asked again until it is known. */
export async function settle(): Promise<Settled> {
  const ref = await held("checkout");
  if (ref === undefined) return (await held("order")) === undefined ? "none" : "ordered";
  let c;
  try {
    c = await api.returned(ref);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return "none";
    said(err);
    return "waiting";
  }
  if (c.status === "completed") {
    await hold("order", ref);
    await drop("checkout");
    // The bag is an order now, unless something was put in it since. A customer's is one either way: they start a new one.
    const bag = await held("bag");
    if (bag?.id === ref.bag.id && bag.token === undefined) {
      await drop("bag");
    } else if (bag?.id === ref.bag.id) {
      const cart = await optional(cartOf(bag));
      if (cart === undefined || cart === null || String(cart.version) === c.cart_version) await drop("bag");
    }
    return "ordered";
  }
  if (over(c)) return "over";
  return c.status === "awaiting_payment" || c.status === "open" ? "unpaid" : "waiting";
}
