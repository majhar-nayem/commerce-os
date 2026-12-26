// What orders does with the records it consumes. The effect of a record and its inbox entry commit together,
// and the offset only after that, so a crash repeats a record and the inbox makes the repeat harmless.
//
//   payments.v1           a payment's running totals, and the outcome of refunds and captures orders asked for
//   catalog.products.v1   the SKU and title replica
//   orders.commands.v1    what support and exceptions ask for, on behalf of a named person
//
// A record that can never work is logged and skipped. A command that cannot be carried out is answered with
// command.refused. Anything else is retried, holding the partition: skipping a payment fact would leave an
// order wrong until the next one.
import { firstDelivery, inTenant, sleep, sqlState, type Pool, type Tx } from "@commerceos/runtime";
import type { Logger } from "pino";
import { authorize, MANAGERS, REFUNDERS, RESOLVERS } from "./access.js";
import { requestCancellation, settleCancellation } from "./cancellation.js";
import * as events from "./events.js";
import { ApiError, notFound, staff, type Actor } from "./model.js";
import { decodeCommand, decodePayment, decodeProduct, PoisonError, type Command, type Decoded, type PaymentFact, type ProductFact } from "./records.js";
import { findAllocation, refundByDecision, settleAllocation, type AllocationOutcome } from "./refunds.js";
import { createReturn } from "./returns.js";
import { announce, loadCapture, lockOrder, note, SYSTEM } from "./store.js";

export interface KafkaRecord {
  topic: string;
  partition: number;
  offset: bigint;
  value: Buffer | undefined;
}

export interface ConsumerDeps {
  pool: Pool;
  log: Logger;
  returnWindowMs: number;
}

/** A value the database will never accept, however often it is offered. */
const permanent = (err: unknown): boolean => sqlState(err).startsWith("22") || sqlState(err) === "23514" || sqlState(err) === "23502";

/**
 * Handles one record, retrying until it is done. False means the process is stopping and the record must
 * not be committed.
 */
export async function handleRecord(d: ConsumerDeps, record: KafkaRecord, handle: (d: ConsumerDeps, value: Buffer | undefined) => Promise<void>, signal: AbortSignal): Promise<boolean> {
  const at = { topic: record.topic, partition: record.partition, offset: record.offset.toString() };
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) {
      return false;
    }
    try {
      await handle(d, record.value);
      return true;
    } catch (err) {
      if (err instanceof PoisonError || permanent(err)) {
        d.log.error({ err, ...at }, "record skipped: it can never be applied");
        return true;
      }
      d.log.error({ err, ...at, attempt }, "record failed; retrying");
      await sleep(Math.min(1_000 * 2 ** Math.min(attempt, 5), 30_000), signal);
    }
  }
}

// ---------------------------------------------------------------------------- payments.v1

export async function onPayment(d: ConsumerDeps, value: Buffer | undefined): Promise<void> {
  const m = decodePayment(value);
  if (m === undefined) {
    return;
  }
  await inTenant(d.pool, m.trace.tenantID, async (tx) => {
    if (await firstDelivery(tx, "orders.payments.events", m.id)) {
      await applyPayment(d, tx, m);
    }
  });
}

async function applyPayment(d: ConsumerDeps, tx: Tx, m: Decoded<PaymentFact>): Promise<void> {
  const f = m.data;
  // The totals first: they alone decide what the order holds, and they are kept even if no order exists yet.
  const res = await tx.query<{ id: string | null }>(`SELECT orders_sync_payment($1::uuid, $2, $3, $4, $5)::text AS id`, [f.intentID, f.authorised, f.captured, f.refunded, f.ended]);
  const changed = res.rows[0]?.id ?? null;
  if (changed !== null) {
    await announce(tx, m.trace, changed);
  }
  if (f.refund !== undefined) {
    const a = await findAllocation(tx, f.refund.allocationID);
    const o = a === undefined ? undefined : await lockOrder(tx, a.order_id);
    // The answer must come from the payment that was asked, whoever wrote it to the topic.
    if (a === undefined || o?.tenders.find((t) => t.tender_index === a.tender_index)?.payment_intent_id !== f.intentID) {
      d.log.warn({ payment_intent_id: f.intentID, source_id: f.refund.allocationID }, "refund outcome matches no order refund");
    } else {
      const out: AllocationOutcome =
        f.refund.outcome === "succeeded"
          ? { kind: "succeeded", ...(f.refund.paymentRefundID === "" ? {} : { paymentRefundID: f.refund.paymentRefundID }) }
          : f.refund.outcome === "failed"
            ? { kind: "failed", code: f.refund.code }
            : { kind: "unknown" };
      if (!(await settleAllocation(tx, m.trace, a, f.refund.attempt, out))) {
        d.log.warn({ source_id: a.id, attempt: f.refund.attempt, outcome: out.kind }, "refund outcome ignored: not the current attempt");
      }
    }
  }
  if (f.capture !== undefined) {
    await applyCapture(d, tx, f.intentID, f.capture);
  }
  if (changed !== null) {
    await settleCancellation(tx, m.trace, changed);
  }
}

