import Link from "next/link";
import { redirect } from "next/navigation";
import { checkoutOf, holds, paidFor, underWay } from "@/lib/checkout";
import { clothOf } from "@/lib/cloth";
import { config } from "@/lib/config";
import { price } from "@/lib/money";
import { held } from "@/lib/session";
import { bagView, cartOf, optional, type BagLine } from "@/lib/shop";
import { Cloth } from "@/ui/cloth";
import { Bag, Cancel, Quantity } from "@/ui/forms";

export const metadata = { title: "Your bag", robots: { index: false } };

const problem = (l: BagLine): string | undefined =>
  l.item === undefined ? "No longer for sale. Remove it to go on." : l.inStock === false ? "Sold out. Remove it to go on." : l.unit === undefined ? "Not for sale right now. Remove it to go on." : undefined;

const nameOf = (l: BagLine): string => (l.item === undefined ? "A product" : [l.item.title, ...l.item.option_values].join(", "));

export default async function BagPage() {
  const under = await optional(checkoutOf(await held("checkout")));
  if (paidFor(under)) redirect("/checkout/return"); // paid, and never came back to hear of it
  const cart = await cartOf(await held("bag"));
  if (cart === null || cart.lines.length === 0) {
    return (
      <Bag lines={[]}>
        <div className="narrow">
          <h1>Your bag is empty</h1>
          <p>
            <Link href="/">See what is in the shop</Link>
          </p>
        </div>
      </Bag>
    );
  }
  const bag = await bagView(cart, holds(under, cart));
  const { locale } = config();
  return (
    <Bag lines={bag.lines.map((l) => ({ id: l.id, name: nameOf(l) }))}>
      <h1>Your bag</h1>
      {underWay(under, cart) ? (
        <div className="notice">
          <p>
            A checkout of this bag is still open. <Link href="/checkout/pay">Go on to the payment</Link>
          </p>
          <Cancel>Cancel it</Cancel>
        </div>
      ) : null}
      <ul className="lines">
        {bag.lines.map((l) => {
          const name = nameOf(l);
          const wrong = problem(l);
          return (
            <li key={l.id}>
              <span className="thumb">
                <Cloth swatch={clothOf(l.item?.attributes ?? {}, l.item?.option_values)} flat />
              </span>
              <div className="what">
                {l.item === undefined ? (
                  <strong>A product that has left the shop</strong>
                ) : (
                  <Link href={`/products/${l.item.handle}?v=${encodeURIComponent(l.item.sku)}`} prefetch={false}>
                    {l.item.title}
                  </Link>
                )}
                {l.item === undefined || l.item.option_values.length === 0 ? null : <span className="which">{l.item.option_values.join(", ")}</span>}
                {l.unit === undefined ? null : <span className="which">{price(l.unit, cart.currency, locale)} each</span>}
                {wrong === undefined ? null : <span className="wrong">{wrong}</span>}
              </div>
              <Quantity variant={l.id} quantity={l.quantity} name={name} fixed={wrong !== undefined} />
              <span className="sum">{l.subtotal === undefined ? null : price(l.subtotal, cart.currency, locale)}</span>
            </li>
          );
        })}
      </ul>
      <div className="onward">
        {bag.quote === undefined ? null : (
          <p className="subtotal">
            <span>Goods</span>
            <strong>{price(bag.quote.subtotal_minor, cart.currency, locale)}</strong>
          </p>
        )}
        {bag.quote === undefined || BigInt(bag.quote.discount_minor) === 0n ? null : <p>Discount: {price(bag.quote.discount_minor, cart.currency, locale)}</p>}
        <p className="hint">Delivery is added at checkout. Codes go in there too.</p>
        {bag.ready ? (
          <Link href="/checkout" className="button" prefetch={false}>
            Check out
          </Link>
        ) : (
          <p className="wrong">Sort out the lines marked above to check out.</p>
        )}
      </div>
    </Bag>
  );
}
