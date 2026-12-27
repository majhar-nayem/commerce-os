// Shipments and the captures they trigger (saga S7): the shopper's card is charged for what has left the
// building, parcel by parcel. Fulfilment reports each parcel once; its ID is the capture's key at payments.
//
// Gift cards were taken in full when the order was placed, so they cover the first parcels; the card pays
// from where they run out. The amounts are cumulative, so rounding never drifts: after the last parcel the
// captures add up to exactly what the card owes.
import type { Tx } from "@commerceos/runtime";
import { authorize, MANAGERS } from "./access.js";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { conflict, notFound, staff, type Principal, type ServiceCaller } from "./model.js";
import type { Shipment } from "./schemas.js";
import { announce, capturesOf, loadCapture, lockOrder, note, type Capture, type Order } from "./store.js";

/** What the shipped units cost: each line pro rata, rounded down, and shipping with the first parcel. */
export function shippedValue(o: Pick<Order, "lines" | "total_minor">): bigint {
  if (o.lines.every((l) => l.fulfilled_qty >= l.quantity - l.cancelled_qty)) {
    return o.total_minor;
  }
  if (o.lines.every((l) => l.fulfilled_qty === 0)) {
    return 0n;
  }
  const lines = o.lines.reduce((a, l) => a + l.total_minor, 0n);
  const shipped = o.lines.reduce((a, l) => a + (l.total_minor * BigInt(l.fulfilled_qty)) / BigInt(l.quantity), 0n);
  return shipped + (o.total_minor - lines);
}

/** What the card owes now that these units have shipped, less what was already asked or taken. */
export function captureDue(o: Pick<Order, "lines" | "total_minor" | "tenders">, captures: readonly Pick<Capture, "amount_minor" | "status">[]): bigint {
  const card = o.tenders.find((t) => t.kind === "provider");
  if (card === undefined) {
    return 0n;
  }
  const others = o.total_minor - card.amount_minor;
  const owed = shippedValue(o) - others;
  let asked = 0n;
  let open = 0n;
  for (const c of captures) {
    asked += c.amount_minor;
    open += c.status === "succeeded" ? 0n : c.amount_minor;
  }
  // Money captured outside these requests (automatic capture, or at the provider) covers parcels too.
  const covered = card.captured_minor + open > asked ? card.captured_minor + open : asked;
  const due = (owed < card.amount_minor ? owed : card.amount_minor) - covered;
  return due > 0n ? due : 0n;
}

/** The last capture releases whatever authorisation is left, so nothing may still be in flight. */
const isFinal = (o: Order, others: readonly Capture[]) =>
  o.lines.every((l) => l.fulfilled_qty + l.cancelled_qty === l.quantity) && others.every((c) => c.status === "succeeded");

