import Link from "next/link";
import { redirect } from "next/navigation";
import { account } from "@/lib/account";
import { newKey } from "@/lib/api";
import { checkoutOf, holds, paidFor, priceOrder } from "@/lib/checkout";
import { config } from "@/lib/config";
import { countries } from "@/lib/countries";
import { price } from "@/lib/money";
import { held } from "@/lib/session";
import { bagView, myBag, optional } from "@/lib/shop";
import { CheckoutForm } from "./form";

export const metadata = { title: "Checkout", robots: { index: false } };

export default async function CheckoutPage() {
  const under = await optional(checkoutOf(await held("checkout")));
  if (paidFor(under)) redirect("/checkout/return");
  const cart = (await myBag())?.cart;
  if (cart === undefined || cart.lines.length === 0) redirect("/bag");
  const bag = await bagView(cart, holds(under, cart));
  if (!bag.ready) redirect("/bag"); // it says there what is wrong
  const { locale } = config();
  const places = countries();
  const me = (await held("customer")) === undefined ? undefined : await optional(account()); // without it, it is typed in
  // The one to use first comes first. Where the shop does not deliver, an address is no use here.
  const addresses = (me?.addresses ?? []).filter((a) => places.some((c) => c.code === a.country)).sort((a, b) => Number(b.is_default) - Number(a.is_default));
  const country = addresses[0]?.country ?? (places[0]?.code as string);
  return (
    <div className="checkout">
      <h1>Checkout</h1>
      {me === undefined ? (
        <p className="hint">
          Have an account? <Link href="/sign-in?next=/checkout">Sign in</Link> to use your saved addresses.
        </p>
      ) : null}
      <CheckoutForm
        nonce={newKey()}
        version={cart.version}
        currency={cart.currency}
        locale={locale}
        countries={places}
        {...(me === undefined ? {} : { me: { email: me.email, name: me.name, phone: me.phone, addresses } })}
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
