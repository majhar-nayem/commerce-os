// Actions from a ticket (SUP-2, WF-37): a refund, a return or a cancellation is asked of orders, as a
// command that names the signed-in person. Orders decides whether it is allowed, who must approve it and
// what it does; support shows what orders.v1 then says. Nothing here moves money, and no amount is stored.
//
//   requested           the command is on its way
//   pending_approval    orders holds the refund for a second person (INV-O-5)
//   processing          orders is carrying it out
//   done, failed, rejected, refused   the end; a failed refund may be retried in orders and still be done
import { appendOutbox, type Tx } from "@commerceos/runtime";
import { v7 as uuidv7 } from "uuid";
import { requireUser } from "./access.js";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { actorOf, SYSTEM, unprocessable, type Principal } from "./model.js";
import type { ActionRequest } from "./schemas.js";
import { setStatus, step } from "./tickets.js";
import { change, link, lockFinal, lockTicket, note, requireLive, type Ticket } from "./store.js";

export type ActionStatus = "requested" | "pending_approval" | "processing" | "done" | "failed" | "rejected" | "refused";

export interface Action {
  id: string;
  ticket_id: string;
  merchant_id: string;
  kind: "refund" | "return" | "cancel";
  goodwill: boolean;
  order_id: string;
  requested_by: string;
  status: ActionStatus;
  reason_code: string | null;
  ref_id: string | null;
  requested_at: Date;
  updated_at: Date;
}

const ACTION = `id::text, ticket_id::text, merchant_id::text, kind, goodwill, order_id::text, requested_by::text, status, reason_code, ref_id::text, requested_at, updated_at`;

export async function actionsOf(tx: Tx, ticketIDs: readonly string[]): Promise<Action[]> {
  return (await tx.query<Action>(`SELECT ${ACTION} FROM ticket_actions WHERE ticket_id = ANY($1::uuid[]) ORDER BY id`, [ticketIDs])).rows;
}

/** Sends the command for the signed-in person. The order must be linked to the ticket first. */
export async function requestAction(tx: Tx, tr: Trace, p: Principal, t: Ticket, r: ActionRequest): Promise<Action> {
  requireUser(p);
  requireLive(t);
  const linked = await tx.query(`SELECT 1 FROM ticket_links WHERE ticket_id = $1::uuid AND kind = 'order' AND ref_id = $2::uuid AND unlinked_at IS NULL`, [t.id, r.order_id]);
  if (linked.rowCount === 0) {
    throw unprocessable("order_not_linked", "link the order to the ticket first");
  }
  const id = uuidv7();
  // Free text would travel in an event. Whoever approves or inspects finds the story on the ticket.
  const reason = `Support ticket ${t.number}: ${r.reason_code}`;
  const base = { orderID: r.order_id, by: p.id };
  const command =
    r.kind === "refund"
      ? events.requestOrderRefund(tr, t.merchant_id, { ...base, sourceID: id, amount: r.amount_minor, currency: r.currency, goodwill: r.goodwill, reason })
      : r.kind === "return"
        ? events.createReturn(tr, t.merchant_id, { ...base, lines: r.lines, method: r.method, reason })
        : events.cancelOrder(tr, t.merchant_id, { ...base, reasonCode: r.reason_code });
  const res = await tx.query<Action>(
    `INSERT INTO ticket_actions (tenant_id, id, ticket_id, merchant_id, kind, goodwill, order_id, command_id, requested_by)
     VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7::uuid, $8::uuid) RETURNING ${ACTION}`,
    [id, t.id, t.merchant_id, r.kind, r.kind === "refund" && r.goodwill, r.order_id, command.id, p.id],
  );
  await appendOutbox(tx, [command]);
  await change(tx, t.id);
  await note(tx, tr, t, "action_requested", actorOf(p), { action_id: id, kind: r.kind, order_id: r.order_id, reason_code: r.reason_code });
  return res.rows[0] as Action;
}

// ---------------------------------------------------------------------------- what orders answered

/** Where each status may go (ticket_action_transitions). A late or repeated answer changes nothing. */
const NEXT: Record<ActionStatus, readonly ActionStatus[]> = {
  requested: ["refused", "pending_approval", "processing", "done", "failed", "rejected"],
  pending_approval: ["processing", "rejected", "done", "failed"],
  processing: ["done", "failed", "rejected", "refused"],
  failed: ["processing", "done"],
  done: [],
  rejected: [],
  refused: [],
};

export interface Answer {
  status: ActionStatus;
  refID?: string;
  reasonCode?: string;
}

