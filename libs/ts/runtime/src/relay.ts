// The outbox relay, the twin of libs/go/outbox's: one advisory lock per shard (the same lock space,
// so a Go and a TypeScript relay never publish one shard at once), events published in id order with
// the same Kafka headers, marked published after the broker acknowledged them. A crash between the
// two re-sends a batch: delivery is at least once and consumers de-duplicate on the envelope id.
import type { Logger } from "pino";
import type { PoolClient } from "pg";
import type { Pool } from "./db.js";

export const SHARDS = 16;
const LOCK_BASE = 0x636f732d6f620000n; // "cos-ob" << 16

export interface OutboxMessage {
  topic: string;
  key: Buffer;
  value: Buffer;
  headers: Record<string, Buffer>;
}

/** What the relay needs from a Kafka producer: send a batch and resolve once acknowledged. */
export interface Publisher {
  send(messages: OutboxMessage[]): Promise<void>;
}

export interface RelayOptions {
  /** svc_maintenance: reads every tenant's outbox rows. */
  pool: Pool;
  publisher: Publisher;
  log: Logger;
  batch?: number;
  idleMs?: number;
}

export class Relay {
  private readonly batch: number;
  private readonly idleMs: number;

  constructor(private readonly o: RelayOptions) {
    // Each shard holds one pooled connection (and its advisory lock) for as long as it runs: a smaller
    // pool would leave shards waiting forever and their events unpublished.
    const max = (o.pool as { options?: { max?: number } }).options?.max;
    if (max !== undefined && max < SHARDS) {
      throw new Error(`the relay needs a pool of at least ${SHARDS} connections (one per shard); this one has ${max}`);
    }
    this.batch = o.batch ?? 500;
    this.idleMs = o.idleMs ?? 200;
  }

  /** Runs every shard until the signal aborts. */
  async run(signal: AbortSignal): Promise<void> {
    await Promise.all(Array.from({ length: SHARDS }, (_, s) => this.runShard(s, signal)));
  }

  private async runShard(shard: number, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.ownShard(shard, signal);
      } catch (err) {
        if (!signal.aborted) {
          this.o.log.warn({ err, shard }, "outbox shard");
          await sleep(2_000, signal);
        }
      }
    }
  }

  private async ownShard(shard: number, signal: AbortSignal): Promise<void> {
    const conn = await this.o.pool.connect();
    let broken: Error | undefined;
    // The pool stops listening once a client is checked out, and an "error" nobody hears (the database
    // restarted while the shard slept) ends the process. The next query fails and the shard starts over.
    const lost = (err: Error) => {
      broken = err;
    };
    conn.on("error", lost);
    try {
      const lock = (LOCK_BASE + BigInt(shard)).toString();
      const got = await conn.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock($1::bigint) AS ok`, [lock]);
      if (got.rows[0]?.ok !== true) {
        await sleep(5_000, signal); // another relay owns it; look again in case it died
        return;
      }
      try {
        while (!signal.aborted) {
          if ((await this.publishBatch(conn, shard)) === 0) {
            await sleep(this.idleMs, signal);
          }
        }
      } finally {
        try {
          await conn.query(`SELECT pg_advisory_unlock($1::bigint)`, [lock]);
        } catch (err) {
          // Never return a session that may still hold the shard to the pool: destroy it.
          broken = err instanceof Error ? err : new Error(String(err));
        }
      }
    } catch (err) {
      broken = err instanceof Error ? err : new Error(String(err));
      throw err;
    } finally {
      conn.off("error", lost);
      conn.release(broken);
    }
  }

  /** Publishes the shard's oldest unpublished events; returns how many. */
  async publishBatch(conn: PoolClient, shard: number): Promise<number> {
    const res = await conn.query<{ id: string; topic: string; partition_key: string; event_type: string; payload: Buffer; publish_attempts: number }>(
      `SELECT id::text, topic, partition_key, event_type, payload, publish_attempts FROM outbox_events
        WHERE shard = $1 AND published_at IS NULL ORDER BY id LIMIT $2`,
      [shard, this.batch],
    );
    const rows = res.rows;
    const first = rows[0];
    if (first === undefined) {
      return 0;
    }
    const ids = rows.map((r) => r.id);
    try {
      await this.o.publisher.send(
        rows.map((r) => ({
          topic: r.topic,
          key: Buffer.from(r.partition_key),
          value: r.payload,
          headers: { ce_type: Buffer.from(r.event_type), "content-type": Buffer.from("application/protobuf") },
        })),
      );
    } catch (err) {
      await conn.query(`UPDATE outbox_events SET publish_attempts = publish_attempts + 1 WHERE id = ANY($1::uuid[])`, [ids]);
      // A shard publishes in order, so an event the broker keeps refusing blocks the ones behind it
      // [OPEN: dead-letter parking with an alert]; until then, an error log from the fifth attempt.
      if (first.publish_attempts + 1 >= 5) {
        this.o.log.error(
          { err, shard, event_id: first.id, event_type: first.event_type, attempts: first.publish_attempts + 1 },
          "outbox event keeps failing; its shard is blocked",
        );
      }
      throw err;
    }
    await conn.query(`UPDATE outbox_events SET published_at = now() WHERE id = ANY($1::uuid[])`, [ids]);
    return rows.length;
  }
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}
