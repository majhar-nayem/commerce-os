// PlaceOrder: checkout's pivot (S4). One order per checkout, whatever is retried (INV-CK-1):
//
//   - the same checkout with the same request gets the same order back;
//   - the same checkout with another request is refused;
//   - a checkout that asked "is there an order?" and was told no can never place one afterwards.
//
// Every amount is copied from the quote pricing holds, never from the caller: checkout names the quote, its
// hash and the tenders, and orders refuses anything that does not match (M9.1). The money must really be
// held at payments, too.
import { randomBytes } from "node:crypto";
import { inTenant, sqlState, type Pool, type Tx } from "@commerceos/runtime";
import type { Services, Quote, Intent } from "./clients/services.js";
import type { Config } from "./config.js";
import * as events from "./events.js";
import { digest } from "./idempotency.js";
import { conflict, notFound, retryLater, unprocessable, type ServiceCaller } from "./model.js";
import { seal } from "./pii.js";
import type { PlaceOrder } from "./schemas.js";
import { mustLoad, note, type Order } from "./store.js";

export interface Deps {
  pool: Pool;
  svc: Services;
  cfg: Config;
}

// Crockford base32 without the letters people misread; no meaning, so numbers do not reveal volume.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function orderNumber(random: Buffer = randomBytes(8)): string {
  const s = Array.from(random.subarray(0, 8), (b) => ALPHABET[b & 31]).join("");
  return `CO-${s.slice(0, 4)}-${s.slice(4)}`;
}

const lockCheckout = (tx: Tx, checkoutID: string) => tx.query(`SELECT lock_checkout(app_current_tenant(), $1::uuid)`, [checkoutID]);

async function existing(tx: Tx, checkoutID: string): Promise<{ id: string; placement_hash: Buffer } | undefined> {
  const res = await tx.query<{ id: string; placement_hash: Buffer }>(
    `SELECT o.id::text, d.placement_hash FROM orders o JOIN order_details d ON d.tenant_id = o.tenant_id AND d.order_id = o.id
      WHERE o.checkout_id = $1::uuid`,
    [checkoutID],
  );
  return res.rows[0];
}

/** The order this checkout already placed; refuses when it asked for a different one, or was closed. */
async function replayOf(tx: Tx, checkoutID: string, hash: Buffer): Promise<Order | undefined> {
  const prior = await existing(tx, checkoutID);
  if (prior !== undefined) {
    if (!prior.placement_hash.equals(hash)) {
      throw conflict("checkout_already_ordered", "this checkout already placed a different order");
    }
    return mustLoad(tx, prior.id);
  }
  const closed = await tx.query(`SELECT 1 FROM closed_checkouts WHERE checkout_id = $1::uuid`, [checkoutID]);
  if (closed.rowCount === 1) {
    throw conflict("checkout_closed", "this checkout was told it has no order, so it can no longer place one (INV-CK-1)");
  }
  return undefined;
}

function checkQuote(b: PlaceOrder, q: Quote): void {
  const same =
    q.id === b.quote_id && q.checkout_id === b.checkout_id && q.merchant_id === b.merchant_id && q.currency === b.currency && q.quote_hash === b.quote_hash && q.total_minor === b.quote_total_minor;
  if (!same) {
    throw unprocessable("quote_mismatch", "the quote does not match this checkout, merchant, currency, hash or total");
  }
}

function checkIntent(b: PlaceOrder, amount: bigint, i: Intent): void {
  if (i.checkout_id !== b.checkout_id || i.currency !== b.currency || i.amount_minor !== amount) {
    throw unprocessable("payment_mismatch", "the payment is not for this checkout, currency and amount");
  }
  const held = i.captured_minor > i.authorised_minor ? i.captured_minor : i.authorised_minor;
  if ((i.status !== "authorised" && i.status !== "captured") || held < amount || i.refunded_minor > 0n) {
    throw unprocessable("payment_not_held", "the payment does not hold the tender's amount");
  }
}

