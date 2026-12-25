// What support says to other services, always written to the outbox in the transaction that made it true:
// facts on support.tickets.v1, commands to orders, and audit entries. None carries a subject, a body, an
// address or any other personal data.
import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import * as O from "@commerceos/contracts/orders/v1/commands";
import { AuditRecordedSchema } from "@commerceos/contracts/platform/v1/events";
import * as E from "@commerceos/contracts/support/v1/events";
import { appendOutbox, envelope, type Meta, type OutboxRow, type Producer, type Tx } from "@commerceos/runtime";
import type { Actor } from "./model.js";
import type { Clock } from "./sla.js";
import type { Ticket } from "./store.js";

export const SUPPORT: Producer = { source: "support", topic: "support.tickets.v1" };
export const ORDER_COMMANDS: Producer = { source: "support", topic: "orders.commands.v1" };
export const AUDIT: Producer = { source: "support", topic: "platform.audit.v1" };

/** What one request or message carries into everything it causes. */
export interface Trace {
  tenantID: string;
  correlationID: string;
  causationID: string;
}

const meta = (t: Trace, merchantID: string): Meta => ({ tenantID: t.tenantID, merchantID, correlationID: t.correlationID, causationID: t.causationID });
const at = (d: Date | null) => (d === null ? {} : { v: timestampFromDate(d) });

function ticketMessage(t: Ticket): MessageInitShape<typeof E.TicketSchema> {
  const first = at(t.first_responded_at).v;
  const solved = at(t.solved_at).v;
  const closed = at(t.closed_at).v;
  return {
    ticketId: t.id,
    number: t.number,
    channel: t.channel,
    status: t.status,
    priority: t.priority,
    customerId: t.customer_id ?? "",
    assigneeUserId: t.assignee_user_id ?? "",
    mergedIntoId: t.merged_into_id ?? "",
    createdAt: timestampFromDate(t.created_at),
    ...(first === undefined ? {} : { firstRespondedAt: first }),
    ...(solved === undefined ? {} : { solvedAt: solved }),
    ...(closed === undefined ? {} : { closedAt: closed }),
    version: t.version,
  };
}

async function emit<D extends DescMessage>(tx: Tx, tr: Trace, t: Ticket, type: string, schema: D, data: MessageInitShape<D>): Promise<void> {
  await appendOutbox(tx, [envelope(SUPPORT, meta(tr, t.merchant_id), t.id, `commerceos.support.${type}.v1`, schema, data)]);
}

export const ticketCreated = (tx: Tx, tr: Trace, t: Ticket) => emit(tx, tr, t, "ticket.created", E.TicketCreatedSchema, { ticket: ticketMessage(t) });

export const messageAdded = (tx: Tx, tr: Trace, t: Ticket, m: { id: string; direction: string; aiDrafted: boolean }) =>
  emit(tx, tr, t, "ticket.message_added", E.TicketMessageAddedSchema, { ticket: ticketMessage(t), messageId: m.id, direction: m.direction, aiDrafted: m.aiDrafted });

/** Every status change; the one to solved has its own type. */
export const statusChanged = (tx: Tx, tr: Trace, t: Ticket, from: string) =>
  t.status === "solved"
    ? emit(tx, tr, t, "ticket.solved", E.TicketSolvedSchema, { ticket: ticketMessage(t) })
    : emit(tx, tr, t, "ticket.status_changed", E.TicketStatusChangedSchema, { ticket: ticketMessage(t), fromStatus: from });

/** Priority, tags or language changed: the ticket travels whole, from the status it is still in. */
export const ticketChanged = (tx: Tx, tr: Trace, t: Ticket) => emit(tx, tr, t, "ticket.status_changed", E.TicketStatusChangedSchema, { ticket: ticketMessage(t), fromStatus: t.status });

export const ticketAssigned = (tx: Tx, tr: Trace, t: Ticket) => emit(tx, tr, t, "ticket.assigned", E.TicketAssignedSchema, { ticket: ticketMessage(t) });

