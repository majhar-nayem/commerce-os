import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { signedIn } from "@/lib/account";
import { api, ApiError } from "@/lib/api";
import { config } from "@/lib/config";
import { price } from "@/lib/money";
import { cancellable, dated, paymentOf, stateOf } from "@/lib/orders";
import { CancelOrder } from "@/ui/account";
import { Totals } from "@/ui/totals";

type Props = { params: Promise<{ id: string }> };

/** Somebody else's order is as absent as one that never was. */
const orderOf = cache(async (id: string) => {
  await signedIn();
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) notFound();
  try {
    return await api.order(id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }
});

export const generateMetadata = async ({ params }: Props) => ({ title: `Order ${(await orderOf((await params).id)).order_number}` });

export default async function OrderPage({ params }: Props) {
  const o = await orderOf((await params).id);
  const { locale, timeZone } = config();
  const p = (minor: string) => price(minor, o.currency, locale);
  return (
    <>
      <p className="back">
        <Link href="/account">All orders</Link>
      </p>
      <h1>Order {o.order_number}</h1>
      <dl className="facts">
        <div>
          <dt>Placed</dt>
          <dd>{dated(o.placed_at, locale, timeZone)}</dd>
        </div>
        <div>
          <dt>Goods</dt>
          <dd>{stateOf(o)}</dd>
        </div>
        <div>
          <dt>Payment</dt>
          <dd>{paymentOf(o)}</dd>
        </div>
        {o.refunded_minor === "0" ? null : (
          <div>
            <dt>Paid back</dt>
            <dd>{p(o.refunded_minor)}</dd>
          </div>
        )}
      </dl>
      {o.cancellation === "refused" ? <p className="notice">You asked to cancel this order, but part of it was sent already.</p> : null}
      <h2>What you ordered</h2>
      <ul className="summary-lines">
        {o.lines.map((l) => (
          <li key={l.line_no}>
            <span>
              {l.quantity} × {l.title}
            </span>
            <span className="price">{p(l.total_minor)}</span>
          </li>
        ))}
      </ul>
      <Totals quote={o} currency={o.currency} locale={locale} />
      <CancelOrder id={o.id} open={cancellable(o)} />
    </>
  );
}
