// What the owning services say, right now, about the records linked to a ticket (SUP-1), and what can be
// asked of them from here. A part that could not be read says so; it never shows an older value.
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { api, query } from "../api.js";
import { every } from "../cache.js";
import { useMerchant } from "../merchant.js";
import { useMembers } from "../session.js";
import type { Evidence as Seen, OrderRow, SeenOrder, Step, TicketAction, TicketDetail } from "../types.js";
import { ActionError, Amount, Button, Dialog, ErrorNote, Field, Loading, Tag, Time, useAction, useIdempotencyKey } from "../ui.js";
import { actionKind, actionStatus, exceptionStatus, exceptionType, fulfilmentStatus, linkKind, orderStatus, paymentStatus, plain, reasonCode, REFUND_REASONS, refundStatus, RETURN_REASONS } from "../words.js";
import { orderNumber, orderTone, paymentTone } from "./orders.js";
import { refundTone, Unsure } from "./order.js";
import { CancelForm, RefundForm, returnable, ReturnForm } from "./refund.js";

/** Why a part is not there: never the same as there being nothing. */
const unread = (s: Step, what: string): ReactNode =>
  s.status === "ok" ? null : <p className="quiet">{s.status === "not_found" ? `${what}: its service shows no such record to you.` : s.status === "unavailable" ? `${what}: could not be read just now.` : `${what}: not connected in this installation.`}</p>;

const actionTone = (s: string) => ({ done: "good", pending_approval: "warn", failed: "bad", rejected: "bad", refused: "bad" })[s] as "good" | "warn" | "bad" | undefined;

