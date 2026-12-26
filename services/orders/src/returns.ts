// Returns (saga S6): requested by the shopper or staff, approved, received, inspected, settled, closed. No
// money moves before somebody has checked the goods. Settling makes one refund (to the tenders or as store
// credit); the return closes when that refund and every restock have been observed, and goes back to
// inspected if the refund was refused or declined, so staff can decide again.
import type { Tx } from "@commerceos/runtime";
import { authorize, MANAGERS, RECEIVERS } from "./access.js";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { conflict, notFound, staff, unprocessable, type Actor, type Principal } from "./model.js";
import { createRefund, refundable, sum, unsettled } from "./refunds.js";
import type { CreateReturn, Inspect, Receive, Settle } from "./schemas.js";
import { announce, capturesOf, loadRefund, loadReturn, lockOrder, mustLoad, note, queueTask, refundsOf, returnsOf, SYSTEM, type Line, type Order, type Refund, type Return } from "./store.js";

/** When the return window of a shipped order closes. */
export const windowEnds = (o: Order, windowMs: number): Date | null => (o.last_shipped_at === null ? null : new Date(o.last_shipped_at.getTime() + windowMs));

/** Units of a line a return holds: what was asked back until it arrives, then what did arrive. */
export function unitsOf(r: Pick<Return, "status" | "lines">, lineNo: number): number {
  const l = r.lines.find((x) => x.line_no === lineNo);
  if (l === undefined || r.status === "rejected") {
    return 0;
  }
  return r.status === "requested" || r.status === "approved" || r.status === "in_transit" ? l.quantity : l.received_qty;
}

/** Opens a return on a locked order. */
export async function createReturn(tx: Tx, t: Trace, o: Order, actor: Actor, b: CreateReturn, windowMs: number): Promise<Return> {
  if (o.order_status !== "placed" || !o.lines.some((l) => l.fulfilled_qty > 0)) {
    throw conflict("not_returnable", "only shipped items of an open order can be returned", { status: o.order_status });
  }
  const ends = windowEnds(o, windowMs);
  if (ends !== null && ends.getTime() <= Date.now()) {
    throw conflict("return_window_closed", "the return window has closed");
  }
  const live = await returnsOf(tx, o.id);
  for (const l of b.lines) {
    const line = o.lines.find((x) => x.line_no === l.line_no);
    const asked = live.reduce((a, r) => a + unitsOf(r, l.line_no), 0);
    if (line === undefined || asked + l.quantity > line.fulfilled_qty) {
      throw conflict("exceeds_shipped", `line ${l.line_no} does not have ${l.quantity} shipped unit(s) left to return (INV-O-3)`);
    }
  }
  const res = await tx.query<{ id: string }>(
    `INSERT INTO return_requests (tenant_id, order_id, method, reason, requested_by) VALUES (app_current_tenant(), $1::uuid, $2, $3, $4) RETURNING id::text`,
    [o.id, b.method, b.reason, actor.label],
  );
  const id = res.rows[0]?.id ?? "";
  await tx.query(
    `INSERT INTO return_lines (tenant_id, return_id, order_id, line_no, quantity)
     SELECT app_current_tenant(), $1::uuid, $2::uuid, l, q FROM unnest($3::int[], $4::int[]) AS x (l, q)`,
    [id, o.id, b.lines.map((l) => l.line_no), b.lines.map((l) => l.quantity)],
  );
  const r = await mustReturn(tx, id);
  await note(tx, o.id, "return_requested", actor, { return_id: id, lines: b.lines });
  await events.returnEvent(tx, t, o.merchant_id, "requested", r);
  await events.auditReturn(tx, t, o, actor, "requested", id, { method: r.method, ...events.auditLines(b.lines) });
  return r;
}

async function mustReturn(tx: Tx, id: string): Promise<Return> {
  const r = await loadReturn(tx, id);
  if (r === undefined) {
    throw new Error(`return ${id} is referenced but not found`);
  }
  return r;
}

