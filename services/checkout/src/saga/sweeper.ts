// The sweeper: drives every checkout no request is driving. It lists work across tenants on the
// svc_maintenance pool, which may read only the columns that locate work (0002's column grants), then
// hands each checkout to Checkouts.recover in that tenant's own transaction as app_rw. Several sweepers
// may run at once: the checkout lease makes them take turns, never collide.
//
//   expired     open, awaiting_payment or compensating past expires_at   → compensate and end (INV-CK-3)
//   waiting     awaiting_payment not changed for a while                  → ask payments (PAY-1)
//               placing_order not changed for a while                     → retry or settle the pivot
//               compensating not changed for a while                      → finish the undo
//   post-pivot  confirm_stock / redeem_promotions not succeeded           → retry with backoff (CK-3)
import { sleep, type Pool } from "@commerceos/runtime";
import type { Logger } from "pino";
import type { Checkouts } from "./saga.js";

const BATCH = 100;

export interface SweeperOptions {
  maint: Pool;
  checkouts: Checkouts;
  log: Logger;
  intervalMs: number;
  /** How long a waiting checkout sits untouched before the sweeper looks at it. */
  idleMs?: number;
}

interface Work {
  tenant_id: string;
  id: string;
}

export class Sweeper {
  private readonly idleMs: number;

  constructor(private readonly o: SweeperOptions) {
    this.idleMs = o.idleMs ?? 10_000;
  }

  /**
   * Checkouts to drive now; a checkout whose lease is live is someone else's. Each list is ordered by
   * when its rows were last touched (every drive renews the lease, which bumps updated_at), so rows
   * that stay stuck rotate to the back instead of starving the rest of the batch.
   */
  async due(): Promise<Work[]> {
    const expired = await this.o.maint.query<Work>(
      `SELECT tenant_id::text, id::text FROM checkouts
        WHERE status IN ('open', 'awaiting_payment', 'compensating') AND expires_at <= now()
          AND (lease_until IS NULL OR lease_until <= now())
        ORDER BY updated_at LIMIT $1`,
      [BATCH],
    );
    const waiting = await this.o.maint.query<Work>(
      `SELECT tenant_id::text, id::text FROM checkouts
        WHERE status IN ('awaiting_payment', 'placing_order', 'compensating') AND updated_at <= now() - $1 * interval '1 millisecond'
          AND (lease_until IS NULL OR lease_until <= now())
        ORDER BY updated_at LIMIT $2`,
      [this.idleMs, BATCH],
    );
    // Backoff per step: 2^attempts seconds after its last outcome, at most 10 minutes.
    const postPivot = await this.o.maint.query<Work>(
      `SELECT s.tenant_id::text, s.checkout_id::text AS id FROM checkout_steps s
         JOIN checkouts c ON c.tenant_id = s.tenant_id AND c.id = s.checkout_id
        WHERE s.step IN ('confirm_stock', 'redeem_promotions') AND s.state <> 'succeeded'
          AND coalesce(s.finished_at, s.started_at) <= now() - least(power(2, least(s.attempts, 20)), 600) * interval '1 second'
          AND (c.lease_until IS NULL OR c.lease_until <= now())
        ORDER BY coalesce(s.finished_at, s.started_at) LIMIT $1`,
      [BATCH],
    );
    const seen = new Set<string>();
    const out: Work[] = [];
    for (const w of [...expired.rows, ...waiting.rows, ...postPivot.rows]) {
      const k = `${w.tenant_id}/${w.id}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(w);
      }
    }
    return out;
  }

  /** One pass: every checkout due now, one at a time; a failure on one never stops the others. */
  async once(signal?: AbortSignal): Promise<number> {
    const work = await this.due();
    let n = 0;
    for (const w of work) {
      if (signal?.aborted === true) {
        break;
      }
      try {
        await this.o.checkouts.recover(w.tenant_id, w.id);
        n++;
      } catch (err) {
        this.o.log.error({ err, tenant_id: w.tenant_id, checkout_id: w.id }, "sweeper could not drive a checkout; next pass retries");
      }
    }
    return n;
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.once(signal);
      } catch (err) {
        this.o.log.error({ err }, "sweeper pass failed");
      }
      await sleep(this.o.intervalMs, signal);
    }
  }
}