export async function recordShipment(tx: Tx, t: Trace, caller: ServiceCaller, orderID: string, b: Shipment): Promise<{ order: Order; replayed: boolean }> {
  const o = await lockOrder(tx, orderID);
  if (o === undefined) {
    throw notFound("order");
  }
  const prior = await tx.query<{ order_id: string; line_no: number; quantity: number }>(
    `SELECT s.order_id::text, l.line_no, l.quantity FROM order_shipments s
       JOIN order_shipment_lines l ON l.tenant_id = s.tenant_id AND l.shipment_id = s.shipment_id
      WHERE s.shipment_id = $1::uuid`,
    [b.shipment_id],
  );
  if (prior.rows.length > 0) {
    const same = prior.rows.length === b.lines.length && b.lines.every((l) => prior.rows.some((p) => p.order_id === orderID && p.line_no === l.line_no && p.quantity === l.quantity));
    if (!same) {
      throw conflict("shipment_mismatch", "this shipment was recorded with other contents");
    }
    return { order: o, replayed: true };
  }
  if (o.order_status !== "placed") {
    throw conflict("order_not_open", `the order is ${o.order_status}: nothing more can ship (INV-O-4)`, { status: o.order_status });
  }
  for (const l of b.lines) {
    const line = o.lines.find((x) => x.line_no === l.line_no);
    if (line === undefined || line.fulfilled_qty + line.cancelled_qty + l.quantity > line.quantity) {
      throw conflict("over_shipped", `line ${l.line_no} does not have ${l.quantity} unit(s) left to ship (INV-F-1)`);
    }
  }
  await tx.query(`INSERT INTO order_shipments (tenant_id, shipment_id, order_id) VALUES (app_current_tenant(), $1::uuid, $2::uuid)`, [b.shipment_id, orderID]);
  await tx.query(
    `INSERT INTO order_shipment_lines (tenant_id, shipment_id, order_id, line_no, quantity)
     SELECT app_current_tenant(), $1::uuid, $2::uuid, l, q FROM unnest($3::int[], $4::int[]) AS x (l, q)`,
    [b.shipment_id, orderID, b.lines.map((l) => l.line_no), b.lines.map((l) => l.quantity)],
  );
  await tx.query(
    `UPDATE order_lines ol SET fulfilled_qty = ol.fulfilled_qty + x.q FROM unnest($2::int[], $3::int[]) AS x (l, q)
      WHERE ol.order_id = $1::uuid AND ol.line_no = x.l`,
    [orderID, b.lines.map((l) => l.line_no), b.lines.map((l) => l.quantity)],
  );
  await tx.query(`UPDATE orders SET last_shipped_at = now() WHERE id = $1::uuid`, [orderID]);
  await note(tx, orderID, "shipped", { label: `service:${caller.service}` }, { shipment_id: b.shipment_id, lines: b.lines });
  const now = await announce(tx, t, orderID);

  const captures = await capturesOf(tx, orderID);
  const due = captureDue(now, captures);
  const card = now.tenders.find((x) => x.kind === "provider");
  if (due > 0n && card?.payment_intent_id != null) {
    const final = isFinal(now, captures);
    await tx.query(
      `INSERT INTO order_captures (tenant_id, shipment_id, order_id, payment_intent_id, amount_minor, final)
       VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3::uuid, $4, $5)`,
      [b.shipment_id, orderID, card.payment_intent_id, due, final],
    );
    await events.capture(tx, t, now, card.payment_intent_id, { shipmentID: b.shipment_id, attempt: 1, amount: due, final });
  }
  return { order: now, replayed: false };
}

/** Asks again for a capture that was definitely declined. The parcel has left, so a person decides. */
export async function retryCapture(tx: Tx, t: Trace, p: Principal, shipmentID: string): Promise<Capture> {
  const found = await loadCapture(tx, shipmentID);
  const o = found === undefined ? undefined : await lockOrder(tx, found.order_id);
  if (o === undefined) {
    throw notFound("capture");
  }
  await authorize(tx, p, o.merchant_id, MANAGERS, "capture");
  const captures = await capturesOf(tx, o.id);
  const c = captures.find((x) => x.shipment_id === shipmentID);
  if (c === undefined || c.status !== "failed") {
    throw conflict("wrong_status", `the capture is ${c?.status ?? "gone"}, not failed`);
  }
  const final = isFinal(
    o,
    captures.filter((x) => x.shipment_id !== shipmentID),
  );
  const res = await tx.query<{ attempt: number }>(
    `UPDATE order_captures SET status = 'requested', failure_code = NULL, outcome_unknown_at = NULL, final = $2 WHERE shipment_id = $1::uuid RETURNING attempt`,
    [shipmentID, final],
  );
  const attempt = res.rows[0]?.attempt ?? c.attempt + 1;
  await events.capture(tx, t, o, c.payment_intent_id, { shipmentID, attempt, amount: c.amount_minor, final });
  await note(tx, o.id, "capture_retried", staff(p), { shipment_id: shipmentID, amount_minor: c.amount_minor });
  await events.audit(tx, t, o.merchant_id, staff(p), {
    action: "capture.retried",
    subjectType: "capture",
    subjectID: shipmentID,
    details: { order_id: o.id, amount_minor: c.amount_minor, currency: o.currency, attempt },
  });
  return (await loadCapture(tx, shipmentID)) ?? c;
}
