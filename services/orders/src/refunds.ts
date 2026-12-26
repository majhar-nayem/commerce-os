// Order refunds. A refund is one business decision, split over the tenders that paid (M9.9): the card first,
// then gift cards from the last one used. The database decides whether a second person must approve it
// (INV-O-5) and re-checks at commit that no tender or line gives back more than it took (INV-O-3).
//
// Each part (allocation) moves money once: its ID is the key payments and pricing know it by, and a new
// attempt follows only a definite decline (S3). Card parts are commands to payments; gift cards and store
// credit are tasks that call pricing (worker.ts).
import type { Tx } from "@commerceos/runtime";
import { APPROVERS, authorize, REFUNDERS } from "./access.js";
import { settleCancellation } from "./cancellation.js";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { ApiError, conflict, forbidden, notFound, staff, unprocessable, type Actor, type Principal } from "./model.js";
import { afterReturnRefund } from "./returns.js";
import { loadRefund, lockOrder, mustLoad, note, queueTask, refundsOf, SYSTEM, type Allocation, type Order, type Refund, type Tender } from "./store.js";

/**
 * What each tender can still give back: captured, less what refunds already claim. Money returned outside
 * CommerceOS (a refund made at the provider) shows up in refunded_minor without a refund here, and counts.
 */
export function refundable(tenders: readonly Tender[], refunds: readonly Refund[]): Map<number, bigint> {
  const out = new Map<number, bigint>();
  for (const t of tenders) {
    let returned = 0n; // reached this tender
    let claimed = 0n; // in flight, or given as store credit instead
    for (const r of refunds) {
      for (const a of r.status === "rejected" ? [] : r.allocations) {
        if (a.tender_index !== t.tender_index || a.status === "failed") {
          continue;
        }
        if (a.status === "succeeded" && r.destination === "tender") {
          returned += a.amount_minor;
        } else {
          claimed += a.amount_minor;
        }
      }
    }
    const left = t.captured_minor - (t.refunded_minor > returned ? t.refunded_minor : returned) - claimed;
    out.set(t.tender_index, left > 0n ? left : 0n);
  }
  return out;
}

/** What refunds that are not over yet hold: it comes back if they are rejected or declined. */
export const unsettled = (refunds: readonly Refund[]): bigint =>
  sum(refunds.filter((r) => r.status !== "rejected").flatMap((r) => r.allocations.map((a) => (a.status === "pending" || a.status === "requested" ? a.amount_minor : 0n))));

export const sum = (xs: Iterable<bigint>): bigint => [...xs].reduce((a, b) => a + b, 0n);

/** Splits an amount over the tenders (M9.9); undefined when they cannot cover it. */
export function allocate(tenders: readonly Tender[], left: ReadonlyMap<number, bigint>, amount: bigint): { tender_index: number; amount: bigint }[] | undefined {
  const order = [...tenders].sort((a, b) => (a.kind === b.kind ? b.tender_index - a.tender_index : a.kind === "provider" ? -1 : 1));
  const out: { tender_index: number; amount: bigint }[] = [];
  let need = amount;
  for (const t of order) {
    const can = left.get(t.tender_index) ?? 0n;
    const take = can < need ? can : need;
    if (take > 0n) {
      out.push({ tender_index: t.tender_index, amount: take });
      need -= take;
    }
  }
  return need === 0n ? out : undefined;
}

export interface NewRefund {
  /** One refund per business decision. */
  key: string;
  source: Refund["source"];
  returnID?: string;
  destination?: Refund["destination"];
  amount: bigint;
  reason: string;
  actor: Actor;
  /** Which lines it is for, when it is for goods. */
  lines?: { line_no: number; amount: bigint }[];
}

