// Signing in and out of this browser, and who is here.
import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { api, ApiError, type Account, type Held, type Session } from "./api";
import { letGo, paidFor } from "./checkout";
import { signInTo } from "./next";
import { drop, held, hold } from "./session";
import { keepBag, optional } from "./shop";

/** Sends whoever is not signed in to do so, and back here. */
export async function signedIn(): Promise<void> {
  if ((await held("customer")) === undefined) redirect(signInTo((await headers()).get("x-path")));
}

/** The account of whoever is here; asked once for a page. */
export const account = cache(async (): Promise<Account> => {
  await signedIn();
  return api.account();
});

export const keepSession = (s: Session): Promise<void> => hold("customer", { token: s.token }, Math.floor((Date.parse(s.expires_at) - Date.now()) / 1000));

/**
 * Ends a checkout before its bag changes. The bank may just have agreed to it, so that is asked first.
 * False: it is an order by now, or nobody knows.
 */
async function ended(checkout: Held): Promise<boolean> {
  try {
    if (paidFor(await api.returned(checkout))) return false;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    return err.status === 404;
  }
  return (await optional(letGo(checkout))) === "gone";
}

/** From now on this browser is the customer's. What was put in the bag before comes along. */
export async function welcome(s: Session): Promise<void> {
  await keepSession(s);
  await joinBags();
}

/** A guest's bag, if this browser has one, becomes part of the customer's. */
export async function joinBags(): Promise<void> {
  const bag = await held("bag");
  if (bag?.token !== undefined) {
    const under = await held("checkout");
    if (under !== undefined) {
      if (!(await ended(under))) return; // both stay as they are
      await drop("checkout");
    }
    try {
      const joined = await api.merge(bag);
      return await keepBag({ id: joined.id }, joined);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      console.warn("shop api:", err.message);
      // Unless it is gone, it stays this browser's bag, as it was.
      if (err.status !== 404 && err.code !== "cart_closed") return;
    }
  }
  const current = await optional(api.currentCart());
  await (current === undefined ? drop("bag") : keepBag({ id: current.id }, current));
}

/** Forgets the customer here, whether or not the shop could be told. */
export async function farewell(): Promise<void> {
  const customer = await held("customer");
  if (customer === undefined) return;
  await optional(api.signOut(customer.token));
  await drop("customer");
  // On a shared computer the next one sees nothing of them. A bag with a token was never theirs.
  for (const kind of ["bag", "checkout", "order"] as const) {
    const h = await held(kind);
    if (h !== undefined && h.token === undefined) await drop(kind);
  }
}
