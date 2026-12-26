import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { useSaid } from "../announce.js";
import { api } from "../api.js";
import { every } from "../cache.js";
import { useMerchant } from "../merchant.js";
import { AGENTS, CONTACT_READERS, ORDER_MANAGERS, RECEIVERS, REFUNDERS, useMembers, useSession } from "../session.js";
import type { Capture, Contact, Happened, Order, OrderReturn, TicketRow } from "../types.js";
import { ActionError, Amount, Button, Dialog, ErrorNote, Field, Loading, showMissing, Tag, Time, useAction, useIdempotencyKey, useTitle } from "../ui.js";
import { formatMinor, parseMinor } from "../money.js";
import { fulfilmentStatus, orderEvent, orderStatus, paymentStatus, plain, refundSource, refundStatus, resolution, returnMethod, returnStatus, tenderKind, ticketStatus } from "../words.js";
import { orderTone, paymentTone } from "./orders.js";
import { CancelForm, limitSaid, RefundDecision, RefundForm, returnable, ReturnForm } from "./refund.js";

/** Something is with the provider or another service, so the answer may come any moment. */
const underWay = (o: Order): boolean =>
  o.refunds.some((r) => r.status === "processing" || r.status === "approved") || o.captures.some((c) => c.status === "requested") || o.cancellation?.status === "requested" || o.cancellation?.status === "settling" || o.returns.some((r) => r.status === "settling");

export const refundTone = (s: string) => ({ succeeded: "good", pending_approval: "warn", failed: "bad", processing: "info", approved: "info" })[s] as "good" | "warn" | "bad" | "info" | undefined;
const returnTone = (s: string) => ({ closed: "good", requested: "warn", received: "warn", inspected: "warn", settling: "info", in_transit: "info", approved: "info" })[s] as "good" | "warn" | "info" | undefined;

