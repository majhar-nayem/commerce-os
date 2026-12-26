// Loading and locking. Every change to an order, its returns or its refunds first locks the order row
// (§8.15), so all of one order's decisions take turns and each sees the last one's result.
import type { Tx } from "@commerceos/runtime";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { toJSON, type Actor } from "./model.js";

export interface Line {
  line_no: number;
  variant_id: string;
  sku: string;
  title: string;
  quantity: number;
  unit_price_minor: bigint;
  subtotal_minor: bigint;
  discount_minor: bigint;
  tax_minor: bigint;
  total_minor: bigint;
  fulfilled_qty: number;
  cancelled_qty: number;
  returned_qty: number;
}

export interface Tender {
  tender_index: number;
  kind: "provider" | "stored_value";
  payment_intent_id: string | null;
  stored_value_account_id: string | null;
  amount_minor: bigint;
  authorised_minor: bigint;
  captured_minor: bigint;
  refunded_minor: bigint;
  voided: boolean;
}

export interface Order {
  id: string;
  merchant_id: string;
  checkout_id: string;
  order_number: string;
  customer_id: string | null;
  currency: string;
  quote_id: string;
  tax_inclusive: boolean;
  subtotal_minor: bigint;
  discount_minor: bigint;
  shipping_minor: bigint;
  shipping_tax_minor: bigint;
  tax_minor: bigint;
  total_minor: bigint;
  order_status: "placed" | "cancellation_pending" | "cancelled" | "completed";
  payment_status: string;
  fulfilment_status: string;
  placed_at: Date;
  cancelled_at: Date | null;
  completed_at: Date | null;
  last_shipped_at: Date | null;
  version: bigint;
  /** What the shopper chose; null when checkout did not say. */
  fulfilment_method: "ship" | "pickup" | null;
  reservation_id: string;
  lines: Line[];
  tenders: Tender[];
}

const ORDER = `o.id::text, o.merchant_id::text, o.checkout_id::text, o.order_number, o.customer_id::text, o.currency, o.quote_id::text,
  o.tax_inclusive, o.subtotal_minor, o.discount_minor, o.shipping_minor, o.shipping_tax_minor, o.tax_minor, o.total_minor,
  o.order_status, o.payment_status, o.fulfilment_status, o.placed_at, o.cancelled_at, o.completed_at, o.last_shipped_at, o.version, o.fulfilment_method`;

/** The order as this transaction sees it; undefined when the tenant has no such order. */
export async function loadOrder(tx: Tx, id: string): Promise<Order | undefined> {
  const o = await tx.query<Omit<Order, "lines" | "tenders">>(
    `SELECT ${ORDER}, d.reservation_id::text
       FROM orders o JOIN order_details d ON d.tenant_id = o.tenant_id AND d.order_id = o.id
      WHERE o.id = $1::uuid`,
    [id],
  );
  const row = o.rows[0];
  if (row === undefined) {
    return undefined;
  }
  const lines = await tx.query<Line>(
    `SELECT line_no, variant_id::text, sku, title, quantity, unit_price_minor, subtotal_minor, discount_minor, tax_minor, total_minor,
            fulfilled_qty, cancelled_qty, returned_qty
       FROM order_lines WHERE order_id = $1::uuid ORDER BY line_no`,
    [id],
  );
  const tenders = await tx.query<Tender>(
    `SELECT tender_index, kind, payment_intent_id::text, stored_value_account_id::text, amount_minor, authorised_minor, captured_minor,
            refunded_minor, voided
       FROM order_tenders WHERE order_id = $1::uuid ORDER BY tender_index`,
    [id],
  );
  return { ...row, lines: lines.rows, tenders: tenders.rows };
}

/** Locks the order until the transaction ends, then loads it. */
export async function lockOrder(tx: Tx, id: string): Promise<Order | undefined> {
  const res = await tx.query(`SELECT 1 FROM orders WHERE id = $1::uuid FOR NO KEY UPDATE`, [id]);
  return res.rowCount === 0 ? undefined : loadOrder(tx, id);
}

/** Loads an order that must exist, because something that references it does. */
export async function mustLoad(tx: Tx, id: string): Promise<Order> {
  const o = await loadOrder(tx, id);
  if (o === undefined) {
    throw new Error(`order ${id} is referenced but not found`);
  }
  return o;
}

/**
 * Publishes the order as it now is, at a new version. The version moves even when only a tender or line
 * changed, so a consumer that keeps the highest version always ends with the latest state.
 */