/** Locks the return's order, then loads both; the return must be in one of `want`. */
async function step(tx: Tx, p: Principal, returnID: string, need: readonly string[], want: Return["status"][]): Promise<{ o: Order; r: Return }> {
  const found = await loadReturn(tx, returnID);
  const o = found === undefined ? undefined : await lockOrder(tx, found.order_id);
  if (o === undefined) {
    throw notFound("return");
  }
  await authorize(tx, p, o.merchant_id, need, "return");
  const r = await mustReturn(tx, returnID);
  if (!want.includes(r.status)) {
    throw conflict("wrong_status", `the return is ${r.status}, not ${want.join(" or ")}`, { status: r.status });
  }
  return { o, r };
}

export async function approveReturn(tx: Tx, t: Trace, p: Principal, returnID: string): Promise<Return> {
  const { o, r } = await step(tx, p, returnID, MANAGERS, ["requested"]);
  await tx.query(`UPDATE return_requests SET status = 'approved' WHERE id = $1::uuid`, [r.id]);
  const now = await mustReturn(tx, r.id);
  await note(tx, o.id, "return_approved", staff(p), { return_id: r.id });
  await events.returnEvent(tx, t, o.merchant_id, "approved", now);
  await events.auditReturn(tx, t, o, staff(p), "approved", r.id);
  return now;
}

/** Says no to a return, or ends an approved one whose goods never came. */
export async function rejectReturn(tx: Tx, t: Trace, p: Principal, returnID: string, reason: string): Promise<Return> {
  const { o, r } = await step(tx, p, returnID, MANAGERS, ["requested", "approved", "in_transit"]);
  await tx.query(`UPDATE return_requests SET status = 'rejected', rejection_reason = $2 WHERE id = $1::uuid`, [r.id, reason]);
  const now = await mustReturn(tx, r.id);
  await note(tx, o.id, "return_rejected", staff(p), { return_id: r.id });
  await events.returnEvent(tx, t, o.merchant_id, "rejected", now);
  await events.auditReturn(tx, t, o, staff(p), "rejected", r.id, { previous_status: r.status });
  return now;
}

/** What actually arrived; a line not named did not. */
export async function receiveReturn(tx: Tx, t: Trace, p: Principal, returnID: string, b: Receive): Promise<Return> {
  const { o, r } = await step(tx, p, returnID, RECEIVERS, ["approved", "in_transit"]);
  for (const l of b.lines) {
    const line = r.lines.find((x) => x.line_no === l.line_no);
    if (line === undefined || l.quantity > line.quantity) {
      throw unprocessable("exceeds_return", `line ${l.line_no} is not in this return for ${l.quantity} unit(s)`);
    }
  }
  const got = b.lines.filter((l) => l.quantity > 0);
  const args = [r.id, got.map((l) => l.line_no), got.map((l) => l.quantity)];
  await tx.query(
    `UPDATE return_lines rl SET received_qty = x.q FROM unnest($2::int[], $3::int[]) AS x (l, q) WHERE rl.return_id = $1::uuid AND rl.line_no = x.l`,
    args,
  );
  await tx.query(
    `UPDATE order_lines ol SET returned_qty = ol.returned_qty + x.q FROM unnest($2::int[], $3::int[]) AS x (l, q)
      WHERE ol.order_id = $1::uuid AND ol.line_no = x.l`,
    [o.id, args[1], args[2]],
  );
  await tx.query(`UPDATE return_requests SET status = 'received' WHERE id = $1::uuid`, [r.id]);
  const now = await mustReturn(tx, r.id);
  await note(tx, o.id, "return_received", staff(p), { return_id: r.id, lines: got });
  await events.returnEvent(tx, t, o.merchant_id, "received", now);
  await events.auditReturn(tx, t, o, staff(p), "received", r.id, events.auditLines(got));
  await announce(tx, t, o.id);
  return now;
}

