import Link from "next/link";
import { redirect } from "next/navigation";
import { api } from "@/lib/api";
import { checkoutOf } from "@/lib/checkout";
import { config } from "@/lib/config";
import { price } from "@/lib/money";
import { held } from "@/lib/session";
import { cartOf, optional } from "@/lib/shop";

export const metadata = { title: "Your order", robots: { index: false } };

export default async function OrderPage() {
  const [ref, customer] = [await held("order"), await held("customer")];
  const c = await checkoutOf(ref);
  if (ref === undefined || c === null || c.status !== "completed") redirect("/");
  // The bag it was made from, as long as the shop remembers it: the page stands without it.
  const cart = await optional(cartOf(ref.bag));
  const items = cart !== null && cart !== undefined && String(cart.version) === c.cart_version ? await optional(api.variants(cart.lines.map((l) => l.variant_id))) : undefined;
  return (
    <div className="narrow order">
      <h1>Thank you. Your order is in.</h1>
      <dl className="totals">
        {c.order_number === null ? null : (
          <div className="total">
            <dt>Order number</dt>
            <dd>{c.order_number}</dd>
          </div>
        )}
        {c.quote === null ? null : (
          <div>
            <dt>Total</dt>
            <dd>{price(c.quote.total_minor, c.currency, config().locale)}</dd>
          </div>
        )}
      </dl>
      {items === undefined || cart === null || cart === undefined ? null : (
        <ul className="ordered">
          {cart.lines.map((l) => {
            const v = items.find((x) => x.id === l.variant_id);
            return (
              <li key={l.variant_id}>
                {l.quantity} × {v === undefined ? "a product that has since left the shop" : [v.title, ...v.option_values].join(", ")}
              </li>
            );
          })}
        </ul>
      )}
      {customer === undefined ? (
        <p>Write the order number down: it is what the shop will ask for.</p>
      ) : (
        <p>
          You can follow it in <Link href="/account">your account</Link>.
        </p>
      )}
      <p>
        <Link href="/" className="button quiet">
          Back to the shop
        </Link>
      </p>
    </div>
  );
}
