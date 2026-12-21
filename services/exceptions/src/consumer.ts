// Consumes recon.runs.v1. A live RunCompleted drives one finding sync; everything else on the topic
// is acknowledged and ignored:
//   - what-if runs never touch exceptions (they are previews, ADR-007);
//   - RunFailed changes nothing: a failed run leaves the last completed run's findings standing, and
//     a resolution waiting on a run is compensated by its saga deadline, not by an unrelated failure.
// Offsets are committed only after the sync committed, so a crash replays the event; the inbox makes
// the replay a no-op. Input that can never sync (malformed, not this tenant's file) is logged and
// skipped; anything else is retried with backoff, holding the partition, because skipping a run
// would leave exceptions wrong until the next one.
import { fromBinary } from "@bufbuild/protobuf";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { RunCompletedSchema, RunMode } from "@commerceos/contracts/recon/v1/events";
import type { Logger } from "pino";
import { sqlState } from "./db.js";
import { FindingsError } from "./findings.js";
import { UUID_RE } from "./model.js";
import { ObjectError } from "./objects.js";
import { sleep } from "./relay.js";
import { syncRun, type RunCompletedFact, type SyncDeps, type SyncOutcome } from "./sync.js";

export const RUNS_TOPIC = "recon.runs.v1";
export const RUN_COMPLETED = "commerceos.recon.run.completed.v1";

/** Input that can never be processed, however often it is retried. */
export class PoisonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoisonError";
  }
}

const MIN_SECONDS = 946_684_800n; // 2000-01-01
const MAX_SECONDS = 4_102_444_800n; // 2100-01-01

/** A protobuf Timestamp as PostgreSQL timestamptz text, to the microsecond PostgreSQL keeps. */
export function timestampText(ts: Timestamp | undefined, field: string): string {
  if (ts === undefined || ts.seconds <= 0n) {
    throw new PoisonError(`${field} is missing`);
  }
  if (ts.seconds < MIN_SECONDS || ts.seconds >= MAX_SECONDS) {
    throw new PoisonError(`${field} is outside 2000-2099`);
  }
  const d = new Date(Number(ts.seconds) * 1000);
  if (Number.isNaN(d.getTime()) || ts.nanos < 0 || ts.nanos > 999_999_999) {
    throw new PoisonError(`${field} is not a valid time`);
  }
  const micros = String(Math.floor(ts.nanos / 1000)).padStart(6, "0");
  return `${d.toISOString().slice(0, 19)}.${micros}Z`;
}

/** Decodes a recon.runs.v1 record; undefined for events exceptions ignores. */
export function decodeRunCompleted(value: Buffer): RunCompletedFact | undefined {
  let env;
  try {
    env = fromBinary(EnvelopeSchema, value);
  } catch (err) {
    throw new PoisonError(`undecodable envelope: ${(err as Error).message}`);
  }
  if (env.type !== RUN_COMPLETED) {
    return undefined;
  }
  let run;
  try {
    run = fromBinary(RunCompletedSchema, env.data);
  } catch (err) {
    throw new PoisonError(`undecodable RunCompleted ${env.id}: ${(err as Error).message}`);
  }
  if (run.mode !== RunMode.LIVE) {
    return undefined;
  }
  for (const [name, v] of [
    ["envelope id", env.id],
    ["tenant_id", env.tenantId],
    ["merchant_id", run.merchantId],
    ["scope_id", run.scopeId],
    ["run_id", run.runId],
  ] as const) {
    if (!UUID_RE.test(v)) {
      throw new PoisonError(`RunCompleted ${env.id}: ${name} ${JSON.stringify(v)} is not a lower-case UUID`);
    }
  }
  if (env.merchantId !== run.merchantId) {
    throw new PoisonError(`RunCompleted ${env.id}: envelope and payload disagree on the merchant`);
  }
  return {
    envelopeID: env.id,
    correlationID: env.correlationId === "" ? env.id : env.correlationId,
    tenantID: env.tenantId,
    merchantID: run.merchantId,
    scopeID: run.scopeId,
    runID: run.runId,
    findingsURI: run.findingsUri,
    findingsHash: run.findingsHash,
    asOf: timestampText(run.asOf, "as_of"),
    completedAt: timestampText(run.completedAt, "completed_at"),
  };
}

/** Whether a failure can never succeed on retry. */
export function isPoison(err: unknown): boolean {
  // SQLSTATE class 22 (data exception) means the event's values are invalid, not that the store is down.
  return (
    err instanceof PoisonError || err instanceof FindingsError || (err instanceof ObjectError && !err.retryable) || sqlState(err).startsWith("22")
  );
}

export interface RunRecord {
  value: Buffer;
  topic: string;
  partition: number;
  offset: bigint;
}

/**
 * Handles one record until it is done: synced, ignored, skipped as poison, or the signal aborted
 * (returns false: the caller must not commit).
 */
export async function handleRunRecord(deps: SyncDeps, log: Logger, rec: RunRecord, signal: AbortSignal): Promise<boolean> {
  const where = { topic: rec.topic, partition: rec.partition, offset: rec.offset.toString() };
  for (let attempt = 1; !signal.aborted; attempt++) {
    let fact: RunCompletedFact | undefined;
    try {
      fact = decodeRunCompleted(rec.value);
      if (fact === undefined) {
        return true;
      }
      const out: SyncOutcome = await syncRun(deps, fact);
      log.info(
        { ...where, run_id: fact.runID, scope_id: fact.scopeID, tenant_id: fact.tenantID, outcome: out.status, ...(out.status === "synced" ? out.counts : {}) },
        "findings sync",
      );
      return true;
    } catch (err) {
      if (isPoison(err)) {
        log.error({ ...where, err, run_id: fact?.runID }, "skipping a run event that can never sync");
        return true;
      }
      const delay = Math.min(1_000 * 2 ** Math.min(attempt - 1, 6), 60_000);
      const fields = { ...where, err, attempt, run_id: fact?.runID, retry_in_ms: delay };
      if (attempt >= 5) {
        log.error(fields, "findings sync keeps failing; the partition is held");
      } else {
        log.warn(fields, "findings sync failed; retrying");
      }
      await sleep(delay, signal);
    }
  }
  return false;
}