/** Decides which received units go back on the shelf, and sends them there. */
export async function inspectReturn(tx: Tx, t: Trace, p: Principal, returnID: string, b: Inspect): Promise<Return> {
  const { o, r } = await step(tx, p, returnID, RECEIVERS, ["received"]);
  const received = r.lines.filter((l) => l.received_qty > 0);
  if (b.lines.length !== received.length || !received.every((l) => b.lines.some((x) => x.line_no === l.line_no))) {
    throw unprocessable("inspect_every_line", "decide for every line that arrived, and only those");
  }
  await tx.query(
    `UPDATE return_lines rl SET restock = x.r FROM unnest($2::int[], $3::boolean[]) AS x (l, r) WHERE rl.return_id = $1::uuid AND rl.line_no = x.l`,
    [r.id, b.lines.map((l) => l.line_no), b.lines.map((l) => l.restock)],
  );
  await tx.query(`UPDATE return_requests SET status = 'inspected' WHERE id = $1::uuid`, [r.id]);
  await note(tx, o.id, "return_inspected", staff(p), { return_id: r.id, lines: b.lines });
  await events.auditReturn(tx, t, o, staff(p), "inspected", r.id, events.auditLines(b.lines));
  for (const l of b.lines) {
    if (l.restock) {
      await queueTask(tx, t, o.id, "restock", `${r.id}:${l.line_no}`);
    }
  }
  return mustReturn(tx, r.id);
}

/**
 * What the returned units cost. Units are valued cumulatively along the line, after the ones already
 * settled, so returning a line in pieces, in any order, gives back exactly what it cost.
 */
export function unitsValue(line: Pick<Line, "total_minor" | "quantity">, before: number, units: number): bigint {
  const v = (n: number) => (line.total_minor * BigInt(n)) / BigInt(line.quantity);
  return v(before + units) - v(before);
}

/** What each line of this return is worth now, never more than the line cost less what was itemised. */
async function worth(tx: Tx, o: Order, r: Return): Promise<{ line_no: number; amount: bigint }[]> {
  const itemised = await tx.query<{ line_no: number; amount: bigint }>(
    `SELECT rl.line_no, sum(rl.amount_minor)::bigint AS amount FROM order_refund_lines rl
       JOIN order_refunds f ON f.tenant_id = rl.tenant_id AND f.id = rl.refund_id
      WHERE rl.order_id = $1::uuid AND f.status <> 'rejected'
        AND NOT (f.status = 'failed' AND NOT EXISTS (
              SELECT 1 FROM order_refund_allocations a WHERE a.tenant_id = f.tenant_id AND a.refund_id = f.id AND a.status = 'succeeded'))
      GROUP BY rl.line_no`,
    [o.id],
  );
  const settled = (await returnsOf(tx, o.id)).filter((x) => x.id !== r.id && (x.status === "settling" || x.status === "closed"));
  const out: { line_no: number; amount: bigint }[] = [];
  for (const l of r.lines) {
    const line = o.lines.find((x) => x.line_no === l.line_no);
    if (line === undefined || l.received_qty === 0) {
      continue;
    }
    const before = settled.reduce((a, x) => a + unitsOf(x, l.line_no), 0);
    const value = unitsValue(line, before, l.received_qty);
    const left = line.total_minor - (itemised.rows.find((x) => x.line_no === l.line_no)?.amount ?? 0n);
    out.push({ line_no: l.line_no, amount: value < left ? value : left });
  }
  return out.filter((x) => x.amount > 0n);
}

