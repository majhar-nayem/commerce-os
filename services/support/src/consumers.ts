// What support does with orders.v1: keeps order numbers for linking and search, and learns what became of
// the refunds, returns and cancellations its people asked for (SUP-2). The effect of a record and its inbox
// entry commit together, and the offset only after that, so a crash repeats a record and the inbox makes the
// repeat harmless.
//
// A record that can never work is logged and skipped. Anything else is retried, holding the partition:
// skipping an answer would leave a ticket waiting for a refund that has long arrived.
import { firstDelivery, sleep, sqlState, type Pool, type Tx } from "@commerceos/runtime";
import type { Logger } from "pino";
import { asService } from "./access.js";
import { answerCommand, answerRefund, orderCancelling } from "./actions.js";
import { decodeOrder, PoisonError, type Decoded } from "./records.js";

export interface KafkaRecord {
  topic: string;
  partition: number;
  offset: bigint;
  value: Buffer | undefined;
}

export interface ConsumerDeps {
  pool: Pool;
  log: Logger;
}

/**
 * A value the database refuses. It gets a few tries: a rule about time may refuse a transaction that waited
 * for a lock and accept the next.
 */
const permanent = (err: unknown): boolean => sqlState(err).startsWith("22") || sqlState(err) === "23514" || sqlState(err) === "23502";

/**
 * Handles one record, retrying until it is done. False means the process is stopping and the record must
 * not be committed.
 */
export async function handleRecord(d: ConsumerDeps, record: KafkaRecord, handle: (d: ConsumerDeps, value: Buffer | undefined) => Promise<void>, signal: AbortSignal): Promise<boolean> {
  const at = { topic: record.topic, partition: record.partition, offset: record.offset.toString() };
  let refusals = 0;
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) {
      return false;
    }
    try {
      await handle(d, record.value);
      return true;
    } catch (err) {
      if (err instanceof PoisonError || (permanent(err) && ++refusals > 3)) {
        d.log.error({ err, ...at }, "record skipped: it can never be applied");
        return true;
      }
      d.log.error({ err, ...at, attempt }, "record failed; retrying");
      await sleep(Math.min(1_000 * 2 ** Math.min(attempt, 5), 30_000), signal);
    }
  }
}

const INBOX = "support.orders";

export async function onOrder(d: ConsumerDeps, value: Buffer | undefined): Promise<void> {
  const m = decodeOrder(value);
  if (m === undefined) {
    return;
  }
  await asService(d.pool, m.trace.tenantID, m.merchantID, async (tx) => {
    if (await firstDelivery(tx, INBOX, m.id)) {
      await applyOrder(tx, m);
    }
  });
}

async function applyOrder(tx: Tx, m: Decoded): Promise<void> {
  const f = m.data;
  switch (f.kind) {
    case "order": {
      // The highest version wins, so events may arrive in any order.
      await tx.query(
        `INSERT INTO order_refs AS r (tenant_id, order_id, merchant_id, order_number, customer_id, order_status, placed_at, version)
         VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7)
         ON CONFLICT (tenant_id, order_id) DO UPDATE SET order_status = EXCLUDED.order_status, version = EXCLUDED.version WHERE r.version < EXCLUDED.version`,
        [f.orderID, m.merchantID, f.orderNumber, f.customerID, f.status, f.placedAt, f.version],
      );
      if (f.cancelled || f.status === "cancelled") {
        await orderCancelling(tx, m.trace, m.merchantID, f.orderID, { status: "done" });
      } else if (f.status === "cancellation_pending") {
        await orderCancelling(tx, m.trace, m.merchantID, f.orderID, { status: "processing" });
      }
      return;
    }
    case "refund":
      return answerRefund(tx, m.trace, m.merchantID, f, { status: f.status, refID: f.refundID });
    case "return":
      return answerCommand(tx, m.trace, m.merchantID, f, { status: "done", refID: f.returnID }, "return");
    case "cancellation_refused":
      return orderCancelling(tx, m.trace, m.merchantID, f.orderID, { status: "refused", reasonCode: f.reasonCode });
    case "refused":
      return answerCommand(tx, m.trace, m.merchantID, f, { status: "refused", reasonCode: f.reasonCode });
  }
}