export async function placeOrder(d: Deps, caller: ServiceCaller, b: PlaceOrder): Promise<{ order: Order; replayed: boolean }> {
  const { contact, ...placement } = b;
  const hash = digest(placement);
  const before = await inTenant(d.pool, caller.tenantID, (tx) => replayOf(tx, b.checkout_id, hash));
  if (before !== undefined) {
    return { order: before, replayed: true };
  }

  const provider = b.tenders.find((t) => t.kind === "provider");
  const [q, i] = await Promise.all([
    d.svc.pricing.quote(caller, b.quote_id),
    provider === undefined ? undefined : d.svc.payments.get(caller, b.merchant_id, provider.payment_intent_id),
  ]);
  if (q.kind === "unknown" || i?.kind === "unknown") {
    throw retryLater("dependency_unavailable", "pricing or payments did not answer: nothing was placed, retry");
  }
  if (q.kind === "refused") {
    throw unprocessable("quote_refused", `pricing refused the quote: ${q.code}`);
  }
  checkQuote(b, q.body);
  if (i !== undefined && provider !== undefined) {
    if (i.kind === "refused") {
      throw unprocessable("payment_refused", `payments refused the payment: ${i.code}`);
    }
    checkIntent(b, provider.amount_minor, i.body);
  }
  const intent = i?.kind === "ok" ? i.body : undefined;

  try {
    return await inTenant(d.pool, caller.tenantID, async (tx) => {
      await lockCheckout(tx, b.checkout_id);
      const raced = await replayOf(tx, b.checkout_id, hash);
      if (raced !== undefined) {
        return { order: raced, replayed: true };
      }
      const order = await insertOrder(d, tx, b, contact, hash, q.body, intent);
      const t = { tenantID: caller.tenantID, correlationID: caller.correlationID, causationID: caller.requestID };
      await note(tx, order.id, "placed", { label: `service:${caller.service}` }, { order_number: order.order_number, total_minor: order.total_minor });
      await events.orderPlaced(tx, t, order);
      return { order, replayed: false };
    });
  } catch (err) {
    // The database re-checks every total at commit (INV-O-1): a quote that does not add up never becomes
    // an order, however often it is retried.
    if (sqlState(err) === "23514") {
      throw unprocessable("quote_inconsistent", "the quote's lines, totals and tenders do not add up (INV-O-1)");
    }
    throw err;
  }
}