export function Evidence({ t }: { t: TicketDetail }) {
  const orders = [...new Set(t.links.filter((l) => l.kind === "order").map((l) => l.ref_id))];
  // A refund or a return is shown with its order.
  const others = t.links.filter((l) => l.kind !== "order" && !(orders.length > 0 && (l.kind === "order_refund" || l.kind === "return")));
  const q = useQuery({
    // Read again whenever a link or an action moved.
    queryKey: ["evidence", t.id, t.links.map((l) => l.ref_id).join(), t.actions.map((a) => a.status).join()],
    queryFn: ({ signal }) => api<Seen>(`tickets/${t.id}/evidence`, { signal }),
    // Meanwhile what was there stays: somebody may be filling in a form over it.
    placeholderData: keepPreviousData,
    refetchInterval: every(30_000),
  });
  const steps = q.data?.steps ?? [];
  const of = (step: string, id: string) => steps.find((s) => s.step === step && s.ref_id === id);
  const live = t.status !== "merged";
  return (
    <section aria-labelledby="orders">
      <h2 id="orders">Orders</h2>
      {q.isPending && <Loading what="what the services say" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {orders.map((id) => (
        <OrderCard key={id} t={t} id={id} order={of("order", id)} shipments={of("shipments", id)} live={live} />
      ))}
      {q.data?.truncated === true && <p className="quiet">There are more links than are read at once.</p>}
      {others.length > 0 && (
        <ul className="plain-list">
          {others.map((l) => (
            <Other key={`${l.kind} ${l.ref_id}`} kind={l.kind} id={l.ref_id} step={of(l.kind === "exception" ? "exception" : l.kind === "payment_intent" ? "payment" : "", l.ref_id)} />
          ))}
        </ul>
      )}
      {live && <LinkOrder t={t} linked={orders} known={q.data?.customer_orders ?? []} />}
    </section>
  );
}

function OrderCard({ t, id, order, shipments, live }: { t: TicketDetail; id: string; order: Step | undefined; shipments: Step | undefined; live: boolean }) {
  const merchant = useMerchant();
  const { name } = useMembers(merchant.id);
  const [open, setOpen] = useState<"refund" | "return" | "cancel">();
  const keyFor = useIdempotencyKey();
  const actions = t.actions.filter((a) => a.order_id === id);
  const ask = useAction((body: Record<string, unknown>) => api(`tickets/${t.id}/actions`, { method: "POST", body, idempotencyKey: keyFor(body) }), {
    done: () => {
      keyFor.spent();
      setOpen(undefined);
    },
    said: "Sent to orders",
  });
  const unlink = useAction(() => api(`tickets/${t.id}/links/order/${id}`, { method: "DELETE" }), { said: "Link removed" });
  const show = (what: typeof open) => {
    ask.reset();
    setOpen(what);
  };
  const o = order?.status === "ok" ? (order.data as SeenOrder) : undefined;
  const form = { busy: ask.isPending, error: ask.error };
  const back = o === undefined ? [] : returnable(o);
  const taken = o?.tenders.reduce((n, x) => n + BigInt(x.captured_minor), 0n) ?? 0n;
  const given = o?.tenders.reduce((n, x) => n + BigInt(x.refunded_minor), 0n) ?? 0n;
  return (
    <div className="record">
      {o === undefined ? (
        order !== undefined && unread(order, "The order")
      ) : (
        <>
          <h3>
            <Link to={`../orders/${id}`}>{o.order_number}</Link>
          </h3>
          <p className="meta">
            <Tag tone={orderTone(o.order_status)}>{orderStatus(o.order_status)}</Tag> <Tag tone={paymentTone(o.payment_status)}>{paymentStatus(o.payment_status)}</Tag> <Tag>{fulfilmentStatus(o.fulfilment_status)}</Tag>
          </p>
          <ul className="plain-list">
            {o.lines.map((l) => (
              <li key={l.line_no}>
                {l.quantity} × {l.title}
              </li>
            ))}
          </ul>
          <dl>
            <div>
              <dt>Placed</dt>
              <dd>
                <Time at={o.placed_at} zone={merchant.timezone} />
              </dd>
            </div>
            <div>
              <dt>Total</dt>
              <dd>
                <Amount minor={o.total_minor} currency={o.currency} />
              </dd>
            </div>
            <div>
              <dt>Taken</dt>
              <dd>
                <Amount minor={taken} currency={o.currency} />
              </dd>
            </div>
            {given > 0n && (
              <div>
                <dt>Given back</dt>
                <dd>
                  <Amount minor={given} currency={o.currency} />
                </dd>
              </div>
            )}
          </dl>
          {(o.refunds ?? []).map((r) => (
            <div key={r.id}>
              <p className="meta">
                Refund of <Amount minor={r.amount_minor} currency={o.currency} /> <Tag tone={refundTone(r.status)}>{refundStatus(r.status)}</Tag>
              </p>
              <Unsure parts={r.allocations} />
            </div>
          ))}
          {o.refunds === undefined && <p className="quiet">Its refunds could not be read.</p>}
        </>
      )}
      {shipments !== undefined && unread(shipments, "Its parcels")}
      {shipments?.status === "ok" && <Shipments data={shipments.data as ShipmentsSeen} zone={merchant.timezone} />}
      {actions.length > 0 && (
        <ul className="comments">
          {actions.map((a) => (
            <ActionItem key={a.id} a={a} name={name} zone={merchant.timezone} />
          ))}
        </ul>
      )}
      {live && t.status !== "closed" && (
        <div className="actions">
          {o !== undefined && taken > given && o.order_status !== "cancellation_pending" && <Button onClick={() => show("refund")}>Refund…</Button>}
          {o !== undefined && o.order_status === "placed" && back.length > 0 && <Button onClick={() => show("return")}>Return…</Button>}
          {o !== undefined && o.order_status === "placed" && o.fulfilment_status === "unfulfilled" && <Button onClick={() => show("cancel")}>Cancel…</Button>}
          <Button className="plain" busy={unlink.isPending} onClick={() => unlink.mutate(undefined)}>
            Not about this order
          </Button>
        </div>
      )}
      <ActionError error={unlink.error} />
      {o !== undefined && open === "refund" && (
        <Dialog title={`Refund order ${o.order_number}`} onClose={() => setOpen(undefined)}>
          <RefundForm
            {...form}
            why={{ codes: REFUND_REASONS }}
            currency={o.currency}
            limit={
              <>
                <Amount minor={taken} currency={o.currency} /> was taken{given > 0n && <>, and <Amount minor={given} currency={o.currency} /> already given back</>}. Orders checks what is left.
              </>
            }
            onSend={({ reason, ...v }) => ask.mutate({ kind: "refund", order_id: id, currency: o.currency, ...v, reason_code: reason })}
          />
        </Dialog>
      )}
      {o !== undefined && open === "return" && (
        <Dialog title={`Return from order ${o.order_number}`} onClose={() => setOpen(undefined)}>
          <ReturnForm {...form} why={{ codes: RETURN_REASONS }} lines={back} onSend={({ reason, ...v }) => ask.mutate({ kind: "return", order_id: id, ...v, reason_code: reason })} />
        </Dialog>
      )}
      {o !== undefined && open === "cancel" && (
        <Dialog title={`Cancel order ${o.order_number}?`} onClose={() => setOpen(undefined)}>
          <CancelForm {...form} onSend={(v) => ask.mutate({ kind: "cancel", order_id: id, ...v })} />
        </Dialog>
      )}
    </div>
  );
}

function ActionItem({ a, name, zone }: { a: TicketAction; name: (id: string | null) => string; zone: string }) {
  return (
    <li>
      <p>
        {a.goodwill ? "Goodwill refund" : actionKind(a.kind)} <Tag tone={actionTone(a.status)}>{actionStatus(a.status)}</Tag>
      </p>
      <p className="quiet">
        {name(a.requested_by)}, <Time at={a.requested_at} zone={zone} />
        {a.reason_code !== null && `. ${reasonCode(a.reason_code)}`}
      </p>
    </li>
  );
}

interface ShipmentsSeen {
  fulfilment_orders: { id: string; status: string; shipments: { id: string; status: string; carrier: string; tracking_number: string | null; delivered_at: string | null }[] | null; pickup: { status: string } | null }[];
}
function Shipments({ data, zone }: { data: ShipmentsSeen; zone: string }) {
  return (
    <ul className="plain-list">
      {data.fulfilment_orders.flatMap((f) => [
        ...(f.shipments ?? []).map((s) => (
          <li key={s.id}>
            Parcel with {plain(s.carrier)}
            {s.tracking_number !== null && ` (${s.tracking_number})`}: {plain(s.status).toLowerCase()}
            {s.delivered_at !== null && (
              <>
                , <Time at={s.delivered_at} zone={zone} />
              </>
            )}
          </li>
        )),
        ...(f.pickup === null ? [] : [<li key={f.id}>To be collected: {plain(f.pickup.status).toLowerCase()}</li>]),
      ])}
    </ul>
  );
}

function Other({ kind, id, step }: { kind: string; id: string; step: Step | undefined }) {
  const what = linkKind(kind);
  if (step?.status === "ok") {
    const d = step.data as { type?: string; status: string; currency?: string; amount_minor?: string; amount?: { amount_minor: string; currency: string } };
    const money = d.amount ?? (d.amount_minor !== undefined && d.currency !== undefined ? { amount_minor: d.amount_minor, currency: d.currency } : undefined);
    return (
      <li>
        {kind === "exception" ? exceptionType(d.type ?? "") : what}
        {money !== undefined && (
          <>
            , <Amount minor={money.amount_minor} currency={money.currency} />
          </>
        )}
        : {(kind === "exception" ? exceptionStatus(d.status) : plain(d.status)).toLowerCase()}
      </li>
    );
  }
  return (
    <li>
      {what} <code>{id.slice(-8)}</code> {step !== undefined && unread(step, what)}
    </li>
  );
}

/** By the number people use: orders says which order that is, and support asks orders again before it links. */
function LinkOrder({ t, linked, known }: { t: TicketDetail; linked: string[]; known: Seen["customer_orders"] }) {
  const merchant = useMerchant();
  const [text, setText] = useState("");
  const link = useAction(
    async (to: { id: string } | { number: string }) => {
      let id = "id" in to ? to.id : undefined;
      if ("number" in to) {
        id = (await api<{ items: OrderRow[] }>(`merchants/${merchant.id}/orders${query({ order_number: to.number })}`)).items[0]?.id;
        if (id === undefined) {
          throw new Error(`No order of this shop has the number ${to.number}.`);
        }
      }
      return api(`tickets/${t.id}/links`, { method: "POST", body: { kind: "order", ref_id: id } });
    },
    { done: () => setText(""), said: "Order linked" },
  );
  const suggestions = known.filter((o) => !linked.includes(o.order_id));
  const number = orderNumber(text);
  return (
    <>
      {suggestions.length > 0 && (
        <>
          <p className="quiet">This customer also ordered:</p>
          <ul className="plain-list">
            {suggestions.map((o) => (
              <li key={o.order_id}>
                {o.order_number}, <Time at={o.placed_at} zone={merchant.timezone} day />{" "}
                <Button className="plain" busy={link.isPending} onClick={() => link.mutate({ id: o.order_id })}>
                  Link<span className="sr"> order {o.order_number}</span>
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (number !== undefined && !link.isPending) {
            link.mutate({ number });
          }
        }}
      >
        <Field label="Link an order" hint="Its number. Make sure it is this customer's.">
          {(f) => <input {...f} autoComplete="off" maxLength={40} value={text} onChange={(e) => setText(e.target.value)} />}
        </Field>
        <Button type="submit" busy={link.isPending || number === undefined}>
          Link
        </Button>
      </form>
      <ActionError error={link.error} />
    </>
  );
}
