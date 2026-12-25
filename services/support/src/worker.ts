// The worker: SLA warnings and breaches, the timers that solve and close tickets, and the delivery of
// replies. All of them are rows with a due time, so a worker that was down catches up: a breach is recorded
// late at worst, never lost, and never early. Any number of workers may run; the row's lock or lease decides
// which one does a piece of work, and the others find it done.
//
// It finds work across tenants as svc_maintenance, which may read only the columns that locate it, then does
// each piece inside its tenant as app_rw.
import { sleep, type Pool, type Tx } from "@commerceos/runtime";
import type { Logger } from "pino";
import { v4 as uuidv4 } from "uuid";
import { asService } from "./access.js";
import type { Config } from "./config.js";
import type { Trace } from "./events.js";
import { messageIDOf } from "./mail/intake.js";
import type { MessageProvider, OutgoingMail, SendResult } from "./mail/provider.js";
import { SYSTEM } from "./model.js";
import { open, ticketToken } from "./pii.js";
import { Clocks, warn } from "./sla.js";
import { loadTicket, lockTicket, note } from "./store.js";
import { timeUp } from "./tickets.js";
import { requesterEmail, subjectOf } from "./views.js";

const BATCH = 50;
const PARALLEL = 8;
const MAX_BACKOFF_MS = 10 * 60_000;
/** A reply the provider has not confirmed after this many tries (about a day) is failed, and staff see it. */
const MAX_ATTEMPTS = 150;

export interface WorkerOptions {
  pool: Pool;
  maint: Pool;
  provider: MessageProvider;
  cfg: Pick<Config, "callTimeoutMs" | "retryBaseMs" | "workIntervalMs" | "piiKeys" | "lookupKey" | "mailDomain">;
  log: Logger;
}

interface Due {
  tenant_id: string;
  id: string;
  merchant_id: string;
  ticket_id: string;
}

interface Kind {
  name: string;
  /** Lists due work; $1 is the limit and $2 the pieces that failed a moment ago. */
  sql: string;
  perform: (w: Due) => Promise<void>;
}

/** Another worker took the delivery over, so this one's transaction must not commit. */
class LeaseLost extends Error {}

export class Worker {
  private readonly owner = uuidv4();
  /** Pieces that failed, and when to try them again: they must not keep the rest of the queue waiting. */
  private readonly resting = new Map<string, { until: number; tries: number }>();
  private readonly kinds: Kind[];

  constructor(private readonly o: WorkerOptions) {
    this.kinds = [
      {
        name: "sla_breach",
        sql: `SELECT tenant_id::text, id::text, merchant_id::text, ticket_id::text FROM sla_clocks
               WHERE status = 'running' AND due_at <= now() AND NOT id = ANY($2::uuid[]) ORDER BY due_at LIMIT $1`,
        perform: (w) => this.breach(w),
      },
      {
        name: "sla_warning",
        sql: `SELECT tenant_id::text, id::text, merchant_id::text, ticket_id::text FROM sla_clocks
               WHERE status = 'running' AND warned_at IS NULL AND warn_at <= now() AND due_at > now() AND NOT id = ANY($2::uuid[]) ORDER BY warn_at LIMIT $1`,
        perform: (w) => this.warning(w),
      },
      {
        name: "ticket_timer",
        sql: `SELECT tenant_id::text, id::text, merchant_id::text, id::text AS ticket_id FROM tickets
               WHERE timer_at <= now() AND NOT id = ANY($2::uuid[]) ORDER BY timer_at LIMIT $1`,
        perform: (w) => asService(o.pool, w.tenant_id, w.merchant_id, (tx) => timeUp(tx, this.trace(w), w.id)),
      },
      {
        name: "delivery",
        sql: `SELECT tenant_id::text, message_id::text AS id, merchant_id::text, message_id::text AS ticket_id FROM message_deliveries
               WHERE status = 'queued' AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until <= now()) AND NOT message_id = ANY($2::uuid[])
               ORDER BY next_attempt_at LIMIT $1`,
        perform: (w) => this.deliver(w),
      },
    ];
  }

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

