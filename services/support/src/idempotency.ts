// Idempotency-Key handling for creates (Part 09 conventions), the twin of orders'. The first successful
// answer to a key is stored with a hash of the request and replayed for 24 hours; the same key with a
// different request is refused. Concurrent attempts with one key queue on an advisory lock, so the second
// sees the first's record. Only successful answers are stored: a refused request may be retried as is.
//
// An answer is kept in the clear, so what a create returns holds identifiers and no text or address.
import { createHmac } from "node:crypto";
import { constraintOf, sqlState, type Tx } from "@commerceos/runtime";
import { ApiError, toJSON } from "./model.js";

const TTL = "24 hours";

class Raced extends Error {}

/** Printable ASCII, 8 to 255 characters: the bounds of idempotency_records. */
export function validKey(k: string): boolean {
  return /^[\x21-\x7e]{8,255}$/.test(k);
}

/**
 * Runs fn once per key, in a transaction `run` opens as the caller. `mayReplay` runs before a stored answer
 * is replayed and throws to refuse it. The scope names the operation, its target and the caller, so nobody
 * replays an answer they were not given.
 */
export async function idempotent(
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  secret: Buffer,
  tenantID: string,
  scope: string,
  key: string | undefined,
  request: unknown,
  mayReplay: (tx: Tx) => Promise<void>,
  fn: (tx: Tx) => Promise<unknown>,
): Promise<{ body: unknown; replayed: boolean }> {
  if (key === undefined || key === "") {
    throw new ApiError(428, "idempotency_key_required", "send an Idempotency-Key: a retry of this request must not do it twice");
  }
  if (!validKey(key)) {
    throw new ApiError(400, "invalid_idempotency_key", "an Idempotency-Key is 8 to 255 printable ASCII characters");
  }
  // Keyed with a secret: the request holds a person's message, which a bare hash would let somebody guess.
  const requestHash = createHmac("sha256", secret).update(`${key}\n${toJSON(request)}`, "utf8").digest();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await run(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${tenantID}\n${scope}\n${key}`]);
        const prior = await tx.query<{ request_hash: Buffer; response_body: Buffer }>(
          `SELECT request_hash, response_body FROM idempotency_records
            WHERE tenant_id = $1 AND scope = $2 AND idempotency_key = $3 AND status = 'completed' AND expires_at > now()`,
          [tenantID, scope, key],
        );
        const row = prior.rows[0];
        if (row !== undefined) {
          if (!row.request_hash.equals(requestHash)) {
            throw new ApiError(422, "idempotency_key_reused", "this Idempotency-Key was used for a different request");
          }
          await mayReplay(tx);
          return { body: JSON.parse(row.response_body.toString("utf8")) as unknown, replayed: true };
        }
        const body = await fn(tx);
        const res = await tx.query(
          `INSERT INTO idempotency_records (tenant_id, scope, idempotency_key, request_hash, status, response_status, response_body, expires_at)
           VALUES ($1, $2, $3, $4, 'completed', 201, $5, now() + $6::interval)
           ON CONFLICT (tenant_id, scope, idempotency_key) DO UPDATE
              SET request_hash = EXCLUDED.request_hash, status = 'completed', response_status = EXCLUDED.response_status,
                  response_body = EXCLUDED.response_body, created_at = now(), expires_at = EXCLUDED.expires_at
            WHERE idempotency_records.expires_at <= now()`,
          [tenantID, scope, key, requestHash, Buffer.from(toJSON(body), "utf8"), TTL],
        );
        if (res.rowCount === 0) {
          throw new Raced(); // a live record appeared meanwhile: undo fn and replay it
        }
        return { body, replayed: false };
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
