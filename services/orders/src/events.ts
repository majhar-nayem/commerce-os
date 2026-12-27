// What orders says to other services, always written to the outbox in the transaction that made it true:
// facts on orders.v1 and commands to payments. No event carries personal data.
import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import * as E from "@commerceos/contracts/orders/v1/events";
import * as P from "@commerceos/contracts/payments/v1/commands";
import { appendOutbox, auditRow, envelope, type AuditEntry, type Meta, type Producer, type Tx } from "@commerceos/runtime";
import type { Actor } from "./model.js";
import type { Order, Refund, Return } from "./store.js";

export const ORDERS: Producer = { source: "orders", topic: "orders.v1" };
export const PAYMENT_COMMANDS: Producer = { source: "orders", topic: "payments.commands.v1" };

/** What one request or message carries into everything it causes. */
export interface Trace {
  tenantID: string;
  correlationID: string;
  causationID: string;
}

const meta = (t: Trace, merchantID: string): Meta => ({ tenantID: t.tenantID, merchantID, correlationID: t.correlationID, causationID: t.causationID });

async function emit<D extends DescMessage>(tx: Tx, t: Trace, merchantID: string, orderID: string, type: string, schema: D, data: MessageInitShape<D>): Promise<void> {
  await appendOutbox(tx, [envelope(ORDERS, meta(t, merchantID), orderID, `commerceos.orders.${type}.v1`, schema, data)]);
}

export function orderMessage(o: Order): MessageInitShape<typeof E.OrderSchema> {
  return {
    orderId: o.id,
    orderNumber: o.order_number,
    merchantId: o.merchant_id,
    checkoutId: o.checkout_id,
    customerId: o.customer_id ?? "",
    currency: o.currency,
    quoteId: o.quote_id,
    taxInclusive: o.tax_inclusive,
    subtotalMinor: o.subtotal_minor,
    discountMinor: o.discount_minor,
    shippingMinor: o.shipping_minor,
    shippingTaxMinor: o.shipping_tax_minor,
    taxMinor: o.tax_minor,
    totalMinor: o.total_minor,
    orderStatus: o.order_status,
    paymentStatus: o.payment_status,
    fulfilmentStatus: o.fulfilment_status,
    lines: o.lines.map((l) => ({
      lineNo: l.line_no,
      variantId: l.variant_id,
      sku: l.sku,
      title: l.title,
      quantity: l.quantity,
      unitPriceMinor: l.unit_price_minor,
      subtotalMinor: l.subtotal_minor,
      discountMinor: l.discount_minor,
      taxMinor: l.tax_minor,
      totalMinor: l.total_minor,
      fulfilledQuantity: l.fulfilled_qty,
      cancelledQuantity: l.cancelled_qty,
      returnedQuantity: l.returned_qty,
    })),
    tenders: o.tenders.map((t) => ({
      tenderIndex: t.tender_index,
      kind: t.kind,
      paymentIntentId: t.payment_intent_id ?? "",
      storedValueAccountId: t.stored_value_account_id ?? "",
      amountMinor: t.amount_minor,
      authorisedMinor: t.authorised_minor,
      capturedMinor: t.captured_minor,
      refundedMinor: t.refunded_minor,
      voided: t.voided,
    })),
    reservationId: o.reservation_id,
    placedAt: timestampFromDate(o.placed_at),
    version: o.version,
    fulfilmentMethod: o.fulfilment_method ?? "",
  };
}

const returnMessage = (r: Return): MessageInitShape<typeof E.ReturnSchema> => ({
  returnId: r.id,
  orderId: r.order_id,
  status: r.status,
  method: r.method,
  resolution: r.resolution ?? "",
  lines: r.lines.map((l) => ({ lineNo: l.line_no, quantity: l.quantity, receivedQuantity: l.received_qty, restock: l.restock ?? false })),
  version: r.version,
});

const refundMessage = (r: Refund, currency: string): MessageInitShape<typeof E.OrderRefundSchema> => ({
  refundId: r.id,
  orderId: r.order_id,
  source: r.source,
  returnId: r.return_id ?? "",
  destination: r.destination,
  amountMinor: r.amount_minor,
  currency,
  status: r.status,
  requiresApproval: r.requires_approval,
  allocations: r.allocations.map((a) => ({
    allocationId: a.id,
    tenderIndex: a.tender_index,
    amountMinor: a.amount_minor,
    status: a.status,
    failureCode: a.failure_code ?? "",
  })),
  idempotencyKey: r.idempotency_key,
});

export const orderPlaced = (tx: Tx, t: Trace, o: Order) => emit(tx, t, o.merchant_id, o.id, "order.placed", E.OrderPlacedSchema, { order: orderMessage(o) });
export const orderUpdated = (tx: Tx, t: Trace, o: Order) => emit(tx, t, o.merchant_id, o.id, "order.updated", E.OrderUpdatedSchema, { order: orderMessage(o) });
export const orderCancelled = (tx: Tx, t: Trace, o: Order, reasonCode: string) =>
  emit(tx, t, o.merchant_id, o.id, "order.cancelled", E.OrderCancelledSchema, { order: orderMessage(o), reasonCode });
export const cancellationRefused = (tx: Tx, t: Trace, o: Order, reasonCode: string) =>
  emit(tx, t, o.merchant_id, o.id, "cancellation.refused", E.CancellationRefusedSchema, { orderId: o.id, reasonCode });
export const orderCompleted = (tx: Tx, t: Trace, o: Order) => emit(tx, t, o.merchant_id, o.id, "order.completed", E.OrderCompletedSchema, { order: orderMessage(o) });

