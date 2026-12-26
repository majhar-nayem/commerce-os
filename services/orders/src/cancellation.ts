// Cancellation (saga S5), allowed until the first unit ships (INV-O-4):
//
//   requested   written down; a task asks inventory to let the stock go. Inventory is the arbiter of a race
//               with a parcel: if anything shipped it refuses, and the order stays as it was (refused)
//   settling    the stock is free and the order is cancellation_pending: the authorisation is voided and
//               captured money refunded to the tenders that paid
//   done        nothing is held any more, which the database checks: the order is cancelled
//
// Settling runs again after every payment or refund fact, so the steps may finish in any order.
import type { Tx } from "@commerceos/runtime";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { conflict, type Actor } from "./model.js";
import { createRefund, refundable, sum } from "./refunds.js";
import { mustLoad, note, queueTask, refundsOf, SYSTEM, type Order } from "./store.js";

export interface Cancellation {
  order_id: string;
  status: "requested" | "refused" | "settling" | "done";
  reason_code: string;
  requested_by: string;
  actor: string;
  refusal_code: string | null;
  requested_at: Date;
  finished_at: Date | null;
}

export async function loadCancellation(tx: Tx, orderID: string): Promise<Cancellation | undefined> {
  const res = await tx.query<Cancellation>(
    `SELECT order_id::text, status, reason_code, requested_by::text, actor, refusal_code, requested_at, finished_at
       FROM order_cancellations WHERE order_id = $1::uuid`,
    [orderID],
  );
  return res.rows[0];
}

const fulfilled = (o: Order) => o.lines.some((l) => l.fulfilled_qty > 0);

/** Starts cancelling a locked order; asking again returns what is already under way. */
export async function requestCancellation(tx: Tx, t: Trace, o: Order, actor: Actor, reasonCode: string): Promise<Cancellation> {
  const prior = await loadCancellation(tx, o.id);
  if (prior !== undefined && prior.status !== "refused") {
    return prior;
  }
  if (prior !== undefined || fulfilled(o)) {
    throw conflict("already_shipped", "something has shipped: the order can no longer be cancelled, only returned (INV-O-4)");
  }
  if (o.order_status !== "placed") {
    throw conflict("wrong_status", `the order is ${o.order_status}`, { status: o.order_status });
  }
  await tx.query(
    `INSERT INTO order_cancellations (tenant_id, order_id, reason_code, requested_by, actor) VALUES (app_current_tenant(), $1::uuid, $2, $3::uuid, $4)`,
    [o.id, reasonCode, actor.id, actor.label],
  );
  await note(tx, o.id, "cancellation_requested", actor, { reason_code: reasonCode });
  await events.audit(tx, t, o.merchant_id, actor, {
    action: "order.cancellation_requested",
    subjectType: "order",
    subjectID: o.id,
    details: { total_minor: o.total_minor, currency: o.currency },
  });
  await queueTask(tx, t, o.id, "release_stock", o.id);
  const c = await loadCancellation(tx, o.id);
  if (c === undefined) {
    throw new Error(`cancellation of order ${o.id} was not written`);
  }
  return c;
}

/** Inventory's answer, on a locked order. */
export async function stockAnswered(tx: Tx, t: Trace, o: Order, out: "released" | "already_shipped"): Promise<void> {
  const c = await loadCancellation(tx, o.id);
  if (c === undefined || c.status !== "requested") {
    return;
  }
  if (out === "already_shipped" || fulfilled(o)) {
    await tx.query(`UPDATE order_cancellations SET status = 'refused', refusal_code = 'already_shipped', finished_at = now() WHERE order_id = $1::uuid`, [o.id]);
    await note(tx, o.id, "cancellation_refused", SYSTEM, { code: "already_shipped" });
    await events.cancellationRefused(tx, t, o, "already_shipped");
    return;
  }
  await tx.query(`UPDATE order_cancellations SET status = 'settling' WHERE order_id = $1::uuid`, [o.id]);
  await tx.query(`UPDATE orders SET order_status = 'cancellation_pending' WHERE id = $1::uuid`, [o.id]);
  const pending = await mustLoad(tx, o.id);
  await events.orderUpdated(tx, t, pending);
  for (const x of pending.tenders) {
    if (x.payment_intent_id !== null && !x.voided && x.captured_minor < x.amount_minor) {
      await events.voidPayment(tx, t, pending, x.payment_intent_id, "order_cancelled");
    }
  }
  await settleCancellation(tx, t, o.id);
}

/** Takes the cancellation as far as the facts allow; safe to call after anything that moves money. */
export async function settleCancellation(tx: Tx, t: Trace, orderID: string): Promise<void> {
  const c = await loadCancellation(tx, orderID);
  if (c === undefined || c.status !== "settling") {
    return;
  }
  const o = await mustLoad(tx, orderID);
  const held = sum(o.tenders.map((x) => (x.voided ? x.captured_minor : x.authorised_minor) - x.refunded_minor));
  if (held <= 0n) {
    await tx.query(`UPDATE orders SET order_status = 'cancelled' WHERE id = $1::uuid`, [orderID]);
    await tx.query(`UPDATE order_cancellations SET status = 'done', finished_at = now() WHERE order_id = $1::uuid`, [orderID]);
    await note(tx, orderID, "cancelled", SYSTEM, { reason_code: c.reason_code });
    await events.orderCancelled(tx, t, await mustLoad(tx, orderID), c.reason_code);
    return;
  }
  const refunds = await refundsOf(tx, orderID);
  const mine = refunds.filter((r) => r.source === "cancellation");
  if (mine.some((r) => r.status === "failed")) {
    return; // declined: a person retries that refund, and its success comes back here
  }
  const owed = sum(refundable(o.tenders, refunds).values());
  if (owed > 0n) {
    // More than one only when a capture landed after the first was made.
    await createRefund(tx, t, o, {
      key: `cancellation:${orderID}:${mine.length + 1}`,
      source: "cancellation",
      amount: owed,
      reason: `order cancelled: ${c.reason_code}`,
      actor: { id: c.requested_by, label: c.actor },
    });
  }
}