/** Gives the money back, or store credit. */
export async function settleReturn(tx: Tx, t: Trace, p: Principal, returnID: string, b: Settle): Promise<{ return: Return; refund: Refund | null }> {
  const { o, r } = await step(tx, p, returnID, MANAGERS, ["inspected"]);
  if (b.resolution === "exchange") {
    throw unprocessable("not_available", "exchanges are not available yet: refund the return and place a new order");
  }
  if (b.resolution === "store_credit" && o.customer_id === null) {
    throw unprocessable("no_customer", "a guest has no account to hold store credit");
  }
  const captures = await capturesOf(tx, o.id);
  if (captures.some((c) => c.status === "requested")) {
    throw conflict("capture_pending", "a capture for this order has no answer yet");
  }
  const lines = await worth(tx, o, r);
  const value = sum(lines.map((l) => l.amount));
  const refunds = await refundsOf(tx, o.id);
  const left = sum(refundable(o.tenders, refunds).values());
  const max = value < left ? value : left;
  if (b.amount_minor !== undefined && b.amount_minor > max) {
    throw unprocessable("exceeds_returned", `the returned units are worth at most ${max}`, { max_minor: max.toString() });
  }
  // Closing gives back nothing more, ever. So where the full amount is in doubt, a person names it: when a
  // parcel was never paid for (these goods may be the unpaid ones), or another refund holds the money but
  // may still be rejected or declined.
  if (b.amount_minor === undefined && captures.some((c) => c.status === "failed")) {
    throw conflict("amount_required", "a parcel of this order was not paid for: say how much to give back", { max_minor: max.toString() });
  }
  if (b.amount_minor === undefined && left < value && unsettled(refunds) > 0n) {
    throw conflict("amount_required", "another refund of this order is not finished: wait for it, or say how much to give back", { max_minor: max.toString() });
  }
  const amount = b.amount_minor ?? max;
  await tx.query(`UPDATE return_requests SET status = 'settling', resolution = $2 WHERE id = $1::uuid`, [r.id, b.resolution]);
  await note(tx, o.id, "return_settling", staff(p), { return_id: r.id, resolution: b.resolution, amount_minor: amount });
  let refund: Refund | null = null;
  if (amount > 0n) {
    let rest = amount;
    const itemised = lines.flatMap((l) => {
      const take = l.amount < rest ? l.amount : rest;
      rest -= take;
      return take > 0n ? [{ line_no: l.line_no, amount: take }] : [];
    });
    refund = await createRefund(tx, t, o, {
      key: `return:${r.id}:${refunds.filter((x) => x.return_id === r.id).length + 1}`,
      source: "return",
      returnID: r.id,
      destination: b.resolution === "store_credit" ? "store_credit" : "tender",
      amount,
      reason: `return ${r.id}`,
      actor: staff(p),
      lines: itemised,
    });
  }
  await events.auditReturn(tx, t, o, staff(p), "settled", r.id, {
    resolution: b.resolution,
    amount_minor: amount,
    currency: o.currency,
    refund_id: refund?.id ?? null,
    requires_approval: refund?.requires_approval ?? false,
  });
  await closeIfDone(tx, t, r.id); // free goods, or goods already refunded: nothing more to give back
  return { return: await mustReturn(tx, r.id), refund: refund === null ? null : ((await loadRefund(tx, refund.id)) ?? refund) };
}

/** Closes a settling return once its refund and restocks are done, on a locked order. */
export async function closeIfDone(tx: Tx, t: Trace, returnID: string): Promise<void> {
  const r = await mustReturn(tx, returnID);
  if (r.status !== "settling") {
    return;
  }
  const open = await tx.query(
    `SELECT 1 FROM order_refunds f WHERE f.return_id = $1::uuid AND f.status IN ('pending_approval', 'approved', 'processing')
     UNION ALL
     SELECT 1 FROM order_refund_allocations a JOIN order_refunds f ON f.tenant_id = a.tenant_id AND f.id = a.refund_id
      WHERE f.return_id = $1::uuid AND f.status = 'failed' AND a.status = 'succeeded'
     UNION ALL
     SELECT 1 FROM order_tasks k WHERE k.kind = 'restock' AND k.ref = ANY($2::text[]) AND k.done_at IS NULL
     LIMIT 1`,
    [r.id, r.lines.map((l) => `${r.id}:${l.line_no}`)],
  );
  if (open.rowCount !== 0) {
    return;
  }
  await tx.query(`UPDATE return_requests SET status = 'closed' WHERE id = $1::uuid`, [r.id]);
  const o = await mustLoad(tx, r.order_id);
  await note(tx, o.id, "return_closed", SYSTEM, { return_id: r.id });
  await events.returnEvent(tx, t, o.merchant_id, "closed", await mustReturn(tx, r.id));
}

/** The return's refund ended. One that moved nothing sends the return back for another decision. */
export async function afterReturnRefund(tx: Tx, t: Trace, refund: Refund): Promise<void> {
  if (refund.return_id === null) {
    return;
  }
  const nothingMoved = refund.status === "rejected" || (refund.status === "failed" && !refund.allocations.some((a) => a.status === "succeeded"));
  if (nothingMoved) {
    await tx.query(`UPDATE return_requests SET status = 'inspected' WHERE id = $1::uuid AND status = 'settling'`, [refund.return_id]);
    return;
  }
  await closeIfDone(tx, t, refund.return_id);
}