export function OrderPage() {
  const { id = "" } = useParams();
  const merchant = useMerchant();
  const { can } = useSession();
  const { name } = useMembers(merchant.id);
  const [params] = useSearchParams();
  const q = useQuery({ queryKey: ["order", id], queryFn: ({ signal }) => api<Order>(`orders/${id}`, { signal }), refetchInterval: every<Order>((o) => (underWay(o) ? 3_000 : 30_000)) });
  const o = q.data;
  useTitle(o === undefined ? "Order" : `Order ${o.order_number}`);
  useSaid(o === undefined ? undefined : `${orderStatus(o.order_status)}, ${paymentStatus(o.payment_status).toLowerCase()}`);
  const back = `/m/${merchant.id}/orders${params.size === 0 ? "" : `?${params.toString()}`}`;
  if (o === undefined) {
    return (
      <main>
        <p>
          <Link to={back}>← Orders</Link>
        </p>
        {q.isPending ? <Loading what="the order" /> : <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      </main>
    );
  }
  const zone = merchant.timezone;
  const c = o.cancellation;
  const title = (line: number) => o.lines.find((l) => l.line_no === line)?.title ?? `Line ${line}`;
  return (
    <main>
      <p>
        <Link to={back}>← Orders</Link>
      </p>
      <header className="page-head exception-head">
        <h1>Order {o.order_number}</h1>
        <p className="exception-amount">
          <Amount minor={o.total_minor} currency={o.currency} />
        </p>
        <p className="meta">
          <Tag tone={orderTone(o.order_status)}>{orderStatus(o.order_status)}</Tag> <Tag tone={paymentTone(o.payment_status)}>{paymentStatus(o.payment_status)}</Tag> <Tag>{fulfilmentStatus(o.fulfilment_status)}</Tag>
          <span>
            <Time at={o.placed_at} zone={zone} />
            {o.fulfilment_method === "pickup" ? ", to be collected" : o.fulfilment_method === "ship" ? ", to be delivered" : ""}
          </span>
        </p>
      </header>
      {(c?.status === "requested" || c?.status === "settling") && (
        <p className="note">
          Being cancelled: {c.status === "requested" ? "waiting for the stock to let the goods go" : "the money is on its way back"}. This page follows along.
        </p>
      )}
      {c?.status === "refused" && <p className="note note-warn">It could not be cancelled, since something had shipped by then. What shipped can come back as a return.</p>}

      <div className="columns">
        <div className="main-column">
          <Items o={o} />
          <Money o={o} />
          {o.refunds.length > 0 && <Refunds o={o} zone={zone} name={name} />}
          {o.returns.length > 0 && <Returns o={o} zone={zone} name={name} title={title} />}
          {o.shipments.length > 0 && <Parcels o={o} zone={zone} title={title} />}
          <Timeline events={o.timeline} zone={zone} name={name} words={orderEvent} currency={o.currency} />
        </div>
        <aside className="side-column" aria-label="Work on it">
          <Decide o={o} />
          {can(CONTACT_READERS, o.merchant_id) && <Shopper id={o.id} />}
          {can(AGENTS, o.merchant_id) && <Tickets number={o.order_number} />}
        </aside>
      </div>
    </main>
  );
}

function Items({ o }: { o: Order }) {
  const cancelled = o.lines.some((l) => l.cancelled_qty > 0);
  return (
    <section aria-labelledby="items">
      <h2 id="items">What was ordered</h2>
      <div className="table-wrap" tabIndex={0} role="region" aria-labelledby="items">
        <table>
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col" className="num">
                Ordered
              </th>
              <th scope="col" className="num">
                Shipped
              </th>
              <th scope="col" className="num">
                Returned
              </th>
              {cancelled && (
                <th scope="col" className="num">
                  Cancelled
                </th>
              )}
              <th scope="col" className="num">
                Each
              </th>
              <th scope="col" className="num">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {o.lines.map((l) => (
              <tr key={l.line_no}>
                <td>
                  {l.title} <span className="quiet block-line">{l.sku}</span>
                </td>
                <td className="num">{l.quantity}</td>
                <td className="num">{l.fulfilled_qty}</td>
                <td className="num">{l.returned_qty}</td>
                {cancelled && <td className="num">{l.cancelled_qty}</td>}
                <td className="num">
                  <Amount minor={l.unit_price_minor} currency={o.currency} code={false} />
                </td>
                <td className="num">
                  <Amount minor={l.total_minor} currency={o.currency} code={false} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <dl className="sums">
        <Sum label="Goods" minor={o.subtotal_minor} currency={o.currency} />
        {o.discount_minor !== "0" && <Sum label="Discount" minor={(-BigInt(o.discount_minor)).toString()} currency={o.currency} />}
        <Sum label="Delivery" minor={o.shipping_minor} currency={o.currency} />
        <Sum label={o.tax_inclusive ? "Tax, included above" : "Tax"} minor={o.tax_minor} currency={o.currency} />
        <Sum label="Total" minor={o.total_minor} currency={o.currency} strong />
      </dl>
    </section>
  );
}
const Sum = ({ label, minor, currency, strong = false }: { label: string; minor: string; currency: string; strong?: boolean }) => (
  <div className={strong ? "total" : undefined}>
    <dt>{label}</dt>
    <dd>
      <Amount minor={minor} currency={currency} code={strong} />
    </dd>
  </div>
);

function Money({ o }: { o: Order }) {
  return (
    <section aria-labelledby="money">
      <h2 id="money">How it was paid</h2>
      {o.tenders.length === 0 ? (
        <p>Nothing was to pay.</p>
      ) : (
        <div className="table-wrap" tabIndex={0} role="region" aria-labelledby="money">
          <table>
            <thead>
              <tr>
                <th scope="col">With</th>
                <th scope="col" className="num">
                  Due
                </th>
                <th scope="col" className="num">
                  Taken
                </th>
                <th scope="col" className="num">
                  Given back
                </th>
              </tr>
            </thead>
            <tbody>
              {o.tenders.map((t) => (
                <tr key={t.tender_index}>
                  <td>
                    {tenderKind(t.kind)} {t.voided && <Tag>Released</Tag>}
                  </td>
                  {[t.amount_minor, t.captured_minor, t.refunded_minor].map((m, i) => (
                    <td key={i} className="num">
                      <Amount minor={m} currency={o.currency} code={false} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** What is known of a refund's or a parcel's money. Not knowing is said, and is not a failure. */
export function Unsure({ parts }: { parts: { outcome_unknown_at: string | null }[] }) {
  return parts.some((a) => a.outcome_unknown_at !== null) ? <p className="note note-warn">The provider has not said whether the money moved. It is asked again by itself: do not refund it another way.</p> : null;
}

function Refunds({ o, zone, name }: { o: Order; zone: string; name: (id: string | null) => string }) {
  const { can } = useSession();
  const retry = useAction((id: string) => api(`refunds/${id}/retry`, { method: "POST" }), { said: "Trying again" });
  return (
    <section aria-labelledby="refunds">
      <h2 id="refunds">Refunds</h2>
      <ActionError error={retry.error} />
      <ul className="cards">
        {o.refunds.map((r) => (
          <li key={r.id} className="record">
            <p className="meta">
              <strong>
                <Amount minor={r.amount_minor} currency={o.currency} />
              </strong>
              <Tag tone={refundTone(r.status)}>{refundStatus(r.status)}</Tag> {refundSource(r.source)}
              {r.destination === "store_credit" && ", as store credit"}
            </p>
            {r.source !== "return" && r.source !== "cancellation" && <p className="written">{r.reason}</p>}
            <p className="quiet">
              {/* A shopper's own cancellation is asked for by the shopper. */}
              {r.requested_by === o.customer_id ? "The customer" : name(r.requested_by)}, <Time at={r.created_at} zone={zone} />
              {r.approved_by !== null && `. Approved by ${name(r.approved_by)}`}
            </p>
            <Unsure parts={r.allocations} />
            {r.allocations
              .filter((a) => a.status === "failed" && a.outcome_unknown_at === null)
              .map((a) => (
                <p key={a.id} className="note note-bad">
                  <Amount minor={a.amount_minor} currency={o.currency} /> did not go back{a.failure_code === null ? "" : `: ${plain(a.failure_code).toLowerCase()}`}.
                </p>
              ))}
            {r.status === "pending_approval" && <RefundDecision refund={r} merchantID={o.merchant_id} about={o.order_number} />}
            {/* A return's refund that moved nothing is settled again on the return. */}
            {r.status === "failed" && can(REFUNDERS, o.merchant_id) && !(r.source === "return" && !r.allocations.some((a) => a.status === "succeeded")) && (
              <Button busy={retry.isPending} onClick={() => retry.mutate(r.id)}>
                Try again
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Returns({ o, zone, name, title }: { o: Order; zone: string; name: (id: string | null) => string; title: (line: number) => string }) {
  return (
    <section aria-labelledby="returns">
      <h2 id="returns">Returns</h2>
      <ul className="cards">
        {o.returns.map((r) => (
          <li key={r.id} className="record">
            <p className="meta">
              <Tag tone={returnTone(r.status)}>{returnStatus(r.status)}</Tag> {returnMethod(r.method)}
              {r.resolution !== null && `. ${resolution(r.resolution)}`}
            </p>
            <ul className="plain-list">
              {r.lines.map((l) => (
                <li key={l.line_no}>
                  {l.quantity} × {title(l.line_no)}
                  {["received", "inspected", "settling", "closed"].includes(r.status) && `, ${l.received_qty} arrived`}
                  {l.restock !== null && (l.restock ? ", back on the shelf" : ", not fit to sell")}
                </li>
              ))}
            </ul>
            <p className="written">{r.reason}</p>
            {r.rejection_reason !== null && <p className="note note-warn written">Refused: {r.rejection_reason}</p>}
            <p className="quiet">
              {name(r.requested_by)}, <Time at={r.requested_at} zone={zone} />
            </p>
            <ReturnSteps o={o} r={r} title={title} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The next step of a return, for whoever may take it. */
function ReturnSteps({ o, r, title }: { o: Order; r: OrderReturn; title: (line: number) => string }) {
  const { can } = useSession();
  const [open, setOpen] = useState<"reject" | "receive" | "inspect" | "settle">();
  const act = useAction(({ step, body }: { step: string; body?: unknown }) => api(`returns/${r.id}/${step}`, { method: "POST", ...(body === undefined ? {} : { body }) }), { done: () => setOpen(undefined), said: "Return updated" });
  const manager = can(ORDER_MANAGERS, o.merchant_id);
  const receiver = can(RECEIVERS, o.merchant_id);
  const send = (step: string) => (body: unknown) => act.mutate({ step, body });
  const arriving = r.status === "approved" || r.status === "in_transit";
  if (open !== undefined) {
    const props = { r, title, busy: act.isPending, error: act.error, onCancel: () => setOpen(undefined), onSend: send(open) };
    return open === "reject" ? <Refuse {...props} /> : open === "receive" ? <Receive {...props} /> : open === "inspect" ? <Inspect {...props} /> : <Settle {...props} o={o} />;
  }
  return (
    <>
      <ActionError error={act.error} />
      <div className="actions">
        {manager && r.status === "requested" && (
          <Button primary busy={act.isPending} onClick={() => act.mutate({ step: "approve" })}>
            Approve the return
          </Button>
        )}
        {receiver && arriving && (
          <Button primary onClick={() => setOpen("receive")}>
            The goods arrived…
          </Button>
        )}
        {receiver && r.status === "received" && (
          <Button primary onClick={() => setOpen("inspect")}>
            Inspect…
          </Button>
        )}
        {manager && r.status === "inspected" && (
          <Button primary onClick={() => setOpen("settle")}>
            Settle…
          </Button>
        )}
        {manager && (r.status === "requested" || arriving) && <Button onClick={() => setOpen("reject")}>Refuse…</Button>}
      </div>
    </>
  );
}

interface StepProps {
  r: OrderReturn;
  title: (line: number) => string;
  busy: boolean;
  error: Error | null;
  onCancel: () => void;
  onSend: (body: unknown) => void;
}
/** The form around a step: what is missing is shown on the first try, and nothing is sent twice. */
function StepForm({ label, danger = false, busy, error, onCancel, body, onMissing, children }: Omit<StepProps, "r" | "title" | "onSend"> & { label: string; danger?: boolean; body: () => (() => void) | undefined; onMissing?: () => void; children: ReactNode }) {
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const send = body();
        if (send === undefined) {
          showMissing(e.currentTarget, () => onMissing?.());
        } else if (!busy) {
          send();
        }
      }}
    >
      {children}
      <ActionError error={error} />
      <div className="actions">
        <Button type="submit" primary={!danger} danger={danger} busy={busy}>
          {label}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function Refuse({ onSend, ...p }: StepProps) {
  const [why, setWhy] = useState("");
  const [tried, setTried] = useState(false);
  const ok = why.trim().length >= 3;
  return (
    <StepForm {...p} label="Refuse the return" danger body={() => (ok ? () => onSend({ reason: why.trim() }) : undefined)} onMissing={() => setTried(true)}>
      <Field label="Why it is refused" hint="The customer sees this." error={tried && !ok ? "Say why, in a few words." : undefined}>
        {(f) => <textarea {...f} rows={2} maxLength={500} value={why} onChange={(e) => setWhy(e.target.value)} autoFocus />}
      </Field>
    </StepForm>
  );
}

function Receive({ r, title, onSend, ...p }: StepProps) {
  const [got, setGot] = useState<Record<number, string>>(() => Object.fromEntries(r.lines.map((l) => [l.line_no, String(l.quantity)])));
  const [tried, setTried] = useState(false);
  const lines = r.lines.map((l) => ({ line_no: l.line_no, quantity: Number(got[l.line_no] ?? ""), most: l.quantity, bad: !/^\d{1,3}$/.test((got[l.line_no] ?? "").trim()) || Number(got[l.line_no]) > l.quantity }));
  const none = lines.every((l) => l.quantity === 0);
  return (
    <StepForm {...p} label="Record what arrived" body={() => (lines.some((l) => l.bad) || none ? undefined : () => onSend({ lines: lines.map(({ line_no, quantity }) => ({ line_no, quantity })) }))} onMissing={() => setTried(true)}>
      {lines.map((l, i) => (
        <Field key={l.line_no} label={`${title(l.line_no)}: how many arrived`} hint={`Of ${l.most}.`} error={tried ? (l.bad ? `A whole number, at most ${l.most}.` : none && i === 0 ? "If nothing arrived, there is nothing to record yet." : undefined) : undefined}>
          {(f) => <input {...f} inputMode="numeric" autoComplete="off" value={got[l.line_no] ?? ""} onChange={(e) => setGot((g) => ({ ...g, [l.line_no]: e.target.value }))} autoFocus={i === 0} />}
        </Field>
      ))}
    </StepForm>
  );
}

function Inspect({ r, title, onSend, ...p }: StepProps) {
  const [fit, setFit] = useState<Record<number, string>>({});
  const [tried, setTried] = useState(false);
  const lines = r.lines.filter((l) => l.received_qty > 0);
  return (
    <StepForm {...p} label="Finish the inspection" body={() => (lines.some((l) => (fit[l.line_no] ?? "") === "") ? undefined : () => onSend({ lines: lines.map((l) => ({ line_no: l.line_no, restock: fit[l.line_no] === "yes" })) }))} onMissing={() => setTried(true)}>
      {lines.map((l, i) => (
        <Field key={l.line_no} label={`${l.received_qty} × ${title(l.line_no)}`} error={tried && (fit[l.line_no] ?? "") === "" ? "Decide for each." : undefined}>
          {(f) => (
            <select {...f} value={fit[l.line_no] ?? ""} onChange={(e) => setFit((x) => ({ ...x, [l.line_no]: e.target.value }))} autoFocus={i === 0}>
              <option value="">Choose…</option>
              <option value="yes">As new: back on the shelf</option>
              <option value="no">Not fit to sell</option>
            </select>
          )}
        </Field>
      ))}
    </StepForm>
  );
}

function Settle({ o, r: _r, title: _t, onSend, ...p }: StepProps & { o: Order }) {
  const [how, setHow] = useState("refund");
  const [amount, setAmount] = useState("");
  const [tried, setTried] = useState(false);
  const minor = amount.trim() === "" ? undefined : parseMinor(amount, o.currency);
  const bad = amount.trim() !== "" && (minor === undefined || BigInt(minor) < 0n);
  return (
    <StepForm {...p} error={limitSaid(p.error, o.currency)} label="Settle the return" body={() => (bad ? undefined : () => onSend({ resolution: how, ...(minor === undefined ? {} : { amount_minor: minor }) }))} onMissing={() => setTried(true)}>
      <Field label="What the customer gets">
        {(f) => (
          <select {...f} value={how} onChange={(e) => setHow(e.target.value)} autoFocus>
            <option value="refund">The money, the way it was paid</option>
            {o.customer_id !== null && <option value="store_credit">Store credit</option>}
          </select>
        )}
      </Field>
      <Field label={`Amount (${o.currency}, optional)`} hint="Leave it empty to give back what the returned goods cost. Less is possible; more is not." error={tried && bad ? `Enter an amount, like ${formatMinor("125000", o.currency)}.` : undefined}>
        {(f) => <input {...f} inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} />}
      </Field>
    </StepForm>
  );
}

function Parcels({ o, zone, title }: { o: Order; zone: string; title: (line: number) => string }) {
  const { can } = useSession();
  const retry = useAction((id: string) => api(`captures/${id}/retry`, { method: "POST" }), { said: "Asked for the payment again" });
  const paid = (c: Capture | undefined) =>
    c === undefined ? null : (
      <>
        <p className="meta">
          Its part of the payment: <Amount minor={c.amount_minor} currency={o.currency} /> <Tag tone={c.status === "succeeded" ? "good" : c.status === "failed" ? "bad" : "info"}>{{ succeeded: "Taken", failed: "Did not go through", requested: "Being taken" }[c.status] ?? plain(c.status)}</Tag>
        </p>
        {c.status === "failed" && c.failure_code !== null && <p className="note note-bad">{plain(c.failure_code)}</p>}
        <Unsure parts={[c]} />
        {c.status === "failed" && can(ORDER_MANAGERS, o.merchant_id) && (
          <Button busy={retry.isPending} onClick={() => retry.mutate(c.shipment_id)}>
            Ask for the payment again
          </Button>
        )}
      </>
    );
  return (
    <section aria-labelledby="parcels">
      <h2 id="parcels">Parcels</h2>
      <ActionError error={retry.error} />
      <ul className="cards">
        {o.shipments.map((s) => (
          <li key={s.shipment_id} className="record">
            <p>
              Left <Time at={s.recorded_at} zone={zone} />: {s.lines.map((l) => `${l.quantity} × ${title(l.line_no)}`).join(", ")}
            </p>
            {paid(o.captures.find((c) => c.shipment_id === s.shipment_id))}
          </li>
        ))}
      </ul>
    </section>
  );
}

const MONEY = "amount_minor";
export function Timeline({ events, zone, name, words, currency }: { events: Happened[]; zone: string; name: (id: string | null) => string; words: (kind: string) => string; currency?: string }) {
  return (
    <details className="timeline">
      <summary>
        <h2>Everything that happened</h2> <span className="quiet">({events.length})</span>
      </summary>
      <ol className="comments">
        {events.map((e, i) => {
          const amount = e.payload[MONEY];
          const to = e.payload.to;
          return (
            <li key={i}>
              <p>
                {words(e.kind)}
                {typeof to === "string" && e.kind === "status_changed" && `: ${ticketStatus(to).toLowerCase()}`}
                {typeof amount === "string" && currency !== undefined && (
                  <>
                    , <Amount minor={amount} currency={currency} />
                  </>
                )}
              </p>
              <p className="quiet">
                {name(e.actor)}, <Time at={e.occurred_at} zone={zone} />
              </p>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

function Decide({ o }: { o: Order }) {
  const merchant = useMerchant();
  const { can } = useSession();
  const [open, setOpen] = useState<"refund" | "return" | "cancel">();
  const keyFor = useIdempotencyKey();
  const act = useAction(
    ({ path, body }: { path: string; body: unknown }) => api<unknown>(`orders/${o.id}/${path}`, { method: "POST", body, ...(path === "cancel" ? {} : { idempotencyKey: keyFor([path, body]) }) }),
    {
      done: () => {
        keyFor.spent();
        setOpen(undefined);
      },
      said: "Sent",
    },
  );
  const manager = can(ORDER_MANAGERS, o.merchant_id);
  const back = returnable(o);
  const inTime = o.returnable_until === null || Date.parse(o.returnable_until) > Date.now();
  const may = {
    refund: can(REFUNDERS, o.merchant_id) && o.refundable_minor !== "0" && o.order_status !== "cancellation_pending",
    return: manager && o.order_status === "placed" && back.length > 0 && inTime,
    cancel: manager && o.order_status === "placed" && o.fulfilment_status === "unfulfilled" && o.cancellation === null,
  };
  const show = (what: typeof open) => {
    act.reset();
    setOpen(what);
  };
  const form = { busy: act.isPending, error: act.error };
  return (
    <section>
      <h2>Work on it</h2>
      <dl className="facts">
        <dt>Left to refund</dt>
        <dd>
          <Amount minor={o.refundable_minor} currency={o.currency} />
        </dd>
        {o.returnable_until !== null && (
          <>
            <dt>{inTime ? "Returns until" : "Returns ended"}</dt>
            <dd>
              <Time at={o.returnable_until} zone={merchant.timezone} day />
            </dd>
          </>
        )}
      </dl>
      {may.refund || may.return || may.cancel ? (
        <div className="actions">
          {may.refund && <Button onClick={() => show("refund")}>Refund…</Button>}
          {may.return && <Button onClick={() => show("return")}>Return…</Button>}
          {may.cancel && (
            <Button danger onClick={() => show("cancel")}>
              Cancel order…
            </Button>
          )}
        </div>
      ) : (
        <p className="quiet">There is nothing you can do to it now.</p>
      )}
      {open === "refund" && (
        <Dialog title={`Refund order ${o.order_number}`} onClose={() => setOpen(undefined)}>
          <RefundForm
            {...form}
            why="text"
            currency={o.currency}
            atMost={o.refundable_minor}
            limit={
              <>
                At most <Amount minor={o.refundable_minor} currency={o.currency} />.
              </>
            }
            onSend={(v) => act.mutate({ path: "refunds", body: { ...v, currency: o.currency } })}
          />
        </Dialog>
      )}
      {open === "return" && (
        <Dialog title={`Return from order ${o.order_number}`} onClose={() => setOpen(undefined)}>
          <ReturnForm {...form} why="text" lines={back} onSend={(v) => act.mutate({ path: "returns", body: v })} />
        </Dialog>
      )}
      {open === "cancel" && (
        <Dialog title={`Cancel order ${o.order_number}?`} onClose={() => setOpen(undefined)}>
          <CancelForm {...form} onSend={(v) => act.mutate({ path: "cancel", body: v })} />
        </Dialog>
      )}
    </section>
  );
}

/** Asked for, not shown: each look is written into the order's timeline. */
function Shopper({ id }: { id: string }) {
  const look = useAction(() => api<Contact>(`orders/${id}/contact`));
  const c = look.data;
  return (
    <section aria-labelledby="shopper">
      <h2 id="shopper">Who ordered</h2>
      {c === undefined ? (
        <>
          <p className="quiet">Looking is recorded with your name.</p>
          <Button busy={look.isPending} onClick={() => look.mutate(undefined)}>
            Show
          </Button>
        </>
      ) : c.erased ? (
        <p>This was erased at the customer's request.</p>
      ) : (
        <address>
          {c.contact.name}
          <br />
          {c.contact.email}
          {c.contact.phone !== undefined && (
            <>
              <br />
              {c.contact.phone}
            </>
          )}
          {Object.values(c.contact.address ?? {})
            .filter((v) => v !== "")
            .map((v, i) => (
              <span key={i} className="block-line">
                {v}
              </span>
            ))}
        </address>
      )}
      <ActionError error={look.error} />
    </section>
  );
}

function Tickets({ number }: { number: string }) {
  const merchant = useMerchant();
  const q = useQuery({
    queryKey: ["tickets-of", merchant.id, number],
    // Finding is a POST: what is looked for stays out of access logs.
    queryFn: ({ signal }) => api<{ items: TicketRow[] }>(`merchants/${merchant.id}/tickets/search`, { method: "POST", reads: true, body: { order_number: number }, signal }),
    staleTime: 30_000,
  });
  return (
    <section aria-labelledby="tickets">
      <h2 id="tickets">Tickets about it</h2>
      {q.isPending && <Loading what="tickets" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data?.items.length === 0 && <p className="quiet">None.</p>}
      {q.data !== undefined && q.data.items.length > 0 && (
        <ul className="plain-list">
          {q.data.items.map((t) => (
            <li key={t.id}>
              <Link to={`../tickets/${t.id}`}>{t.subject}</Link> <span className="quiet">{ticketStatus(t.status)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
