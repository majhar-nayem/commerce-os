// The orders of a merchant, and the two things about them that wait for a person: refunds that need
// somebody else's yes, and parcels that left without being paid for.
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link, NavLink, useSearchParams } from "react-router";
import { useSaid } from "../announce.js";
import { api, query } from "../api.js";
import { every } from "../cache.js";
import { useMerchant } from "../merchant.js";
import { APPROVERS, ORDER_MANAGERS, useMembers, useSession } from "../session.js";
import type { Capture, OfOrder, OrderRow, Refund } from "../types.js";
import { ActionError, Amount, Button, Empty, ErrorNote, Loading, rowKeys, Tag, Time, useAction, useTitle } from "../ui.js";
import { fulfilmentStatus, ORDER_STATUSES, orderStatus, paymentStatus, plain, refundSource } from "../words.js";
import { RefundDecision } from "./refund.js";

export const orderTone = (s: string) => ({ completed: "good", cancellation_pending: "warn", cancelled: "bad" })[s] as "good" | "warn" | "bad" | undefined;
export const paymentTone = (s: string) => ({ captured: "good", authorised: "info", pending: "warn", partially_captured: "warn" })[s] as "good" | "info" | "warn" | undefined;

function Head({ children }: { children: ReactNode }) {
  return (
    <>
      <div className="page-head">
        <h1>Orders</h1>
        <p className="quiet">{children}</p>
      </div>
      <nav className="tabs" aria-label="Orders">
        <NavLink end to="../orders">
          All orders
        </NavLink>
        <NavLink to="../orders/refunds">Refunds to approve</NavLink>
        <NavLink to="../orders/unpaid">Unpaid parcels</NavLink>
      </nav>
    </>
  );
}

