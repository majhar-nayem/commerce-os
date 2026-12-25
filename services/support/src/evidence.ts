// The evidence panel (SUP-1, WF-36): what the owning services say right now about the records linked to a
// ticket. It is a query, never a copy: nothing here is stored, cached or logged, and no amount is computed.
//
// Every step stands alone. One that cannot be read says so, with the time it was tried, and the others are
// still shown:
//
//   ok              read just now; `data` is the owner's answer
//   not_found       the owner shows no such record: it may not have heard of it yet, or not show it to this person
//   unavailable     the owner did not answer: nothing is known
//   not_connected   this deployment has no connection to the owner
import { asPrincipal } from "./access.js";
import type { CallContext, Outcome } from "./clients/http.js";
import type { Order } from "./clients/services.js";
import { notFound, type Deps, type Principal } from "./model.js";
import { family, linksOf, loadTicket } from "./store.js";

/** More links than this are listed, not read: one panel must not flood the other services. */
const MAX_READS = 10;

export interface Step {
  step: "order" | "payment" | "payment_activity" | "shipments" | "exception" | "reconciliation";
  source: "orders" | "payments" | "fulfilment" | "exceptions" | "recon";
  ref_id: string | null;
  status: "ok" | "not_found" | "unavailable" | "not_connected";
  read_at: string;
  data: unknown;
}

async function read(step: Step["step"], source: Step["source"], refID: string, call: (() => Promise<Outcome<unknown>>) | undefined): Promise<Step> {
  const out = call === undefined ? undefined : await call();
  return {
    step,
    source,
    ref_id: refID,
    status: out === undefined ? "not_connected" : out.kind === "ok" ? "ok" : out.kind === "missing" ? "not_found" : "unavailable",
    read_at: new Date().toISOString(),
    data: out?.kind === "ok" ? out.body : null,
  };
}

export async function evidence(d: Deps, p: Principal, ticketID: string): Promise<unknown> {
  const found = await asPrincipal(
    d.pool,
    p,
    async (tx) => {
      const t = await loadTicket(tx, ticketID);
      if (t === undefined) {
        throw notFound("ticket");
      }
      const links = await linksOf(tx, await family(tx, t.id));
      // The customer's own orders, for linking: numbers and dates only.
      const orders =
        t.customer_id === null
          ? []
          : (
              await tx.query(
                `SELECT order_id::text, order_number, order_status, placed_at FROM order_refs
                  WHERE merchant_id = $1::uuid AND customer_id = $2::uuid ORDER BY placed_at DESC LIMIT 10`,
                [t.merchant_id, t.customer_id],
              )
            ).rows;
      return { t, links, orders };
    },
    { snapshot: true },
  );
  const { t, links, orders } = found;
  const ctx: CallContext = { tenantID: p.tenantID, merchantID: t.merchant_id, correlationID: p.correlationID, principal: p };
  const of = (kind: string) => [...new Set(links.filter((l) => l.kind === kind).map((l) => l.ref_id))];
  const { svc } = d;

  const payment = async (id: string): Promise<Step[]> =>
    Promise.all([read("payment", "payments", id, () => svc.payments.get(ctx, id)), read("payment_activity", "payments", id, () => svc.payments.activity(ctx, id))]);
  const orderIDs = of("order");
  const fromOrders = await Promise.all(
    orderIDs.slice(0, MAX_READS).map(async (id) => {
      const fulfilment = svc.fulfilment;
      const [order, shipments] = await Promise.all([
        read("order", "orders", id, () => svc.orders.get(ctx, id)),
        read("shipments", "fulfilment", id, fulfilment === undefined ? undefined : () => fulfilment.shipments(ctx, id)),
      ]);
      const intents = ((order.data as Order | null)?.tenders ?? []).flatMap((x) => (x.payment_intent_id === null ? [] : [x.payment_intent_id]));
      return { intents, steps: [order, ...(await Promise.all(intents.slice(0, MAX_READS).map(payment))).flat(), shipments] };
    }),
  );
  const seen = new Set(fromOrders.flatMap((x) => x.intents));
  const alone = of("payment_intent").filter((id) => !seen.has(id));
  const exceptions = of("exception");
  const more = await Promise.all([
    ...alone.slice(0, MAX_READS).map(payment),
    ...exceptions.slice(0, MAX_READS).map(async (id) => {
      const x = svc.exceptions;
      return [await read("exception", "exceptions", id, x === undefined ? undefined : () => x.get(ctx, id))];
    }),
  ]);
  return {
    ticket_id: t.id,
    merchant_id: t.merchant_id,
    links: links.map((l) => ({ kind: l.kind, ref_id: l.ref_id })),
    steps: [
      ...fromOrders.flatMap((x) => x.steps),
      ...more.flat(),
      // The payout and the bank deposit that carried the money: recon and ingestion have no read for support [OPEN].
      { step: "reconciliation", source: "recon", ref_id: null, status: "not_connected", read_at: new Date().toISOString(), data: null } satisfies Step,
    ],
    truncated: orderIDs.length > MAX_READS || alone.length > MAX_READS || exceptions.length > MAX_READS,
    customer_orders: orders,
  };
}
