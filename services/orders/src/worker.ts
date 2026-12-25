// The worker: calls other services for decisions already made (order_tasks), and completes orders whose
// return window has closed. It finds work across tenants as svc_maintenance, which may read only the
// columns that locate it, then does each piece inside its tenant as app_rw.
//
// A task is leased for the length of its call. The call happens outside any transaction, with a key that
// makes repeating it harmless, and its outcome is written together with the task's end. Without a definite
// answer the task stays and is tried again, less and less often: an unknown outcome is never a refusal.
import { inTenant, sleep, type Pool, type Tx } from "@commerceos/runtime";
import type { Logger } from "pino";
import { v4 as uuidv4 } from "uuid";
import { settleCancellation, stockAnswered } from "./cancellation.js";
import type { CallContext, Outcome } from "./clients/http.js";
import type { Services } from "./clients/services.js";
import type { Config } from "./config.js";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { findAllocation, settleAllocation, type AllocationOutcome } from "./refunds.js";
import { closeIfDone, windowEnds } from "./returns.js";
import { announce, loadReturn, lockOrder, mustLoad, note, returnsOf, SYSTEM, capturesOf, type TaskKind } from "./store.js";

const BATCH = 50;
const PARALLEL = 8;
const MAX_BACKOFF_MS = 10 * 60_000;
/** Checkout confirms stock and redeems gift cards after it placed the order: give it time to. */
const NOT_CONFIRMED_TRIES = 5;
const NOT_REDEEMED_TRIES = 20;

interface Task {
  id: string;
  order_id: string;
  kind: TaskKind;
  ref: string;
  correlation_id: string;
  attempts: number;
}

/** Another worker took the task over, so this one's transaction must not commit. */
class LeaseLost extends Error {}

type Finish = (tx: Tx, t: Trace) => Promise<void>;
type Verdict = { done: Finish; error?: string } | { again: string };

export interface WorkerOptions {
  pool: Pool;
  maint: Pool;
  svc: Services;
  cfg: Pick<Config, "callTimeoutMs" | "retryBaseMs" | "returnWindowMs" | "workIntervalMs">;
  log: Logger;
}

export class Worker {
  private readonly owner = uuidv4();
  private cursor: { at: Date; id: string } | undefined;

