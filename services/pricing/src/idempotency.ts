// Idempotency-Key handling for console writes (Part 09 conventions), the twin of catalog's
// store.Idempotent. The first successful answer to a key is stored with a hash of the request and
// replayed for 24 hours; the same key with a different request is refused. Concurrent attempts
// with one key queue on an advisory lock, so the second sees the first's record instead of failing
// on what the first created. Only 2xx answers are stored: a refused request may be retried as is.
import { inTenant, sqlState, constraintOf, type Pool, type Tx } from "@commerceos/runtime";
import { ApiError, toJSON } from "./model.js";

export interface Answer {
  status: number;
  body: unknown;
}

const TTL = "24 hours";

class Raced extends Error {}

/** Printable ASCII, 8 to 255 characters: the bounds of idempotency_records. */
export function validKey(k: string): boolean {
  return /^[\x21-\x7e]{8,255}$/.test(k);
}

/**
 * Runs fn once per key. `mayReplay` runs before a stored answer is replayed and throws to refuse it;
 * `stored` turns the answer into what is kept (a gift card's code is shown once and never stored).
 */
export async function idempotent(
  pool: Pool,
  tenantID: string,
  scope: string,
  key: string,
  requestHash: Buffer,
  mayReplay: (tx: Tx) => Promise<void>,
  fn: (tx: Tx) => Promise<Answer>,
  stored: (a: Answer) => Answer = (a) => a,
): Promise<{ answer: Answer; replayed: boolean }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await inTenant(pool, tenantID, async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${tenantID}\n${scope}\n${key}`]);
        const prior = await tx.query<{ request_hash: Buffer; response_status: number; response_body: Buffer }>(
          `SELECT request_hash, response_status, response_body FROM idempotency_records
            WHERE tenant_id = $1 AND scope = $2 AND idempotency_key = $3 AND status = 'completed' AND expires_at > now()`,
          [tenantID, scope, key],
        );
        const row = prior.rows[0];
        if (row !== undefined) {
          if (!row.request_hash.equals(requestHash)) {
            throw new ApiError(422, "idempotency_key_reused", "this Idempotency-Key was used for a different request");
          }
          await mayReplay(tx);
          return { answer: { status: row.response_status, body: JSON.parse(row.response_body.toString("utf8")) as unknown }, replayed: true };
        }
        const answer = await fn(tx);
        if (answer.status >= 300) {
          return { answer, replayed: false };
        }
        const keep = stored(answer);
        const res = await tx.query(
          `INSERT INTO idempotency_records (tenant_id, scope, idempotency_key, request_hash, status, response_status, response_body, expires_at)
           VALUES ($1, $2, $3, $4, 'completed', $5, $6, now() + $7::interval)
           ON CONFLICT (tenant_id, scope, idempotency_key) DO UPDATE
              SET request_hash = EXCLUDED.request_hash, status = 'completed', response_status = EXCLUDED.response_status,
                  response_body = EXCLUDED.response_body, created_at = now(), expires_at = EXCLUDED.expires_at
            WHERE idempotency_records.expires_at <= now()`,
          [tenantID, scope, key, requestHash, keep.status, Buffer.from(toJSON(keep.body), "utf8"), TTL],
        );
        if (res.rowCount === 0) {
          throw new Raced(); // a live record appeared meanwhile: undo fn and replay it
        }
        return { answer, replayed: false };
      });
    } catch (err) {
      if (err instanceof Raced || (sqlState(err) === "23505" && constraintOf(err) === "idempotency_records_pkey")) {
        continue;
      }
      throw err;
    }
  }
  throw new Error("idempotency: the record kept changing");
}