async function insertOrder(d: Deps, tx: Tx, b: PlaceOrder, contact: PlaceOrder["contact"], hash: Buffer, q: Quote, intent: Intent | undefined): Promise<Order> {
  const merchant = await tx.query(`SELECT 1 FROM replica_merchants WHERE id = $1::uuid`, [b.merchant_id]);
  if (merchant.rowCount === 0) {
    throw retryLater("tenancy_lagging", "orders does not know this merchant yet");
  }
  const variants = [...new Set(q.lines.map((l) => l.variant_id))];
  const names = await tx.query<{ id: string; sku: string; title: string }>(
    `SELECT id::text, sku, title FROM catalog_variants WHERE id = ANY($1::uuid[]) AND merchant_id = $2::uuid`,
    [variants, b.merchant_id],
  );
  const nameOf = new Map(names.rows.map((r) => [r.id, r]));
  if (nameOf.size < variants.length) {
    throw retryLater("catalog_lagging", "orders does not know every variant yet");
  }

  let id: string | undefined;
  for (let attempt = 0; attempt < 8 && id === undefined; attempt++) {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, merchant_id, checkout_id, order_number, customer_id, currency, quote_id, quote_hash, tax_inclusive,
                           subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor, fulfilment_method)
       VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4::uuid, $5, $6::uuid, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (tenant_id, merchant_id, order_number) DO NOTHING RETURNING id::text`,
      [
        b.merchant_id,
        b.checkout_id,
        orderNumber(),
        b.customer_id,
        b.currency,
        q.id,
        Buffer.from(q.quote_hash, "hex"),
        q.tax_inclusive,
        q.subtotal_minor,
        q.discount_minor,
        q.shipping_minor,
        q.shipping_tax_minor,
        q.tax_minor,
        q.total_minor,
        b.fulfilment_method ?? null,
      ],
    );
    id = res.rows[0]?.id;
  }
  if (id === undefined) {
    throw new Error("no free order number after 8 tries");
  }
  await tx.query(
    `INSERT INTO order_lines (tenant_id, order_id, line_no, tax_inclusive, variant_id, sku, title, quantity, unit_price_minor,
                              subtotal_minor, discount_minor, tax_minor, total_minor)
     SELECT app_current_tenant(), $1::uuid, n, $2, v, s, ti, q, u, su, di, ta, tot
       FROM unnest($3::int[], $4::uuid[], $5::text[], $6::text[], $7::int[], $8::bigint[], $9::bigint[], $10::bigint[], $11::bigint[], $12::bigint[])
            AS x (n, v, s, ti, q, u, su, di, ta, tot)`,
    [
      id,
      q.tax_inclusive,
      q.lines.map((_, n) => n + 1),
      q.lines.map((l) => l.variant_id),
      q.lines.map((l) => nameOf.get(l.variant_id)?.sku),
      q.lines.map((l) => nameOf.get(l.variant_id)?.title),
      q.lines.map((l) => l.quantity),
      q.lines.map((l) => l.unit_price_minor),
      q.lines.map((l) => l.subtotal_minor),
      q.lines.map((l) => l.line_discount_minor + l.allocated_discount_minor),
      q.lines.map((l) => l.tax_minor),
      q.lines.map((l) => l.total_minor),
    ],
  );
  // The provider tender is always index 1, so refunds go back to the card before gift cards (M9.9).
  const tenders = [...b.tenders].sort((x, y) => Number(x.kind !== "provider") - Number(y.kind !== "provider"));
  for (const [n, t] of tenders.entries()) {
    if (t.kind === "stored_value") {
      await tx.query(
        `INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, stored_value_account_id, amount_minor, authorised_minor, captured_minor)
         VALUES (app_current_tenant(), $1::uuid, $2, 'stored_value', $3::uuid, $4, $4, $4)`,
        [id, n + 1, t.account_id, t.amount_minor],
      );
      continue;
    }
    const captured = intent?.captured_minor ?? 0n;
    const authorised = intent === undefined || intent.authorised_minor < captured ? captured : intent.authorised_minor;
    const res = await tx.query<{ voided: boolean; captured_minor: bigint }>(
      `INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, payment_intent_id, amount_minor, authorised_minor, captured_minor)
       VALUES (app_current_tenant(), $1::uuid, $2, 'provider', $3::uuid, $4::bigint, least($4::bigint, $5::bigint), least($4::bigint, $6::bigint))
       RETURNING voided, captured_minor`,
      [id, n + 1, t.payment_intent_id, t.amount_minor, authorised, captured],
    );
    // payments may have said it ended while this request was on its way (order_tenders_take_snapshot).
    const row = res.rows[0];
    if (row !== undefined && row.voided && row.captured_minor < t.amount_minor) {
      throw unprocessable("payment_not_held", "the payment has ended without holding the tender's amount");
    }
  }
  const { keyRef, sealed } = seal(d.cfg.piiKeys, (await tx.query<{ t: string }>(`SELECT app_current_tenant()::text AS t`)).rows[0]?.t ?? "", id, contact);
  await tx.query(
    `INSERT INTO order_details (tenant_id, order_id, placement_hash, reservation_id, contact_sealed, key_ref)
     VALUES (app_current_tenant(), $1::uuid, $2, $3::uuid, $4, $5)`,
    [id, hash, b.reservation_id, sealed, keyRef],
  );
  return mustLoad(tx, id);
}

/**
 * Checkout's question after an unknown PlaceOrder. A 404 is a promise: the checkout is closed in the same
 * transaction, so a PlaceOrder still on its way is refused and checkout may safely let the money go.
 */
export async function orderByCheckout(d: Pick<Deps, "pool">, caller: ServiceCaller, checkoutID: string): Promise<Order> {
  const order = await inTenant(d.pool, caller.tenantID, async (tx) => {
    await lockCheckout(tx, checkoutID);
    const prior = await existing(tx, checkoutID);
    if (prior !== undefined) {
      return mustLoad(tx, prior.id);
    }
    await tx.query(`INSERT INTO closed_checkouts (tenant_id, checkout_id) VALUES (app_current_tenant(), $1::uuid) ON CONFLICT DO NOTHING`, [checkoutID]);
    return undefined;
  });
  if (order === undefined) {
    throw notFound("order for this checkout");
  }
  return order;
}