/** Records the decision on a locked order and, unless it needs approval, sends the money. */
export async function createRefund(tx: Tx, t: Trace, o: Order, n: NewRefund): Promise<Refund> {
  const prior = await tx.query<{ id: string; order_id: string; amount_minor: bigint }>(
    `SELECT id::text, order_id::text, amount_minor FROM order_refunds WHERE idempotency_key = $1`,
    [n.key],
  );
  const same = prior.rows[0];
  if (same !== undefined) {
    if (same.order_id !== o.id || same.amount_minor !== n.amount) {
      throw conflict("refund_already_decided", "this decision already made a different refund");
    }
    return mustRefund(tx, same.id);
  }
  const left = refundable(o.tenders, await refundsOf(tx, o.id));
  const parts = allocate(o.tenders, left, n.amount);
  if (parts === undefined) {
    const max = sum(left.values());
    throw unprocessable("exceeds_refundable", `only ${max} can still be refunded (INV-O-3)`, { refundable_minor: max.toString() });
  }
  const res = await tx.query<{ id: string }>(
    `INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, return_id, destination, amount_minor, reason, requested_by)
     VALUES (app_current_tenant(), $1::uuid, $2, $3, $4::uuid, $5, $6, $7, $8::uuid) RETURNING id::text`,
    [o.id, n.key, n.source, n.returnID ?? null, n.destination ?? "tender", n.amount, n.reason, n.actor.id],
  );
  const id = res.rows[0]?.id ?? "";
  await tx.query(
    `INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
     SELECT app_current_tenant(), $1::uuid, $2::uuid, i, a FROM unnest($3::int[], $4::bigint[]) AS x (i, a)`,
    [id, o.id, parts.map((p) => p.tender_index), parts.map((p) => p.amount)],
  );
  if (n.lines !== undefined && n.lines.length > 0) {
    await tx.query(
      `INSERT INTO order_refund_lines (tenant_id, refund_id, order_id, line_no, amount_minor)
       SELECT app_current_tenant(), $1::uuid, $2::uuid, l, a FROM unnest($3::int[], $4::bigint[]) AS x (l, a)`,
      [id, o.id, n.lines.map((l) => l.line_no), n.lines.map((l) => l.amount)],
    );
  }
  const refund = await mustRefund(tx, id);
  await note(tx, o.id, "refund_requested", n.actor, { refund_id: id, source: n.source, amount_minor: n.amount, requires_approval: refund.requires_approval });
  await events.refundEvent(tx, t, o, "requested", refund);
  if (n.source !== "return") {
    await events.auditRefund(tx, t, o, n.actor, "requested", refund); // a return's refund is in the entry of its settling
  }
  return refund.status === "approved" ? send(tx, t, o, refund) : refund;
}

async function mustRefund(tx: Tx, id: string): Promise<Refund> {
  const r = await loadRefund(tx, id);
  if (r === undefined) {
    throw new Error(`refund ${id} is referenced but not found`);
  }
  return r;
}

/** Asks for every part that has not moved yet: all of them the first time, the declined ones on a retry. */
async function send(tx: Tx, t: Trace, o: Order, r: Refund): Promise<Refund> {
  await tx.query(`UPDATE order_refunds SET status = 'processing' WHERE id = $1::uuid`, [r.id]);
  for (const a of r.allocations) {
    if (a.status !== "pending" && a.status !== "failed") {
      continue;
    }
    const res = await tx.query<{ attempt: number }>(
      `UPDATE order_refund_allocations SET status = 'requested', failure_code = NULL, outcome_unknown_at = NULL WHERE id = $1::uuid RETURNING attempt`,
      [a.id],
    );
    const attempt = res.rows[0]?.attempt ?? 1;
    const tender = o.tenders.find((x) => x.tender_index === a.tender_index);
    if (r.destination === "store_credit") {
      await queueTask(tx, t, o.id, "store_credit", a.id);
    } else if (tender?.payment_intent_id != null) {
      await events.requestRefund(tx, t, o, tender.payment_intent_id, { allocationID: a.id, attempt, amount: a.amount_minor, reasonCode: r.source });
    } else {
      await queueTask(tx, t, o.id, "refund_credit", a.id);
    }
  }
  return mustRefund(tx, r.id);
}

// ---------------------------------------------------------------------------- people

