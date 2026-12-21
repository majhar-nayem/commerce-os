// The audit writer's consumer loop for platform.audit.v1. Offsets are committed only after the entry
// committed, so a crash replays it and the inbox makes the replay a no-op. A request that can never
// become an entry (malformed, an action its source may not record, an unknown tenant) is logged and
// skipped; anything else is retried with backoff, holding the partition, because the chain must
// keep every service's entries in order and losing one would be a silent gap in the record.
import type { Pool } from "@commerceos/runtime";
import { sleep, sqlState } from "@commerceos/runtime";
import type { Logger } from "pino";
import { appendAudit, decodeAudit, PoisonAudit, type PartitionKeeper } from "./audit.js";

export const AUDIT_TOPIC = "platform.audit.v1";

export interface AuditRecord {
  value: Buffer;
  topic: string;
  partition: number;
  offset: bigint;
}

export function isPoison(err: unknown): boolean {
  // SQLSTATE class 22 (data exception) means the request's values are invalid, not that the store is down.
  return err instanceof PoisonAudit || sqlState(err).startsWith("22");
}

/** Handles one record until it is appended, a duplicate, skipped as poison, or the signal aborted (false). */
export async function handleAuditRecord(pool: Pool, partitions: PartitionKeeper, log: Logger, rec: AuditRecord, signal: AbortSignal): Promise<boolean> {
  const where = { topic: rec.topic, partition: rec.partition, offset: rec.offset.toString() };
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      const req = decodeAudit(rec.value);
      const out = await appendAudit(pool, req, partitions);
      log.debug({ ...where, event_id: req.env.id, tenant_id: req.env.tenantId, action: req.rec.action, outcome: out }, "audit entry");
      return true;
    } catch (err) {
      if (isPoison(err)) {
        log.error({ ...where, err }, "skipping an audit request that can never be recorded");
        return true;
      }
      const delay = Math.min(1_000 * 2 ** Math.min(attempt - 1, 6), 60_000);
      const fields = { ...where, err, attempt, retry_in_ms: delay };
      if (attempt >= 5) {
        log.error(fields, "audit append keeps failing; the partition is held");
      } else {
        log.warn(fields, "audit append failed; retrying");
      }
      await sleep(delay, signal);
    }
  }
  return false;
}