  constructor(private readonly o: WorkerOptions) {}

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let n = 0;
      try {
        n = await this.once(signal);
      } catch (err) {
        this.o.log.error({ err }, "worker pass failed");
      }
      if (n < BATCH) {
        await sleep(this.o.cfg.workIntervalMs, signal);
      }
    }
  }

  /** One pass; returns how many tasks were due. A failure on one never stops the others. */
  async once(signal?: AbortSignal): Promise<number> {
    const due = await this.o.maint.query<{ tenant_id: string; id: string }>(
      `SELECT tenant_id::text, id::text FROM order_tasks
        WHERE done_at IS NULL AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until <= now())
        ORDER BY next_attempt_at LIMIT $1`,
      [BATCH],
    );
    const queue = [...due.rows];
    const lane = async () => {
      for (let w = queue.shift(); w !== undefined && signal?.aborted !== true; w = queue.shift()) {
        try {
          await this.perform(w.tenant_id, w.id);
        } catch (err) {
          // Whatever broke, the lease runs out and the task comes back.
          this.o.log.error({ err, tenant_id: w.tenant_id, task_id: w.id }, "task failed");
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, lane));
    await this.complete(signal);
    return due.rows.length;
  }

  private async perform(tenantID: string, id: string): Promise<void> {
    // Long enough for the calls a task makes (at most three) and the transaction after them.
    const lease = this.o.cfg.callTimeoutMs * 3 + 30_000;
    const task = await inTenant(this.o.pool, tenantID, async (tx) => {
      const res = await tx.query<Task>(
        `UPDATE order_tasks SET lease_owner = $2::uuid, lease_until = now() + $3 * interval '1 millisecond', attempts = attempts + 1
          WHERE id = $1::uuid AND done_at IS NULL AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until <= now())
          RETURNING id::text, order_id::text, kind, ref, correlation_id::text, attempts`,
        [id, this.owner, lease],
      );
      return res.rows[0];
    });
    if (task === undefined) {
      return;
    }
    const verdict = await this.call(tenantID, task);
    const t: Trace = { tenantID, correlationID: task.correlation_id, causationID: task.id };
    try {
      await inTenant(this.o.pool, tenantID, async (tx) => {
        if ("again" in verdict) {
          const wait = Math.min(this.o.cfg.retryBaseMs * 2 ** Math.min(task.attempts - 1, 20), MAX_BACKOFF_MS);
          await this.release(tx, task, `next_attempt_at = now() + ${Math.round(wait)} * interval '1 millisecond', last_error = $3`, verdict.again);
          return;
        }
        await lockOrder(tx, task.order_id); // first, as everywhere (§8.15)
        await this.release(tx, task, `done_at = now(), last_error = $3`, verdict.error ?? null);
        await verdict.done(tx, t);
      });
    } catch (err) {
      if (err instanceof LeaseLost) {
        this.o.log.warn({ tenant_id: tenantID, task_id: id }, "task lease lost: its new holder repeats the call");
        return;
      }
      throw err;
    }
    if ("again" in verdict) {
      this.o.log.warn({ tenant_id: tenantID, task_id: id, kind: task.kind, attempts: task.attempts, reason: verdict.again }, "task will be retried");
    }
  }

  private async release(tx: Tx, task: Task, set: string, error: string | null): Promise<void> {
    const res = await tx.query(`UPDATE order_tasks SET lease_owner = NULL, lease_until = NULL, ${set} WHERE id = $1::uuid AND lease_owner = $2::uuid AND done_at IS NULL`, [
      task.id,
      this.owner,
      error?.slice(0, 200) ?? null,
    ]);
    if (res.rowCount === 0) {
      throw new LeaseLost();
    }
  }

  private call(tenantID: string, task: Task): Promise<Verdict> {
    const ctx: CallContext = { tenantID, correlationID: task.correlation_id };
    switch (task.kind) {
      case "release_stock":
        return this.releaseStock(ctx, task);
      case "refund_credit":
      case "store_credit":
        return this.credit(ctx, task);
      case "restock":
        return this.restock(ctx, task);
    }
  }

  // -------------------------------------------------------------------------- stock

  private async releaseStock(ctx: CallContext, task: Task): Promise<Verdict> {
    const o = await inTenant(this.o.pool, ctx.tenantID, (tx) => mustLoad(tx, task.order_id));
    const answered = (out: "released" | "already_shipped"): Verdict => ({
      done: async (tx, t) => stockAnswered(tx, t, await mustLoad(tx, task.order_id), out),
    });
    const inv = this.o.svc.inventory;
    const res = await inv.cancel(ctx, o.reservation_id, o.id);
    if (res.kind === "ok") {
      return answered("released");
    }
    if (res.kind === "unknown") {
      return { again: res.reason };
    }
    if (res.code === "already_shipped") {
      return answered("already_shipped");
    }
    if (res.status === 404) {
      return answered("released"); // nothing is held under that ID
    }
    if (res.code === "not_confirmed" && task.attempts < NOT_CONFIRMED_TRIES) {
      return { again: "inventory: the reservation is not confirmed yet" };
    }
    // Never confirmed, or already gone: look, and let go of what is still held.
    const now = await inv.get(ctx, o.reservation_id);
    if (now.kind !== "ok") {
      return { again: now.kind === "unknown" ? now.reason : `inventory: ${now.code}` };
    }
    if (now.body.status === "released" || now.body.status === "expired") {
      return answered("released");
    }
    if (now.body.status === "held") {
      const let_go = await inv.release(ctx, o.reservation_id);
      return let_go.kind === "ok" ? answered("released") : { again: let_go.kind === "unknown" ? let_go.reason : `inventory: ${let_go.code}` };
    }
    return { again: `inventory: ${res.code}, and the reservation is ${now.body.status}` };
  }

  private async restock(ctx: CallContext, task: Task): Promise<Verdict> {
    const [returnID = "", lineNo = ""] = task.ref.split(":");
    const found = await inTenant(this.o.pool, ctx.tenantID, async (tx) => {
      const r = await loadReturn(tx, returnID);
      const o = await mustLoad(tx, task.order_id);
      return { o, units: r?.lines.find((l) => l.line_no === Number(lineNo))?.received_qty ?? 0, variant: o.lines.find((l) => l.line_no === Number(lineNo))?.variant_id };
    });
    const close: Finish = async (tx, t) => closeIfDone(tx, t, returnID);
    // Without a place to put them back the units need a person, but the shopper's return does not wait.
    const byHand = (code: string): Verdict => ({
      error: code,
      done: async (tx, t) => {
        await note(tx, task.order_id, "restock_failed", SYSTEM, { return_id: returnID, line_no: Number(lineNo), quantity: found.units, code });
        await close(tx, t);
      },
    });
    const res = await this.o.svc.inventory.get(ctx, found.o.reservation_id);
    if (res.kind === "unknown") {
      return { again: res.reason };
    }
    const item = res.kind === "ok" ? res.body.lines.find((l) => l.variant_id === found.variant) : undefined;
    if (res.kind === "refused" || item === undefined) {
      return byHand(res.kind === "refused" ? res.code : "no_stock_item");
    }
    const put = await this.o.svc.inventory.restock(ctx, item.stock_item_id, found.units, `return:${task.ref}`);
    if (put.kind === "unknown") {
      return { again: put.reason };
    }
    return put.kind === "ok" ? { done: close } : byHand(put.code);
  }

  // -------------------------------------------------------------------------- credit

  /** Gives one part of a refund back as stored value; its allocation ID is pricing's idempotency key. */
  private async credit(ctx: CallContext, task: Task): Promise<Verdict> {
    const { a, o } = await inTenant(this.o.pool, ctx.tenantID, async (tx) => ({ a: await findAllocation(tx, task.ref), o: await mustLoad(tx, task.order_id) }));
    if (a === undefined || a.status !== "requested") {
      return { done: async () => undefined };
    }
    let res: Outcome<unknown>;
    if (task.kind === "store_credit") {
      if (o.customer_id === null) {
        return this.credited(task, a.attempt, { kind: "failed", code: "no_customer" });
      }
      res = await this.o.svc.pricing.storeCredit(ctx, o.merchant_id, { customerID: o.customer_id, currency: o.currency, amount: a.amount_minor, refundID: a.id });
    } else {
      const account = o.tenders.find((x) => x.tender_index === a.tender_index)?.stored_value_account_id;
      if (account == null) {
        return this.credited(task, a.attempt, { kind: "failed", code: "no_account" });
      }
      res = await this.o.svc.pricing.refundCredit(ctx, account, { amount: a.amount_minor, refundID: a.id, orderID: o.id });
    }
    if (res.kind === "unknown") {
      return { again: res.reason };
    }
    if (res.kind === "refused" && res.code === "refund_exceeds_redeemed" && task.attempts < NOT_REDEEMED_TRIES) {
      return { again: "pricing: the gift card is not redeemed yet" };
    }
    return this.credited(task, a.attempt, res.kind === "ok" ? { kind: "succeeded" } : { kind: "failed", code: res.code });
  }

  private credited(task: Task, attempt: number, out: AllocationOutcome): Verdict {
    return {
      ...(out.kind === "failed" ? { error: out.code } : {}),
      done: async (tx, t) => {
        const a = await findAllocation(tx, task.ref);
        if (a === undefined || a.status !== "requested" || a.attempt !== attempt) {
          return;
        }
        if (out.kind === "succeeded" && task.kind === "refund_credit") {
          await tx.query(`SELECT orders_apply_payment($1, $2::uuid, $3, 'refunded', $4)`, [`refund_credit:${a.id}`, a.order_id, a.tender_index, a.amount_minor]);
          await announce(tx, t, a.order_id);
        }
        await settleAllocation(tx, t, a, attempt, out);
        await settleCancellation(tx, t, a.order_id);
      },
    };
  }

  // -------------------------------------------------------------------------- completion

  /** Completes shipped orders whose return window has closed. Blocked ones are passed over until the next round. */
  private async complete(signal?: AbortSignal): Promise<void> {
    const after = this.cursor ?? { at: new Date(0), id: "00000000-0000-0000-0000-000000000000" };
    const due = await this.o.maint.query<{ tenant_id: string; id: string; last_shipped_at: Date }>(
      `SELECT tenant_id::text, id::text, last_shipped_at FROM orders
        WHERE order_status = 'placed' AND fulfilment_status IN ('fulfilled', 'returned_partially', 'returned')
          AND last_shipped_at <= now() - $1 * interval '1 millisecond'
          AND (last_shipped_at, id) > ($2::timestamptz, $3::uuid)
        ORDER BY last_shipped_at, id LIMIT $4`,
      [this.o.cfg.returnWindowMs, after.at, after.id, BATCH],
    );
    const last = due.rows.at(-1);
    this.cursor = due.rows.length < BATCH || last === undefined ? undefined : { at: last.last_shipped_at, id: last.id };
    for (const w of due.rows) {
      if (signal?.aborted === true) {
        return;
      }
      try {
        await inTenant(this.o.pool, w.tenant_id, (tx) => this.completeOne(tx, w.tenant_id, w.id));
      } catch (err) {
        this.o.log.error({ err, tenant_id: w.tenant_id, order_id: w.id }, "could not complete the order");
      }
    }
  }

  private async completeOne(tx: Tx, tenantID: string, id: string): Promise<void> {
    const o = await lockOrder(tx, id);
    if (o === undefined || o.order_status !== "placed" || !o.lines.every((l) => l.fulfilled_qty + l.cancelled_qty === l.quantity)) {
      return;
    }
    const ends = windowEnds(o, this.o.cfg.returnWindowMs);
    if (ends === null || ends.getTime() > Date.now()) {
      return; // another parcel left since the list was read, so the window is open again
    }
    const open = (await returnsOf(tx, id)).some((r) => r.status !== "rejected" && r.status !== "closed");
    const unpaid = (await capturesOf(tx, id)).some((c) => c.status !== "succeeded");
    if (open || unpaid) {
      return;
    }
    await tx.query(`UPDATE orders SET order_status = 'completed' WHERE id = $1::uuid`, [id]);
    await note(tx, id, "completed", SYSTEM);
    const trace = uuidv4();
    await events.orderCompleted(tx, { tenantID, correlationID: trace, causationID: trace }, await mustLoad(tx, id));
  }
}