/** Locks the refund's order, then loads both; 404 for a principal with no role over the merchant. */
async function forPrincipal(tx: Tx, p: Principal, refundID: string, need: readonly string[]): Promise<{ o: Order; r: Refund }> {
  const found = await loadRefund(tx, refundID);
  const o = found === undefined ? undefined : await lockOrder(tx, found.order_id);
  if (o === undefined) {
    throw notFound("refund");
  }
  await authorize(tx, p, o.merchant_id, need, "refund");
  return { o, r: await mustRefund(tx, refundID) };
}

const wrongState = (r: Refund, want: string) => conflict("wrong_status", `the refund is ${r.status}, not ${want}`, { status: r.status });

/** A second person says yes (INV-O-5), and the money goes. */
export async function approveRefund(tx: Tx, t: Trace, p: Principal, refundID: string): Promise<Refund> {
  const { o, r } = await forPrincipal(tx, p, refundID, APPROVERS);
  if (r.status !== "pending_approval") {
    throw wrongState(r, "pending_approval");
  }
  if (r.requested_by === p.id) {
    throw new ApiError(403, "four_eyes", "whoever asked for a refund cannot approve it (INV-O-5)");
  }
  await tx.query(`UPDATE order_refunds SET status = 'approved', approved_by = $2::uuid WHERE id = $1::uuid`, [r.id, p.id]);
  const approved = await mustRefund(tx, r.id);
  await note(tx, o.id, "refund_approved", staff(p), { refund_id: r.id });
  await events.refundEvent(tx, t, o, "approved", approved, p.id);
  await events.auditRefund(tx, t, o, staff(p), "approved", approved, { requested_by: r.requested_by });
  return send(tx, t, o, approved);
}

/** No money moves. A cancelled order's own money is owed, so its refund can only be approved. */
export async function rejectRefund(tx: Tx, t: Trace, p: Principal, refundID: string, reason: string): Promise<Refund> {
  const { o, r } = await forPrincipal(tx, p, refundID, APPROVERS);
  if (r.status !== "pending_approval") {
    throw wrongState(r, "pending_approval");
  }
  if (r.source === "cancellation") {
    throw conflict("cancellation_refund", "the order is being cancelled: its money must go back");
  }
  await tx.query(`UPDATE order_refunds SET status = 'rejected' WHERE id = $1::uuid`, [r.id]);
  const rejected = await mustRefund(tx, r.id);
  await note(tx, o.id, "refund_rejected", staff(p), { refund_id: r.id, reason });
  await events.refundEvent(tx, t, o, "rejected", rejected, p.id);
  await events.auditRefund(tx, t, o, staff(p), "rejected", rejected, { requested_by: r.requested_by });
  await followUp(tx, t, o.id, rejected);
  return mustRefund(tx, r.id);
}

/** Asks again for the parts that were definitely declined. */
export async function retryRefund(tx: Tx, t: Trace, p: Principal, refundID: string): Promise<Refund> {
  const { o, r } = await forPrincipal(tx, p, refundID, REFUNDERS);
  if (r.status !== "failed") {
    throw wrongState(r, "failed");
  }
  if (r.source === "return" && !r.allocations.some((a) => a.status === "succeeded")) {
    throw conflict("settle_again", "nothing was refunded, so the return went back to inspected: settle it again");
  }
  const left = refundable(o.tenders, await refundsOf(tx, o.id));
  for (const a of r.allocations) {
    if (a.status === "failed" && (left.get(a.tender_index) ?? 0n) < a.amount_minor) {
      throw unprocessable("exceeds_refundable", "other refunds have claimed this money since (INV-O-3)");
    }
  }
  await note(tx, o.id, "refund_retried", staff(p), { refund_id: r.id });
  await events.auditRefund(tx, t, o, staff(p), "retried", r, { retried_minor: sum(r.allocations.filter((a) => a.status === "failed").map((a) => a.amount_minor)) });
  return send(tx, t, o, r);
}

export async function requestRefund(tx: Tx, t: Trace, p: Principal, orderID: string, key: string, b: { amount_minor: bigint; currency: string; goodwill: boolean; reason: string }): Promise<Refund> {
  const o = await lockOrder(tx, orderID);
  if (o === undefined) {
    throw notFound("order");
  }
  await authorize(tx, p, o.merchant_id, REFUNDERS, "order");
  return refundByDecision(tx, t, o, staff(p), { key, source: b.goodwill ? "goodwill" : "support", amount: b.amount_minor, currency: b.currency, reason: b.reason });
}