interface Page<T> {
  items: T[];
  next: string | null;
}
/** A list that grows by pages, the way orders and support give theirs. */
export function usePages<T>(key: readonly unknown[], path: string, params: Record<string, string>) {
  const q = useInfiniteQuery({
    queryKey: [...key, path, params],
    queryFn: ({ pageParam, signal }) => api<Page<T>>(`${path}${query({ ...params, limit: 50, after: pageParam })}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (last) => last.next ?? undefined,
    placeholderData: keepPreviousData,
    refetchInterval: every(30_000),
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  useSaid(q.data === undefined || q.isPlaceholderData ? undefined : rows.length === 0 ? "Nothing to show" : `${rows.length} shown`, [JSON.stringify(params), rows.length].join());
  return { q, rows };
}

export const More = ({ q, n }: { q: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => Promise<unknown> }; n: number }) => (
  <p className="quiet table-foot">
    {n} shown.{" "}
    {q.hasNextPage && (
      <Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
        Show more
      </Button>
    )}
  </p>
);

/** As the services take a number: what somebody reads out over the phone, in capitals. */
export const orderNumber = (text: string): string | undefined => {
  const n = text.trim().replace(/^#/, "").toUpperCase();
  return /^[A-Z0-9-]{4,32}$/.test(n) ? n : undefined;
};

export function Orders() {
  const merchant = useMerchant();
  const [params, setParams] = useSearchParams();
  const status = params.get("status") ?? "";
  const number = params.get("number") ?? "";
  const [text, setText] = useState(number);
  const [wrong, setWrong] = useState(false);
  const [shown, setShown] = useState(number);
  if (shown !== number) {
    // The address changed by a link or the back button: the box follows it.
    setShown(number);
    setText(number);
  }
  useTitle("Orders");
  const { q, rows } = usePages<OrderRow>(["orders"], `merchants/${merchant.id}/orders`, { status, order_number: number });
  const go = (next: { status: string; number: string }) => setParams(Object.entries(next).filter(([, v]) => v !== ""), { replace: true });

  return (
    <main>
      <Head>Every order of this shop, the newest first.</Head>
      <div className="filters">
        <label>
          Status
          <select value={status} onChange={(e) => go({ status: e.target.value, number })}>
            <option value="">Any</option>
            {ORDER_STATUSES.map((s) => (
              <option key={s} value={s}>
                {orderStatus(s)}
              </option>
            ))}
          </select>
        </label>
        <form
          className="find"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            const n = text.trim() === "" ? "" : orderNumber(text);
            setWrong(n === undefined);
            if (n !== undefined) {
              go({ status, number: n });
            }
          }}
        >
          <label>
            Order number
            <input value={text} onChange={(e) => setText(e.target.value)} maxLength={40} autoComplete="off" {...(wrong ? { "aria-invalid": true, "aria-describedby": "number-error" } : {})} />
          </label>
          <Button type="submit">Find</Button>
        </form>
        {(status !== "" || number !== "") && (
          <Button
            className="plain"
            onClick={() => {
              setText("");
              setWrong(false);
              go({ status: "", number: "" });
            }}
          >
            Clear filters
          </Button>
        )}
      </div>
      {wrong && (
        <p className="field-error" id="number-error" role="alert">
          An order number has letters, digits and dashes only.
        </p>
      )}

      {q.isPending && <Loading what="orders" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (rows.length === 0 ? (
          number !== "" || status !== "" ? (
            <Empty title={number === "" ? "Nothing matches this filter." : `No order here has the number ${number}${status === "" ? "" : " and this status"}.`} />
          ) : (
            <Empty title="No orders yet." />
          )
        ) : (
          <>
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Orders" onKeyDown={rowKeys}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col">Placed</th>
                    <th scope="col" className="num">
                      Total
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">Payment</th>
                    <th scope="col">Delivery</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((o) => (
                    <tr key={o.id}>
                      <td>
                        <Link data-row to={`${o.id}?${params.toString()}`}>
                          {o.order_number}
                        </Link>
                      </td>
                      <td>
                        <Time at={o.placed_at} zone={merchant.timezone} />
                      </td>
                      <td className="num">
                        <Amount minor={o.total_minor} currency={o.currency} />
                      </td>
                      <td>
                        <Tag tone={orderTone(o.order_status)}>{orderStatus(o.order_status)}</Tag>
                      </td>
                      <td>
                        <Tag tone={paymentTone(o.payment_status)}>{paymentStatus(o.payment_status)}</Tag>
                      </td>
                      <td>{fulfilmentStatus(o.fulfilment_status)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <More q={q} n={rows.length} />
          </>
        ))}
    </main>
  );
}

export function PendingRefunds() {
  const merchant = useMerchant();
  const { can } = useSession();
  const { name } = useMembers(merchant.id);
  useTitle("Refunds to approve");
  const { q, rows } = usePages<Refund & OfOrder>(["refunds"], `merchants/${merchant.id}/refunds/pending`, {});
  return (
    <main>
      <Head>Large refunds and all goodwill wait for a second person. The one who asked cannot be that person.</Head>
      {!can(APPROVERS, merchant.id) && <p className="note">You can read these. Deciding needs the approver role.</p>}
      {q.isPending && <Loading what="refunds" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (rows.length === 0 ? (
          <Empty title="No refund is waiting." />
        ) : (
          <>
            <ul className="cards">
              {rows.map((r) => (
                <li key={r.id} className="record">
                  <h2>
                    <Amount minor={r.amount_minor} currency={r.currency} /> for order <Link to={`../orders/${r.order_id}`}>{r.order_number}</Link>
                  </h2>
                  <p className="meta">
                    <Tag tone={r.source === "goodwill" ? "warn" : undefined}>{refundSource(r.source)}</Tag> {name(r.requested_by, r.source === "cancellation" ? "The customer, or somebody no longer here" : undefined)}, <Time at={r.created_at} zone={merchant.timezone} />
                  </p>
                  <p className="written">{r.reason}</p>
                  <RefundDecision refund={r} merchantID={merchant.id} about={`${r.order_number}`} />
                </li>
              ))}
            </ul>
            <More q={q} n={rows.length} />
          </>
        ))}
    </main>
  );
}

export function UnpaidParcels() {
  const merchant = useMerchant();
  const { can } = useSession();
  useTitle("Unpaid parcels");
  const { q, rows } = usePages<Capture & OfOrder>(["captures"], `merchants/${merchant.id}/captures/failed`, {});
  const retry = useAction((id: string) => api(`captures/${id}/retry`, { method: "POST" }), { said: "Asked for the payment again" });
  return (
    <main>
      <Head>Parcels that left although their payment did not go through. Ask for the money again, or chase it.</Head>
      <ActionError error={retry.error} />
      {q.isPending && <Loading what="parcels" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (rows.length === 0 ? (
          <Empty title="Every parcel that left was paid for." />
        ) : (
          <>
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Unpaid parcels" onKeyDown={rowKeys}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col">Shipped</th>
                    <th scope="col" className="num">
                      Not paid
                    </th>
                    <th scope="col">Why</th>
                    {can(ORDER_MANAGERS, merchant.id) && <th scope="col">Do</th>}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c) => (
                    <tr key={c.shipment_id}>
                      <td>
                        <Link data-row to={`../orders/${c.order_id}`}>
                          {c.order_number}
                        </Link>
                      </td>
                      <td>
                        <Time at={c.created_at} zone={merchant.timezone} />
                      </td>
                      <td className="num">
                        <Amount minor={c.amount_minor} currency={c.currency} />
                      </td>
                      <td>{c.failure_code === null ? "The provider did not say" : plain(c.failure_code)}</td>
                      {can(ORDER_MANAGERS, merchant.id) && (
                        <td className="row-actions">
                          <Button busy={retry.isPending} onClick={() => retry.mutate(c.shipment_id)}>
                            Ask again<span className="sr"> for order {c.order_number}</span>
                          </Button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <More q={q} n={rows.length} />
          </>
        ))}
    </main>
  );
}
