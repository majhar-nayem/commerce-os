// SLA clocks (SUP-4): durable rows, moved by what happens to the ticket and by the worker when they run out.
//
//   first_response   from creation to the first reply
//   next_response    from a customer's message to the reply, once there has been a first one
//   resolution       from creation, or a reopening, to solved
//
// All of them count business time (src/hours.ts). A clock that ran out is breached, whoever notices first:
// the worker, or a request that would otherwise have met or paused it. So a breach is recorded late at
// worst, never lost, and never earlier than it was due.
//
// Times are the database's: `now` is the transaction's timestamp, the same one its triggers check against.
import type { Tx } from "@commerceos/runtime";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { addBusinessTime, businessTimeBetween, type Hours } from "./hours.js";
import { SYSTEM } from "./model.js";
import { change, note, type Priority, type Status, type Ticket } from "./store.js";

export type Metric = "first_response" | "next_response" | "resolution";
const MINUTE = 60_000;
const DAY = 86_400_000;
/** Without a policy: seven days, for an unanswered pending ticket and for the reopen window. */
const DEFAULT_WAIT = 7 * DAY;

export interface Clock {
  id: string;
  metric: Metric;
  policy_id: string;
  target_minutes: number;
  status: "running" | "paused" | "met" | "breached" | "cancelled";
  started_at: Date;
  due_at: Date;
  warn_at: Date | null;
  warned_at: Date | null;
  paused_at: Date | null;
  remaining_ms: bigint | null;
  breached_at: Date | null;
  stopped_at: Date | null;
}

export const CLOCK = `id::text, metric, policy_id::text, target_minutes, status, started_at, due_at, warn_at, warned_at, paused_at, remaining_ms, breached_at, stopped_at`;

export interface Policy {
  id: string;
  hours: Hours | undefined;
  pause_on_pending: boolean;
  pause_on_hold: boolean;
  warn_percent: number;
  reopen_window_hours: number;
  auto_solve_pending_days: number;
}

/** The merchant's own active policy, else one every merchant shares. */
export async function policyFor(tx: Tx, merchantID: string): Promise<string | null> {
  const res = await tx.query<{ id: string }>(
    `SELECT id::text FROM sla_policies WHERE active AND (merchant_id = $1::uuid OR merchant_id IS NULL) ORDER BY merchant_id IS NULL, id LIMIT 1`,
    [merchantID],
  );
  return res.rows[0]?.id ?? null;
}

/** Ranges as [from, to) pairs. A multirange is canonical, so they are sorted and disjoint. */
export const HOURS = `h.timezone,
  (SELECT jsonb_agg(jsonb_build_array(lower(r), upper(r)) ORDER BY lower(r)) FROM unnest(h.week_minutes) r) AS week,
  (SELECT coalesce(jsonb_agg(jsonb_build_array(lower(r)::text, upper(r)::text) ORDER BY lower(r)), '[]') FROM unnest(h.holidays) r) AS holidays`;

async function loadPolicy(tx: Tx, id: string): Promise<Policy | undefined> {
  const res = await tx.query<Omit<Policy, "hours"> & { timezone: string | null; week: Hours["week"] | null; holidays: Hours["holidays"] | null }>(
    `SELECT p.id::text, p.pause_on_pending, p.pause_on_hold, p.warn_percent, p.reopen_window_hours, p.auto_solve_pending_days, ${HOURS}
       FROM sla_policies p LEFT JOIN business_hours h ON h.tenant_id = p.tenant_id AND h.id = p.business_hours_id WHERE p.id = $1::uuid`,
    [id],
  );
  const r = res.rows[0];
  if (r === undefined) {
    return undefined;
  }
  const { timezone, week, holidays, ...policy } = r;
  return { ...policy, hours: timezone === null || week === null ? undefined : { timezone, week, holidays: holidays ?? [] } };
}

async function targetOf(tx: Tx, policyID: string, t: Pick<Ticket, "channel">, priority: Priority): Promise<Record<Metric, number> | undefined> {
  const res = await tx.query<Record<Metric, number>>(
    `SELECT first_response_minutes AS first_response, next_response_minutes AS next_response, resolution_minutes AS resolution
       FROM sla_targets WHERE policy_id = $1::uuid AND priority = $2 AND channel = $3`,
    [policyID, priority, t.channel],
  );
  return res.rows[0];
}