async function applyCapture(d: ConsumerDeps, tx: Tx, intentID: string, f: NonNullable<PaymentFact["capture"]>): Promise<void> {
  const found = await loadCapture(tx, f.shipmentID);
  if (found !== undefined) {
    await lockOrder(tx, found.order_id);
  }
  const c = found === undefined ? undefined : await loadCapture(tx, f.shipmentID);
  if (c === undefined || c.payment_intent_id !== intentID || c.status !== "requested" || (f.attempt !== undefined && f.attempt !== c.attempt)) {
    d.log.warn({ payment_intent_id: intentID, source_id: f.shipmentID, attempt: f.attempt, outcome: f.outcome }, "capture outcome ignored: not the current attempt");
    return;
  }
  if (f.outcome === "unknown") {
    await tx.query(`UPDATE order_captures SET outcome_unknown_at = coalesce(outcome_unknown_at, now()) WHERE shipment_id = $1::uuid`, [f.shipmentID]);
    return;
  }
  await tx.query(`UPDATE order_captures SET status = $2, failure_code = $3, outcome_unknown_at = NULL WHERE shipment_id = $1::uuid`, [
    f.shipmentID,
    f.outcome,
    f.outcome === "failed" ? f.code : null,
  ]);
  if (f.outcome === "failed") {
    // The goods have left: staff see it in the failed captures list and retry.
    d.log.error({ order_id: c.order_id, shipment_id: f.shipmentID, code: f.code }, "a shipped parcel could not be charged");
    await note(tx, c.order_id, "capture_failed", SYSTEM, { shipment_id: f.shipmentID, code: f.code, amount_minor: c.amount_minor });
  }
}

// ---------------------------------------------------------------------------- catalog.products.v1

export async function onProduct(d: ConsumerDeps, value: Buffer | undefined): Promise<void> {
  const m = decodeProduct(value);
  if (m === undefined || m.data.variants.length === 0) {
    return;
  }
  await inTenant(d.pool, m.trace.tenantID, (tx) => applyProduct(tx, m.merchantID, m.data));
}

/** Keeps the highest version of each variant's name; no inbox needed. */
export async function applyProduct(tx: Tx, merchantID: string, p: ProductFact): Promise<void> {
  const variants = [...p.variants].sort((a, b) => (a.id < b.id ? -1 : 1)); // one lock order for concurrent writers
  await tx.query(
    `INSERT INTO catalog_variants AS v (tenant_id, id, product_id, merchant_id, sku, title, version)
     SELECT app_current_tenant(), i, $2::uuid, $3::uuid, s, $4, $5 FROM unnest($1::uuid[], $6::text[]) AS x (i, s)
     ON CONFLICT (tenant_id, id) DO UPDATE SET sku = EXCLUDED.sku, title = EXCLUDED.title, version = EXCLUDED.version, updated_at = now()
      WHERE v.version < EXCLUDED.version`,
    [variants.map((v) => v.id), p.productID, merchantID, p.title, p.version, variants.map((v) => v.sku)],
  );
}

// ---------------------------------------------------------------------------- orders.commands.v1

const INBOX = "orders.commands";

export async function onCommand(d: ConsumerDeps, value: Buffer | undefined): Promise<void> {
  const m = decodeCommand(value);
  if (m === undefined) {
    return;
  }
  let refusal: string;
  try {
    await inTenant(d.pool, m.trace.tenantID, async (tx) => {
      if (await firstDelivery(tx, INBOX, m.id)) {
        await carryOut(d, tx, m);
      }
    });
    return;
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) {
      refusal = err.code;
    } else if (permanent(err)) {
      d.log.error({ err, command_id: m.id }, "command refused by the database");
      refusal = "refused_by_policy";
    } else {
      throw err;
    }
  }
  // The command's own transaction rolled back, so the answer is written in a new one.
  await inTenant(d.pool, m.trace.tenantID, async (tx) => {
    if (await firstDelivery(tx, INBOX, m.id)) {
      await events.commandRefused(tx, m.trace, m.merchantID, { id: m.id, type: m.type, orderID: m.data.orderID, sourceID: m.data.sourceID }, refusal);
    }
  });
}

async function carryOut(d: ConsumerDeps, tx: Tx, m: Decoded<Command>): Promise<void> {
  const c = m.data;
  if (c.kind === "invalid") {
    throw new ApiError(400, c.why, "the command is malformed");
  }
  if (c.kind !== "refund" && m.source !== "support") {
    throw new ApiError(403, "not_allowed", `${m.source} may only request refunds`);
  }
  const o = await lockOrder(tx, c.orderID);
  if (o === undefined || o.merchant_id !== m.merchantID) {
    throw notFound("order");
  }
  // The person behind the command needs the authority, not the service that carries it.
  const person = { type: "user" as const, id: c.requestedBy };
  const need = c.kind !== "refund" ? [...MANAGERS, "support_agent", "support_lead"] : m.source === "exceptions" ? RESOLVERS : REFUNDERS;
  await authorize(tx, person, o.merchant_id, need, "order");
  const actor: Actor = { ...staff(person), via: { source_service: m.source, ...(c.sourceID === "" ? {} : { source_id: c.sourceID }) } };
  switch (c.kind) {
    case "cancel":
      await requestCancellation(tx, m.trace, o, actor, c.reasonCode);
      return;
    case "return":
      await createReturn(tx, m.trace, o, actor, c.body, d.returnWindowMs);
      return;
    case "refund": {
      const source = m.source === "exceptions" ? "exception" : c.goodwill ? "goodwill" : "support";
      const key = `${m.source === "exceptions" ? "exception" : "support"}:${c.sourceID}`;
      await refundByDecision(tx, m.trace, o, actor, { key, source, amount: c.amount, currency: c.currency, reason: c.reason });
      return;
    }
  }
}