/**
 * Applies one answer to an action, under its ticket's lock. A refund under way puts an open ticket on hold,
 * and the ticket opens again once nothing is outstanding, unless a person had put it on hold.
 */
async function apply(tx: Tx, tr: Trace, found: Pick<Action, "id" | "ticket_id">, a: Answer): Promise<void> {
  let t = await lockTicket(tx, found.ticket_id);
  const action = (await tx.query<Action>(`SELECT ${ACTION} FROM ticket_actions WHERE id = $1::uuid`, [found.id])).rows[0];
  if (t === undefined || action === undefined || !NEXT[action.status].includes(a.status)) {
    return;
  }
  await tx.query(`UPDATE ticket_actions SET status = $2, ref_id = coalesce(ref_id, $3::uuid), reason_code = $4 WHERE id = $1::uuid`, [
    action.id,
    a.status,
    a.refID ?? null,
    a.reasonCode ?? null,
  ]);
  if (a.refID !== undefined && action.ref_id === null) {
    const kind = action.kind === "refund" ? "order_refund" : "return";
    t = await link(tx, tr, t, kind, a.refID, action.requested_by, SYSTEM);
    if (t.merged_into_id !== null) {
      await link(tx, tr, await lockFinal(tx, t.id), kind, a.refID, action.requested_by, SYSTEM); // where the work goes on
    }
  }
  t = await change(tx, t.id);
  await note(tx, tr, t, "action_updated", SYSTEM, { action_id: action.id, kind: action.kind, status: a.status, ...(a.reasonCode === undefined ? {} : { reason_code: a.reasonCode }) });
  if (action.kind !== "refund") {
    return;
  }
  const waiting = a.status === "pending_approval" || a.status === "processing";
  if (waiting && (t.status === "open" || t.status === "new")) {
    await setStatus(tx, tr, t, "on_hold", SYSTEM, { by: "refund" });
  } else if (!waiting && t.status === "on_hold") {
    const other = await tx.query(`SELECT 1 FROM ticket_actions WHERE ticket_id = $1::uuid AND kind = 'refund' AND status IN ('requested', 'pending_approval', 'processing')`, [t.id]);
    const held = await tx.query<{ by: string | null }>(
      `SELECT payload ->> 'by' AS by FROM ticket_events WHERE ticket_id = $1::uuid AND kind = 'status_changed' AND payload ->> 'to' = 'on_hold' ORDER BY seq DESC LIMIT 1`,
      [t.id],
    );
    if (other.rowCount === 0 && held.rows[0]?.by === "refund") {
      await step(tx, tr, t, "open", SYSTEM, { by: "refund_settled" });
    }
  }
}

/** An answer to a refund, which names the action as its source. The order must be the one that was asked about. */
export async function answerRefund(tx: Tx, tr: Trace, merchantID: string, r: { sourceID: string; orderID: string }, a: Answer): Promise<void> {
  const res = await tx.query<Action>(`SELECT ${ACTION} FROM ticket_actions WHERE id = $1::uuid AND kind = 'refund' AND order_id = $2::uuid AND merchant_id = $3::uuid`, [
    r.sourceID,
    r.orderID,
    merchantID,
  ]);
  if (res.rows[0] !== undefined) {
    await apply(tx, tr, res.rows[0], a);
  }
}

/** An answer that names the command: a refusal, or the return it created. */
export async function answerCommand(tx: Tx, tr: Trace, merchantID: string, c: { commandID: string; orderID: string }, a: Answer, kind?: Action["kind"]): Promise<void> {
  const res = await tx.query<Action>(`SELECT ${ACTION} FROM ticket_actions WHERE command_id = $1::uuid AND order_id = $2::uuid AND merchant_id = $3::uuid`, [
    c.commandID,
    c.orderID,
    merchantID,
  ]);
  const found = res.rows[0];
  if (found !== undefined && (kind === undefined || found.kind === kind)) {
    await apply(tx, tr, found, a);
  }
}

/** The order was cancelled, is being cancelled or will not be. It has only one cancellation, so every ticket that asked for it follows. */
export async function orderCancelling(tx: Tx, tr: Trace, merchantID: string, orderID: string, answer: Answer): Promise<void> {
  const res = await tx.query<Action>(
    `SELECT ${ACTION} FROM ticket_actions WHERE order_id = $1::uuid AND merchant_id = $2::uuid AND kind = 'cancel' AND status IN ('requested', 'processing') ORDER BY ticket_id, id`,
    [orderID, merchantID],
  );
  for (const a of res.rows) {
    await apply(tx, tr, a, answer);
  }
}