/** The live clocks of one locked ticket, with those that have run out already recorded as breached. */
export class Clocks {
  private constructor(
    private readonly tx: Tx,
    private readonly tr: Trace,
    private readonly ticketID: string,
    private readonly policy: Policy | undefined,
    readonly now: number,
    private live: Clock[],
  ) {}

  static async of(tx: Tx, tr: Trace, t: Ticket): Promise<Clocks> {
    const policy = t.sla_policy_id === null ? undefined : await loadPolicy(tx, t.sla_policy_id);
    const now = (await tx.query<{ now: Date }>(`SELECT now() AS now`)).rows[0]?.now.getTime() ?? Date.now();
    const live = await tx.query<Clock>(`SELECT ${CLOCK} FROM sla_clocks WHERE ticket_id = $1::uuid AND status IN ('running', 'paused') ORDER BY id FOR UPDATE`, [t.id]);
    const c = new Clocks(tx, tr, t.id, policy, now, live.rows);
    for (const k of live.rows) {
      if (k.status === "running" && k.due_at.getTime() <= now) {
        await c.breach(k);
      }
    }
    return c;
  }

  /** When a ticket entering `status` moves on by itself: pending is solved, solved is closed. */
  timerFor(status: Status): Date | null {
    if (status === "pending") {
      return new Date(this.now + (this.policy === undefined ? DEFAULT_WAIT : this.policy.auto_solve_pending_days * DAY));
    }
    if (status === "solved") {
      return new Date(this.now + (this.policy === undefined ? DEFAULT_WAIT : this.policy.reopen_window_hours * 60 * MINUTE));
    }
    return null;
  }

  private async move(k: Clock, status: Clock["status"], set: { due_at?: Date; warn_at?: Date | null; remaining_ms?: number } = {}): Promise<Clock> {
    const res = await this.tx.query<Clock>(
      `UPDATE sla_clocks SET status = $2, due_at = coalesce($3, due_at), warn_at = coalesce($4, warn_at), remaining_ms = coalesce($5, remaining_ms)
        WHERE id = $1::uuid RETURNING ${CLOCK}`,
      [k.id, status, set.due_at ?? null, set.warn_at ?? null, set.remaining_ms ?? null],
    );
    const now = res.rows[0];
    if (now === undefined) {
      throw new Error("an SLA clock disappeared under its lock");
    }
    this.live = this.live.filter((x) => x.id !== k.id);
    if (status === "running" || status === "paused") {
      this.live.push(now);
    }
    return now;
  }

  private async breach(k: Clock): Promise<void> {
    const c = await this.move(k, "breached");
    const t = await change(this.tx, this.ticketID);
    await events.slaBreached(this.tx, this.tr, t, c);
    await note(this.tx, this.tr, t, "sla_breached", SYSTEM, { clock_id: c.id, metric: c.metric, due_at: c.due_at });
  }

  /** The moment the policy's share of the target is used up, `remaining` before the due time. */
  private warnAt(targetMinutes: number, remaining: number): Date | null {
    if (this.policy === undefined) {
      return null;
    }
    const left = targetMinutes * MINUTE * (1 - this.policy.warn_percent / 100);
    return new Date(addBusinessTime(this.policy.hours, this.now, Math.max(0, remaining - left)));
  }

  private async insert(metric: Metric, minutes: number, remaining: number, startedAt: number): Promise<Clock> {
    const policy = this.policy as Policy;
    const due = Math.max(addBusinessTime(policy.hours, this.now, Math.max(0, remaining)), startedAt + 1);
    const res = await this.tx.query<Clock>(
      `INSERT INTO sla_clocks (tenant_id, ticket_id, merchant_id, metric, policy_id, target_minutes, started_at, due_at, warn_at)
       SELECT app_current_tenant(), id, merchant_id, $2, $3::uuid, $4, $5, $6, $7 FROM tickets WHERE id = $1::uuid RETURNING ${CLOCK}`,
      [this.ticketID, metric, policy.id, minutes, new Date(startedAt), new Date(due), this.warnAt(minutes, remaining)],
    );
    const k = res.rows[0] as Clock;
    this.live.push(k);
    return k;
  }