export async function announce(tx: Tx, t: Trace, orderID: string): Promise<Order> {
  await tx.query(`UPDATE orders SET updated_at = now() WHERE id = $1::uuid`, [orderID]);
  const o = await mustLoad(tx, orderID);
  await events.orderUpdated(tx, t, o);
  return o;
}

export const SYSTEM: Pick<Actor, "label"> = { label: "system" };

/** Adds to the order's timeline. The payload never holds personal data. */
export async function note(tx: Tx, orderID: string, kind: string, actor: Pick<Actor, "label">, payload: Record<string, unknown> = {}): Promise<void> {
  await tx.query(`INSERT INTO order_events (tenant_id, order_id, kind, actor, payload) VALUES (app_current_tenant(), $1::uuid, $2, $3, $4::jsonb)`, [
    orderID,
    kind,
    actor.label,
    toJSON(payload),
  ]);
}

// ---------------------------------------------------------------------------- refunds

export interface Allocation {
  id: string;
  tender_index: number;
  amount_minor: bigint;
  status: "pending" | "requested" | "succeeded" | "failed";
  attempt: number;
  failure_code: string | null;
  outcome_unknown_at: Date | null;
}

export interface Refund {
  id: string;
  order_id: string;
  idempotency_key: string;
  source: "return" | "cancellation" | "support" | "goodwill" | "exception";
  return_id: string | null;
  destination: "tender" | "store_credit";
  amount_minor: bigint;
  reason: string;
  requested_by: string;
  requires_approval: boolean;
  approved_by: string | null;
  status: "pending_approval" | "approved" | "rejected" | "processing" | "succeeded" | "failed";
  created_at: Date;
  allocations: Allocation[];
}

const REFUND = `r.id::text, r.order_id::text, r.idempotency_key, r.source, r.return_id::text, r.destination, r.amount_minor, r.reason,
  r.requested_by::text, r.requires_approval, r.approved_by::text, r.status, r.created_at`;

async function withAllocations<R extends Omit<Refund, "allocations">>(tx: Tx, rows: R[]): Promise<(R & Pick<Refund, "allocations">)[]> {
  if (rows.length === 0) {
    return [];
  }
  const a = await tx.query<Allocation & { refund_id: string }>(
    `SELECT refund_id::text, id::text, tender_index, amount_minor, status, attempt, failure_code, outcome_unknown_at
       FROM order_refund_allocations WHERE refund_id = ANY($1::uuid[]) ORDER BY refund_id, tender_index`,
    [rows.map((r) => r.id)],
  );
  return rows.map((r) => ({ ...r, allocations: a.rows.filter((x) => x.refund_id === r.id).map(({ refund_id: _, ...rest }) => rest) }));
}

export async function refundsOf(tx: Tx, orderID: string): Promise<Refund[]> {
  const res = await tx.query<Omit<Refund, "allocations">>(`SELECT ${REFUND} FROM order_refunds r WHERE r.order_id = $1::uuid ORDER BY r.id`, [orderID]);
  return withAllocations(tx, res.rows);
}

export async function loadRefund(tx: Tx, id: string): Promise<Refund | undefined> {
  const res = await tx.query<Omit<Refund, "allocations">>(`SELECT ${REFUND} FROM order_refunds r WHERE r.id = $1::uuid`, [id]);
  return (await withAllocations(tx, res.rows))[0];
}

/** What a list over many orders says of each row's order: an amount means nothing without its currency. */
export interface OfOrder {
  order_number: string;
  currency: string;
}

/** Refunds waiting for a second person, oldest first. */
export async function pendingRefunds(tx: Tx, merchantID: string, after: string | undefined, limit: number): Promise<(Refund & OfOrder)[]> {
  const res = await tx.query<Omit<Refund, "allocations"> & OfOrder>(
    `SELECT ${REFUND}, o.order_number, o.currency FROM order_refunds r JOIN orders o ON o.tenant_id = r.tenant_id AND o.id = r.order_id
      WHERE r.status = 'pending_approval' AND o.merchant_id = $1::uuid AND r.id > $2::uuid
      ORDER BY r.id LIMIT $3`,
    [merchantID, after ?? "00000000-0000-0000-0000-000000000000", limit],
  );
  return withAllocations(tx, res.rows);
}

// ---------------------------------------------------------------------------- returns

export interface ReturnLine {
  line_no: number;
  quantity: number;
  received_qty: number;
  restock: boolean | null;
}