/** A refund a person or another service asked for, on a locked order. */
export async function refundByDecision(
  tx: Tx,
  t: Trace,
  o: Order,
  actor: Actor,
  n: { key: string; source: "support" | "goodwill" | "exception"; amount: bigint; currency: string; reason: string },
): Promise<Refund> {
  if (n.currency !== o.currency) {
    throw unprocessable("currency_mismatch", `the order was paid in ${o.currency}`);
  }
  if (o.order_status === "cancellation_pending") {
    throw conflict("order_cancelling", "the order is being cancelled, which returns all of its money");
  }
  return createRefund(tx, t, o, { key: n.key, source: n.source, amount: n.amount, reason: n.reason, actor });
}

export function requireUser(p: Principal): void {
  if (p.type !== "user") {
    throw forbidden("a person decides this: API keys and agents may only read");
  }
}

// ---------------------------------------------------------------------------- outcomes

export type AllocationOutcome = { kind: "succeeded"; paymentRefundID?: string } | { kind: "failed"; code: string } | { kind: "unknown" };

export interface AllocationRow extends Allocation {
  refund_id: string;
  order_id: string;
}

export async function findAllocation(tx: Tx, id: string): Promise<AllocationRow | undefined> {
  const res = await tx.query<AllocationRow>(
    `SELECT id::text, refund_id::text, order_id::text, tender_index, amount_minor, status, attempt, failure_code, outcome_unknown_at
       FROM order_refund_allocations WHERE id = $1::uuid`,
    [id],
  );
  return res.rows[0];
}

/**
 * Applies what happened to one part, on a locked order. False when it answers an attempt that is no longer
 * the current one, or was already answered: a late or repeated message changes nothing.
 */
export async function settleAllocation(tx: Tx, t: Trace, a: AllocationRow, attempt: number, out: AllocationOutcome): Promise<boolean> {
  const now = await findAllocation(tx, a.id); // re-read under the order's lock
  if (now === undefined || now.status !== "requested" || now.attempt !== attempt) {
    return false;
  }
  if (out.kind === "unknown") {
    await tx.query(`UPDATE order_refund_allocations SET outcome_unknown_at = coalesce(outcome_unknown_at, now()) WHERE id = $1::uuid`, [a.id]);
    return true;
  }
  await tx.query(
    `UPDATE order_refund_allocations SET status = $2, failure_code = $3, payment_refund_id = coalesce($4::uuid, payment_refund_id), outcome_unknown_at = NULL
      WHERE id = $1::uuid`,
    [a.id, out.kind, out.kind === "failed" ? out.code.slice(0, 100) : null, out.kind === "succeeded" ? (out.paymentRefundID ?? null) : null],
  );
  const r = await mustRefund(tx, a.refund_id);
  if (r.allocations.some((x) => x.status === "pending" || x.status === "requested")) {
    return true;
  }
  const failed = r.allocations.some((x) => x.status === "failed");
  await tx.query(`UPDATE order_refunds SET status = $2 WHERE id = $1::uuid`, [r.id, failed ? "failed" : "succeeded"]);
  const done = await mustRefund(tx, r.id);
  const o = await mustLoad(tx, r.order_id);
  await note(tx, o.id, failed ? "refund_failed" : "refund_completed", SYSTEM, { refund_id: r.id });
  await events.refundEvent(tx, t, o, failed ? "failed" : "completed", done);
  if (!failed && done.destination === "store_credit") {
    await events.storeCreditIssued(tx, t, o, done);
  }
  await followUp(tx, t, o.id, done);
  return true;
}

/** What was waiting for this refund: its return, or the order's cancellation. */
async function followUp(tx: Tx, t: Trace, orderID: string, r: Refund): Promise<void> {
  if (r.return_id !== null) {
    await afterReturnRefund(tx, t, r);
  }
  await settleCancellation(tx, t, orderID);
}
