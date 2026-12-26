import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { api, type Checkout } from "@/lib/api";
import { checkoutOf, givenBack, over, paidFor } from "@/lib/checkout";
import { config } from "@/lib/config";
import { price } from "@/lib/money";
import { held, type CheckoutRef } from "@/lib/session";
import { cartOf, optional } from "@/lib/shop";
import { GIVEN_BACK, why } from "@/lib/words";
import { Accept, Cancel } from "@/ui/forms";
import { Totals } from "@/ui/totals";
import { Payment } from "./payment";

export const metadata = { title: "Payment", robots: { index: false } };

/** How the amount came about. Only when a quote of the same choices comes to the same amount: else it would explain another one. */
async function breakdown(ref: CheckoutRef, c: Checkout) {
  const cart = await optional(cartOf(ref.bag));
  if (cart === null || cart === undefined || String(cart.version) !== c.cart_version || cart.lines.length === 0) return undefined;
  const q = await optional(api.quote({ currency: c.currency, lines: cart.lines, codes: ref.codes, ship_to: { country: ref.country }, shipping_rate_id: ref.rate }));
  return q !== undefined && q.total_minor === c.quote?.total_minor ? q : undefined;
}

const Page = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="narrow">
    <h1>{title}</h1>
    {children}
  </div>
);

export default async function PayPage({ searchParams }: { searchParams: Promise<{ again?: string }> }) {
  const ref = await held("checkout");
  const c = await checkoutOf(ref);
  if (ref === undefined || c === null) redirect((await held("order")) === undefined ? "/bag" : "/order");
  if (paidFor(c)) redirect("/checkout/return");
  if (over(c) || c.quote === null) {
    return (
      <Page title="This checkout is closed">
        <p>{why(c.failure_reason)}</p>
        {givenBack(c) ? <p>{GIVEN_BACK}</p> : null}
        <p>
          <Link href="/bag" className="button">
            Back to your bag
          </Link>
        </p>
      </Page>
    );
  }
  const { locale, stripeJS, stripeKey, publicURL } = config();
  const total = price(c.quote.total_minor, c.currency, locale);
  const parts = await breakdown(ref, c);
  const amounts = parts === undefined ? <p className="due">{total}</p> : <Totals quote={parts} currency={c.currency} locale={locale} />;
  return (
    <Page title={c.status === "open" ? "Confirm your total" : "Payment"}>
      {c.status === "open" ? <p>This is what your order comes to now. Look it over before you go on.</p> : null}
      {amounts}
      {c.status === "open" ? (
        <Accept quote={c.quote.id}>Accept {total}</Accept>
      ) : (
        <Payment key={`${c.id} ${c.quote.id}`} script={stripeJS} publishableKey={stripeKey} returnURL={`${publicURL}/checkout/return`} total={total} again={(await searchParams).again === "1"} />
      )}
      <Cancel>Cancel and go back to your bag</Cancel>
    </Page>
  );
}