const RETURNS = {
  requested: E.ReturnRequestedSchema,
  approved: E.ReturnApprovedSchema,
  rejected: E.ReturnRejectedSchema,
  received: E.ReturnReceivedSchema,
  closed: E.ReturnClosedSchema,
} as const;

export const returnEvent = (tx: Tx, t: Trace, merchantID: string, what: keyof typeof RETURNS, r: Return) =>
  emit(tx, t, merchantID, r.order_id, `return.${what}`, RETURNS[what], { returnRequest: returnMessage(r) });

export type RefundEvent = "requested" | "approved" | "rejected" | "completed" | "failed";

export async function refundEvent(tx: Tx, t: Trace, o: Order, what: RefundEvent, r: Refund, by = ""): Promise<void> {
  const refund = refundMessage(r, o.currency);
  const type = `refund.${what}`;
  switch (what) {
    case "requested":
      return emit(tx, t, o.merchant_id, o.id, type, E.OrderRefundRequestedSchema, { refund });
    case "approved":
      return emit(tx, t, o.merchant_id, o.id, type, E.OrderRefundApprovedSchema, { refund, approvedBy: by });
    case "rejected":
      return emit(tx, t, o.merchant_id, o.id, type, E.OrderRefundRejectedSchema, { refund, rejectedBy: by });
    case "completed":
      return emit(tx, t, o.merchant_id, o.id, type, E.OrderRefundCompletedSchema, { refund });
    case "failed":
      return emit(tx, t, o.merchant_id, o.id, type, E.OrderRefundFailedSchema, { refund });
  }
}

export const storeCreditIssued = (tx: Tx, t: Trace, o: Order, r: Refund) =>
  emit(tx, t, o.merchant_id, o.id, "store_credit.issued", E.StoreCreditIssuedSchema, {
    orderId: o.id,
    refundId: r.id,
    customerId: o.customer_id ?? "",
    amountMinor: r.amount_minor,
    currency: o.currency,
  });

export const commandRefused = (tx: Tx, t: Trace, merchantID: string, c: { id: string; type: string; orderID: string; sourceID: string }, reasonCode: string) =>
  emit(tx, t, merchantID, c.orderID, "command.refused", E.CommandRefusedSchema, {
    commandId: c.id,
    commandType: c.type,
    orderId: c.orderID,
    reasonCode,
    sourceId: c.sourceID,
  });

// ---------------------------------------------------------------------------- audit (WF-15)

/** One entry for what a member of staff did, in its transaction; a shopper's own act leaves none. Never what anybody typed. */
export async function audit(tx: Tx, t: Trace, merchantID: string, by: Actor, e: AuditEntry): Promise<void> {
  if (by.audit !== undefined) {
    await appendOutbox(tx, [auditRow(ORDERS.source, meta(t, merchantID), by.audit, { ...e, details: { ...e.details, ...by.via } })]);
  }
}

export const auditRefund = (tx: Tx, t: Trace, o: Order, by: Actor, what: "requested" | "approved" | "rejected" | "retried", r: Refund, more: Record<string, unknown> = {}) =>
  audit(tx, t, o.merchant_id, by, {
    action: `refund.${what}`,
    subjectType: "refund",
    subjectID: r.id,
    details: { order_id: o.id, amount_minor: r.amount_minor, currency: o.currency, requires_approval: r.requires_approval, source: r.source, destination: r.destination, ...more },
  });

export const auditReturn = (tx: Tx, t: Trace, o: Order, by: Actor, what: "requested" | "approved" | "rejected" | "received" | "inspected" | "settled", returnID: string, more: Record<string, unknown> = {}) =>
  audit(tx, t, o.merchant_id, by, { action: `return.${what}`, subjectType: "return", subjectID: returnID, details: { order_id: o.id, ...more } });

/** A return's lines, at most 100 of them. */
export const auditLines = (lines: readonly object[]) => ({ line_count: lines.length, lines: lines.slice(0, 100) });

// ---------------------------------------------------------------------------- commands to payments
// Keyed by the payment, so payments sees one payment's commands in the order orders decided them.

const command = async <D extends DescMessage>(tx: Tx, t: Trace, o: Order, intentID: string, type: string, schema: D, data: MessageInitShape<D>): Promise<void> =>
  appendOutbox(tx, [envelope(PAYMENT_COMMANDS, meta(t, o.merchant_id), intentID, `commerceos.payments.command.${type}.v1`, schema, data)]);

export const requestRefund = (tx: Tx, t: Trace, o: Order, intentID: string, r: { allocationID: string; attempt: number; amount: bigint; reasonCode: string }) =>
  command(tx, t, o, intentID, "request_refund", P.RequestRefundSchema, {
    paymentIntentId: intentID,
    sourceId: r.allocationID,
    attempt: r.attempt,
    amountMinor: r.amount,
    currency: o.currency,
    reasonCode: r.reasonCode,
    orderId: o.id,
  });

export const capture = (tx: Tx, t: Trace, o: Order, intentID: string, c: { shipmentID: string; attempt: number; amount: bigint; final: boolean }) =>
  command(tx, t, o, intentID, "capture", P.CaptureSchema, {
    paymentIntentId: intentID,
    sourceId: c.shipmentID,
    attempt: c.attempt,
    amountMinor: c.amount,
    currency: o.currency,
    final: c.final,
    orderId: o.id,
  });

export const voidPayment = (tx: Tx, t: Trace, o: Order, intentID: string, reasonCode: string) =>
  command(tx, t, o, intentID, "void", P.VoidPaymentSchema, { paymentIntentId: intentID, reasonCode, orderId: o.id });