export interface Return {
  id: string;
  order_id: string;
  status: "requested" | "approved" | "rejected" | "in_transit" | "received" | "inspected" | "settling" | "closed";
  method: string;
  reason: string;
  resolution: "refund" | "exchange" | "store_credit" | null;
  rejection_reason: string | null;
  requested_by: string;
  requested_at: Date;
  closed_at: Date | null;
  version: bigint;
  lines: ReturnLine[];
}

const RETURN = `id::text, order_id::text, status, method, reason, resolution, rejection_reason, requested_by, requested_at, closed_at, version`;

async function withLines(tx: Tx, rows: Omit<Return, "lines">[]): Promise<Return[]> {
  if (rows.length === 0) {
    return [];
  }
  const l = await tx.query<ReturnLine & { return_id: string }>(
    `SELECT return_id::text, line_no, quantity, received_qty, restock FROM return_lines WHERE return_id = ANY($1::uuid[]) ORDER BY return_id, line_no`,
    [rows.map((r) => r.id)],
  );
  return rows.map((r) => ({ ...r, lines: l.rows.filter((x) => x.return_id === r.id).map(({ return_id: _, ...rest }) => rest) }));
}

export async function returnsOf(tx: Tx, orderID: string): Promise<Return[]> {
  const res = await tx.query<Omit<Return, "lines">>(`SELECT ${RETURN} FROM return_requests WHERE order_id = $1::uuid ORDER BY id`, [orderID]);
  return withLines(tx, res.rows);
}

export async function loadReturn(tx: Tx, id: string): Promise<Return | undefined> {
  const res = await tx.query<Omit<Return, "lines">>(`SELECT ${RETURN} FROM return_requests WHERE id = $1::uuid`, [id]);
  return (await withLines(tx, res.rows))[0];
}

// ---------------------------------------------------------------------------- captures

export interface Capture {
  shipment_id: string;
  order_id: string;
  payment_intent_id: string;
  amount_minor: bigint;
  final: boolean;
  attempt: number;
  status: "requested" | "succeeded" | "failed";
  failure_code: string | null;
  outcome_unknown_at: Date | null;
  created_at: Date;
}

const CAPTURE = `c.shipment_id::text, c.order_id::text, c.payment_intent_id::text, c.amount_minor, c.final, c.attempt, c.status, c.failure_code,
  c.outcome_unknown_at, c.created_at`;

export async function capturesOf(tx: Tx, orderID: string): Promise<Capture[]> {
  return (await tx.query<Capture>(`SELECT ${CAPTURE} FROM order_captures c WHERE c.order_id = $1::uuid ORDER BY c.created_at, c.shipment_id`, [orderID])).rows;
}

export async function loadCapture(tx: Tx, shipmentID: string): Promise<Capture | undefined> {
  return (await tx.query<Capture>(`SELECT ${CAPTURE} FROM order_captures c WHERE c.shipment_id = $1::uuid`, [shipmentID])).rows[0];
}

/** Goods that left without being paid for: a person has to retry or chase them. */
export async function failedCaptures(tx: Tx, merchantID: string, after: string | undefined, limit: number): Promise<(Capture & OfOrder)[]> {
  const res = await tx.query<Capture & OfOrder>(
    `SELECT ${CAPTURE}, o.order_number, o.currency FROM order_captures c JOIN orders o ON o.tenant_id = c.tenant_id AND o.id = c.order_id
      WHERE c.status = 'failed' AND o.merchant_id = $1::uuid AND c.shipment_id > $2::uuid
      ORDER BY c.shipment_id LIMIT $3`,
    [merchantID, after ?? "00000000-0000-0000-0000-000000000000", limit],
  );
  return res.rows;
}

// ---------------------------------------------------------------------------- tasks

export type TaskKind = "release_stock" | "refund_credit" | "store_credit" | "restock";

/** Queues a call to another service, once per ref; a task already done is queued again for a new attempt. */
export async function queueTask(tx: Tx, t: Trace, orderID: string, kind: TaskKind, ref: string): Promise<void> {
  await tx.query(
    `INSERT INTO order_tasks (tenant_id, order_id, kind, ref, correlation_id) VALUES (app_current_tenant(), $1::uuid, $2, $3, $4::uuid)
     ON CONFLICT (tenant_id, kind, ref) DO UPDATE
        SET done_at = NULL, attempts = 0, next_attempt_at = now(), last_error = NULL, lease_owner = NULL, lease_until = NULL,
            correlation_id = EXCLUDED.correlation_id
      WHERE order_tasks.done_at IS NOT NULL`,
    [orderID, kind, ref, t.correlationID],
  );
}