  /** One pass over every kind; returns the most pieces any kind had due. A failure on one never stops the others. */
  async once(signal?: AbortSignal): Promise<number> {
    const now = Date.now();
    const queue: { kind: Kind; w: Due }[] = [];
    let most = 0;
    for (const kind of this.kinds) {
      // By kind: a warning that fails must not hold back the same clock's breach.
      const resting = [...this.resting].filter(([key, r]) => r.until > now && key.startsWith(`${kind.name}:`)).map(([key]) => key.slice(kind.name.length + 1));
      const due = await this.o.maint.query<Due>(kind.sql, [BATCH, resting]);
      most = Math.max(most, due.rows.length);
      queue.push(...due.rows.map((w) => ({ kind, w })));
    }
    const lane = async () => {
      for (let x = queue.shift(); x !== undefined && signal?.aborted !== true; x = queue.shift()) {
        const { kind, w } = x;
        const piece = `${kind.name}:${w.id}`;
        try {
          await kind.perform(w);
          this.resting.delete(piece);
        } catch (err) {
          const tries = (this.resting.get(piece)?.tries ?? 0) + 1;
          this.resting.set(piece, { tries, until: Date.now() + Math.min(1_000 * 2 ** Math.min(tries, 10), MAX_BACKOFF_MS) });
          this.o.log.error({ err, kind: kind.name, tenant_id: w.tenant_id, id: w.id, tries }, "work failed; it will be tried again");
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, lane));
    return most;
  }

  private trace(w: Due): Trace {
    const id = uuidv4();
    return { tenantID: w.tenant_id, correlationID: id, causationID: id };
  }

  // -------------------------------------------------------------------------- SLA

  private breach(w: Due): Promise<void> {
    return asService(this.o.pool, w.tenant_id, w.merchant_id, async (tx) => {
      const t = await lockTicket(tx, w.ticket_id);
      if (t !== undefined) {
        await Clocks.of(tx, this.trace(w), t); // records every clock that has run out
      }
    });
  }

  private warning(w: Due): Promise<void> {
    return asService(this.o.pool, w.tenant_id, w.merchant_id, async (tx) => {
      const t = await lockTicket(tx, w.ticket_id);
      if (t !== undefined) {
        await warn(tx, this.trace(w), t, w.id);
      }
    });
  }

  // -------------------------------------------------------------------------- replies (SUP-5)

  /**
   * Leases the delivery, sends outside any transaction with the message's ID as the key, and records the
   * outcome. Without a definite answer the message is asked for again under the same key, less and less often.
   */
  private async deliver(w: Due): Promise<void> {
    const as = <T>(fn: (tx: Tx) => Promise<T>) => asService(this.o.pool, w.tenant_id, w.merchant_id, fn);
    const lease = this.o.cfg.callTimeoutMs * 2 + 30_000;
    const claimed = await as(async (tx) => {
      const res = await tx.query<{ ticket_id: string; attempts: number }>(
        `UPDATE message_deliveries SET lease_owner = $2::uuid, lease_until = now() + $3 * interval '1 millisecond', attempts = attempts + 1
          WHERE message_id = $1::uuid AND status = 'queued' AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until <= now())
          RETURNING ticket_id::text, attempts`,
        [w.id, this.owner, lease],
      );
      const row = res.rows[0];
      return row === undefined ? undefined : { ...row, mail: await this.compose(tx, w, row.ticket_id) };
    });
    if (claimed === undefined) {
      return;
    }
    const { mail, attempts, ticket_id } = claimed;
    const provider = this.o.provider;
    const out = mail === undefined ? undefined : await this.send(mail, w.id);
    try {
      await as(async (tx) => {
        const t = await lockTicket(tx, ticket_id); // first, as everywhere (§8.15)
        if (out?.kind === "unknown" && attempts < MAX_ATTEMPTS) {
          const wait = Math.min(this.o.cfg.retryBaseMs * 2 ** Math.min(attempts - 1, 20), MAX_BACKOFF_MS);
          await this.release(tx, w.id, `next_attempt_at = now() + $3 * interval '1 millisecond', last_error = $4`, [Math.round(wait), out.reason.slice(0, 200)]);
          return;
        }
        const status = out === undefined ? "skipped" : out.kind !== "accepted" ? "failed" : provider.simulated ? "simulated" : "sent";
        await this.release(tx, w.id, `status = $3, finished_at = now(), provider = $4, provider_message_id = $5, last_error = $6`, [
          status,
          out?.kind === "accepted" ? provider.name : null,
          out?.kind === "accepted" ? out.id.slice(0, 200) : null,
          out === undefined ? "no address" : out.kind === "refused" ? out.code.slice(0, 200) : out.kind === "unknown" ? "never confirmed" : null,
        ]);
        if (t !== undefined && status !== "sent" && status !== "simulated") {
          await note(tx, this.trace(w), t, out?.kind === "unknown" ? "reply_never_confirmed" : "reply_not_delivered", SYSTEM, { message_id: w.id, status });
        }
      });
    } catch (err) {
      if (err instanceof LeaseLost) {
        this.o.log.warn({ tenant_id: w.tenant_id, message_id: w.id }, "delivery lease lost: its new holder asks again with the same key");
        return;
      }
      throw err;
    }
    if (out !== undefined && out.kind !== "accepted") {
      this.o.log.warn({ tenant_id: w.tenant_id, message_id: w.id, attempts, outcome: out.kind }, "reply not accepted by the provider");
    }
  }

  /** Asks the provider, for no longer than the lease allows. No answer, or an error, is an unknown outcome. */
  private async send(mail: OutgoingMail, key: string): Promise<SendResult> {
    const done = new AbortController();
    try {
      return await Promise.race([
        this.o.provider.send(mail, key),
        sleep(this.o.cfg.callTimeoutMs * 2, done.signal).then((): SendResult => ({ kind: "unknown", reason: "timed out" })),
      ]);
    } catch (err) {
      return { kind: "unknown", reason: (err as Error).name };
    } finally {
      done.abort();
    }
  }

  private async release(tx: Tx, messageID: string, set: string, params: unknown[]): Promise<void> {
    const res = await tx.query(
      `UPDATE message_deliveries SET lease_owner = NULL, lease_until = NULL, ${set} WHERE message_id = $1::uuid AND lease_owner = $2::uuid AND status = 'queued'`,
      [messageID, this.owner, ...params],
    );
    if (res.rowCount === 0) {
      throw new LeaseLost();
    }
  }

  /** The email as it is now: the recipient is read when it is sent (SUP-5), and is undefined once erased. */
  private async compose(tx: Tx, w: Due, ticketID: string): Promise<OutgoingMail | undefined> {
    const { cfg } = this.o;
    const t = await loadTicket(tx, ticketID);
    const to = await requesterEmail(tx, cfg, w.tenant_id, ticketID);
    const m = (await tx.query<{ body_ciphertext: Buffer; body_key_ref: string }>(`SELECT body_ciphertext, body_key_ref FROM ticket_messages WHERE id = $1::uuid`, [w.id])).rows[0];
    if (t === undefined || m === undefined) {
      return undefined;
    }
    const known = (ref: string) => cfg.piiKeys.some((k) => k.ref === ref);
    const sealed = (await tx.query<{ ref: string; address: boolean }>(`SELECT pii_key_ref AS ref, requester_email_ciphertext IS NOT NULL AS address FROM tickets WHERE id = $1::uuid`, [t.id])).rows[0];
    if (sealed?.address === true && !(known(sealed.ref) && known(m.body_key_ref))) {
      // Keys are being rotated and this worker has the old set, or one was lost. Skipping would lose the reply for good.
      throw new Error("the reply is sealed with a key this worker does not have");
    }
    if (to === null) {
      return undefined;
    }
    const box = await tx.query<{ local_part: string }>(`SELECT local_part FROM support_mailboxes WHERE merchant_id = $1::uuid AND active ORDER BY id LIMIT 1`, [t.merchant_id]);
    const local = box.rows[0]?.local_part;
    return {
      to,
      replyTo: local === undefined ? undefined : `${local}+${ticketToken(cfg.lookupKey, "reply", w.tenant_id, t.id)}@${cfg.mailDomain}`,
      subject: `Re: ${await subjectOf(tx, cfg, w.tenant_id, t.id)} [#${t.number}]`,
      text: open(cfg.piiKeys, m.body_key_ref, w.tenant_id, "body", w.id, m.body_ciphertext),
      messageID: messageIDOf(w.id, cfg.mailDomain),
    };
  }
}
