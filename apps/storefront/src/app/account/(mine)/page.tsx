import Link from "next/link";
import { redirect } from "next/navigation";
import { signedIn } from "@/lib/account";
import { api, ApiError } from "@/lib/api";
import { config } from "@/lib/config";
import { price } from "@/lib/money";
import { dated, stateOf } from "@/lib/orders";

export const metadata = { title: "Your orders" };

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ after?: string | string[] }> }) {
  await signedIn();
  const { after } = await searchParams;
  const from = typeof after === "string" ? after : undefined;
  const { items, next } = await api.orders(from).catch((err: unknown) => {
    if (from !== undefined && err instanceof ApiError && !err.passing) redirect("/account"); // not a place in the list
    throw err;
  });
  const { locale, timeZone } = config();
  if (items.length === 0) {
    return (
      <>
        <h1>{from === undefined ? "No orders yet" : "No more orders"}</h1>
        {from === undefined ? <p>What you buy while you are signed in is listed here.</p> : null}
        <p>
          <Link href={from === undefined ? "/" : "/account"}>{from === undefined ? "See what is in the shop" : "Back to the newest"}</Link>
        </p>
      </>
    );
  }
  return (
    <>
      <h1>Your orders</h1>
      <ul className="orders">
        {items.map((o) => (
          <li key={o.id}>
            <Link href={`/account/orders/${o.id}`} prefetch={false}>
              {o.order_number}
            </Link>
            <span className="which">{dated(o.placed_at, locale, timeZone)}</span>
            <span>{stateOf(o)}</span>
            <span className="sum">{price(o.total_minor, o.currency, locale)}</span>
          </li>
        ))}
      </ul>
      {from === undefined && (next ?? null) === null ? null : (
        <nav className="pages" aria-label="Pages">
          {from === undefined ? null : <Link href="/account">Newest</Link>}
          {(next ?? null) === null ? null : <Link href={`/account?after=${encodeURIComponent(next as string)}`}>Older orders</Link>}
        </nav>
      )}
    </>
  );
}
