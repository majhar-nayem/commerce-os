import { redirect } from "next/navigation";
import { newKey } from "@/lib/api";
import { checkoutOf, holds, paidFor, priceOrder } from "@/lib/checkout";
import { config } from "@/lib/config";
import { price } from "@/lib/money";
import { held } from "@/lib/session";
import { bagView, cartOf, optional } from "@/lib/shop";
import { CheckoutForm } from "./form";

export const metadata = { title: "Checkout", robots: { index: false } };

export default async function CheckoutPage() {
  const under = await optional(checkoutOf(await held("checkout")));
  if (paidFor(under)) redirect("/checkout/return");
  const cart = await cartOf(await held("bag"));
  if (cart === null || cart.lines.length === 0) redirect("/bag");
  const bag = await bagView(cart, holds(under, cart));
  if (!bag.ready) redirect("/bag"); // it says there what is wrong
  const { countries, locale } = config();
  const names = new Intl.DisplayNames("en", { type: "region" });
  const country = countries[0] as string;
  return (
    <div className="checkout">
      <h1>Checkout</h1>
      <CheckoutForm
        nonce={newKey()}
        version={cart.version}
        currency={cart.currency}
        locale={locale}
        countries={countries.map((code) => ({ code, name: names.of(code) ?? code }))}
        first={await priceOrder(bag, country, "", "")}
        goods={bag.lines.map((l) => ({
          id: l.id,
          name: [l.item?.title, ...(l.item?.option_values ?? [])].join(", "),
          quantity: l.quantity,
          sum: l.subtotal === undefined ? "" : price(l.subtotal, cart.currency, locale),
        }))}
      />
    </div>
  );
}