  /** Starts a clock from its full target, unless one is live. No policy or no target: no clock. */
  async start(t: Pick<Ticket, "channel" | "priority">, ...metrics: Metric[]): Promise<void> {
    const target = this.policy === undefined ? undefined : await targetOf(this.tx, this.policy.id, t, t.priority);
    if (target === undefined) {
      return;
    }
    for (const m of metrics) {
      if (!this.live.some((k) => k.metric === m)) {
        await this.insert(m, target[m], target[m] * MINUTE, this.now);
      }
    }
  }

  /**
   * Hours or holidays may have changed since the clock started, so that no business time is left before a due
   * time still to come. The clock has not run out, so it keeps a moment: with none it could never be met.
   */
  private async pause(k: Clock): Promise<void> {
    await this.move(k, "paused", { remaining_ms: Math.max(1, businessTimeBetween(this.policy?.hours, this.now, k.due_at.getTime())) });
  }

  private async resume(k: Clock): Promise<Clock> {
    const left = Math.max(1, Number(k.remaining_ms ?? 0n));
    return this.move(k, "running", {
      due_at: new Date(addBusinessTime(this.policy?.hours, this.now, left)),
      ...(k.warned_at === null ? { warn_at: this.warnAt(k.target_minutes, left) } : {}),
    });
  }

  /** Stops the clocks for a status that waits on somebody else, as the policy says. */
  async waiting(status: "pending" | "on_hold"): Promise<void> {
    if (this.policy === undefined || !(status === "pending" ? this.policy.pause_on_pending : this.policy.pause_on_hold)) {
      return;
    }
    for (const k of this.live.filter((x) => x.status === "running")) {
      await this.pause(k);
    }
  }

  async working(): Promise<void> {
    for (const k of this.live.filter((x) => x.status === "paused")) {
      await this.resume(k);
    }
  }

  private async meet(k: Clock): Promise<void> {
    await this.move(k.status === "paused" ? await this.resume(k) : k, "met");
  }

  /** A reply went out: whatever was waiting for one is met. */
  async replied(): Promise<void> {
    for (const k of this.live.filter((x) => x.metric !== "resolution")) {
      await this.meet(k);
    }
  }

  async solved(): Promise<void> {
    for (const k of [...this.live]) {
      await (k.metric === "resolution" ? this.meet(k) : this.move(k, "cancelled"));
    }
  }

  async cancelAll(): Promise<void> {
    for (const k of [...this.live]) {
      await this.move(k, "cancelled");
    }
  }

  /**
   * The priority changed: each live clock is replaced by one with the new target. The time already used
   * counts, so raising the priority never grants more time; a clock that is over by the new target is
   * breached at once.
   */
  async retarget(t: Pick<Ticket, "channel" | "priority">): Promise<void> {
    const target = this.policy === undefined ? undefined : await targetOf(this.tx, this.policy.id, t, t.priority);
    for (const k of [...this.live]) {
      const left = k.status === "paused" ? Number(k.remaining_ms ?? 0n) : businessTimeBetween(this.policy?.hours, this.now, k.due_at.getTime());
      await this.move(k, "cancelled");
      if (target === undefined) {
        continue;
      }
      const used = Math.max(0, k.target_minutes * MINUTE - left);
      const next = await this.insert(k.metric, target[k.metric], target[k.metric] * MINUTE - used, Math.min(k.started_at.getTime(), this.now));
      if (next.due_at.getTime() <= this.now) {
        await this.breach(next);
      } else if (k.status === "paused") {
        await this.pause(next);
      }
    }
  }
}

/** Records a warning that is due, once per clock. Returns false when there is nothing to warn about any more. */
export async function warn(tx: Tx, tr: Trace, t: Ticket, clockID: string): Promise<boolean> {
  const res = await tx.query<Clock>(
    `UPDATE sla_clocks SET warned_at = now()
      WHERE id = $1::uuid AND ticket_id = $2::uuid AND status = 'running' AND warned_at IS NULL AND warn_at <= now() AND due_at > now() RETURNING ${CLOCK}`,
    [clockID, t.id],
  );
  const c = res.rows[0];
  if (c === undefined) {
    return false;
  }
  const now = await change(tx, t.id);
  await events.slaWarning(tx, tr, now, c);
  await note(tx, tr, now, "sla_warning", SYSTEM, { clock_id: c.id, metric: c.metric, due_at: c.due_at });
  return true;
}