export const ticketLinked = (tx: Tx, tr: Trace, t: Ticket, l: { kind: string; refID: string; linked: boolean }) =>
  emit(tx, tr, t, "ticket.linked", E.TicketLinkedSchema, { ticket: ticketMessage(t), kind: l.kind, refId: l.refID, linked: l.linked });

const clockMessage = (c: Clock): MessageInitShape<typeof E.SlaClockSchema> => ({
  clockId: c.id,
  metric: c.metric,
  targetMinutes: c.target_minutes,
  startedAt: timestampFromDate(c.started_at),
  dueAt: timestampFromDate(c.due_at),
  ...(c.breached_at === null ? {} : { breachedAt: timestampFromDate(c.breached_at) }),
});

export const slaWarning = (tx: Tx, tr: Trace, t: Ticket, c: Clock) => emit(tx, tr, t, "sla.warning", E.SlaWarningSchema, { ticket: ticketMessage(t), clock: clockMessage(c) });
export const slaBreached = (tx: Tx, tr: Trace, t: Ticket, c: Clock) => emit(tx, tr, t, "sla.breached", E.SlaBreachedSchema, { ticket: ticketMessage(t), clock: clockMessage(c) });
export const csatReceived = (tx: Tx, tr: Trace, t: Ticket, score: number) => emit(tx, tr, t, "csat.received", E.CsatReceivedSchema, { ticket: ticketMessage(t), score });

// ---------------------------------------------------------------------------- commands to orders (SUP-2)
// Built first and sent second: the action's row holds the command's ID, by which orders' answer comes back.

const command = <D extends DescMessage>(tr: Trace, merchantID: string, orderID: string, type: string, schema: D, data: MessageInitShape<D>): OutboxRow =>
  envelope(ORDER_COMMANDS, meta(tr, merchantID), orderID, `commerceos.orders.command.${type}.v1`, schema, data);

export const cancelOrder = (tr: Trace, merchantID: string, c: { orderID: string; by: string; reasonCode: string }): OutboxRow =>
  command(tr, merchantID, c.orderID, "cancel_order", O.CancelOrderSchema, { orderId: c.orderID, requestedBy: c.by, reasonCode: c.reasonCode });

export const createReturn = (
  tr: Trace,
  merchantID: string,
  c: { orderID: string; by: string; lines: readonly { line_no: number; quantity: number }[]; method: string; reason: string },
): OutboxRow =>
  command(tr, merchantID, c.orderID, "create_return", O.CreateReturnSchema, {
    orderId: c.orderID,
    requestedBy: c.by,
    lines: c.lines.map((l) => ({ lineNo: l.line_no, quantity: l.quantity })),
    method: c.method,
    reason: c.reason,
  });

export const requestOrderRefund = (
  tr: Trace,
  merchantID: string,
  c: { orderID: string; by: string; sourceID: string; amount: bigint; currency: string; goodwill: boolean; reason: string },
): OutboxRow =>
  command(tr, merchantID, c.orderID, "request_order_refund", O.RequestOrderRefundSchema, {
    orderId: c.orderID,
    requestedBy: c.by,
    sourceId: c.sourceID,
    amountMinor: c.amount,
    currency: c.currency,
    goodwill: c.goodwill,
    reason: c.reason,
  });

// ---------------------------------------------------------------------------- audit (WF-15)

/** One audit entry for what a person or an API key did. `details` holds identifiers and codes only. */
export async function audit(
  tx: Tx,
  tr: Trace,
  merchantID: string | null,
  actor: Actor,
  a: { action: string; subjectType: string; subjectID: string; details?: Record<string, unknown> },
): Promise<void> {
  await appendOutbox(tx, [
    envelope(AUDIT, meta(tr, merchantID ?? ""), a.subjectID, "commerceos.platform.audit.recorded.v1", AuditRecordedSchema, {
      actorType: actor.type,
      actorId: actor.id,
      action: `support.${a.action}`,
      subjectType: a.subjectType,
      subjectId: a.subjectID,
      requestId: tr.causationID,
      clientIp: "",
      detailsJson: JSON.stringify(a.details ?? {}, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
    }),
  ]);
}
