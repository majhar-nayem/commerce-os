// Finding sync (WF-11, E1): makes a scope's exceptions reflect its latest completed live run exactly.
// One RunCompleted is one transaction: the findings file is read and verified first, then every
// change (opened, occurred, reopened, auto-resolved, saga outcomes), the watermark, the inbox row and
// the outbox events commit together or not at all.
import {
  ExceptionOccurredSchema,
  ExceptionOpenedSchema,
  ExceptionReopenedSchema,
  ExceptionResolvedSchema,
  FindingsSyncedSchema,
} from "@commerceos/contracts/exceptions/v1/events";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { inTenant, type Pool, type Tx } from "@commerceos/runtime";
import { appendOutbox, event, EventType, systemAudit, type Meta, type OutboxRow } from "./events.js";
import { FindingsError, parseFindings, stage, type Staged } from "./findings.js";
import type { ObjectReader } from "./objects.js";
import { failResolutions, recordTransitions } from "./store.js";

/** The inbox consumer name for recon.runs.v1. */
export const RUNS_CONSUMER = "exceptions.recon-runs";

/** A live run's RunCompleted, as the consumer decoded it. Times are PostgreSQL timestamptz text. */
export interface RunCompletedFact {
  envelopeID: string;
  correlationID: string;
  tenantID: string;
  merchantID: string;
  scopeID: string;
  runID: string;
  findingsURI: string;
  findingsHash: string;
  asOf: string;
  completedAt: string;
}

export interface SyncCounts {
  findings: number;
  opened: number;
  occurred: number;
  reopened: number;
  autoResolved: number;
  suppressed: number;
  resolutionsApplied: number;
  resolutionsFailed: number;
}

export type SyncOutcome = { status: "synced"; counts: SyncCounts } | { status: "duplicate" } | { status: "stale" };

export interface SyncDeps {
  pool: Pool;
  objects: ObjectReader;
  findingsMaxBytes: number;
}

const STAGE_CHUNK = 5000;
/** How far a run's completed_at may be ahead of this service's clock. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const TERMINAL = `('resolved', 'dismissed')`;

/**
 * Syncs one live run. The findings object must be the tenant's own, content-addressed findings file
 * named by the event: anything else is refused before the store is touched.
 */
export async function syncRun(deps: SyncDeps, f: RunCompletedFact): Promise<SyncOutcome> {
  if (!/^[0-9a-f]{64}$/.test(f.findingsHash) || f.findingsURI !== `recon/${f.tenantID}/findings/${f.findingsHash}`) {
    throw new FindingsError(`findings_uri ${JSON.stringify(f.findingsURI)} is not this tenant's findings file for its hash`);
  }
  // recon stamps completed_at when it commits the run, so a run "from the future" is forged or
  // corrupt: refuse it rather than let it override every later run's watermark.
  const skewMs = Date.parse(f.completedAt) - Date.now();
  if (!(skewMs <= MAX_CLOCK_SKEW_MS) || Date.parse(f.asOf) > Date.parse(f.completedAt)) {
    throw new FindingsError(`run ${f.runID} completed_at ${f.completedAt} / as_of ${f.asOf} is ahead of this clock or out of order`);
  }
  const buf = await deps.objects.readVerified(f.findingsURI, f.findingsHash, deps.findingsMaxBytes);
  const findings = parseFindings(buf);
  const staged = stage(findings);
  const meta: Meta = { tenantID: f.tenantID, merchantID: f.merchantID, correlationID: f.correlationID, causationID: f.envelopeID };

  return inTenant(deps.pool, f.tenantID, async (tx) => {
    // One sync per scope at a time, whatever the partitioning upstream.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('exceptions.sync:' || $1, 0))`, [f.scopeID]);
    const inbox = await tx.query(`INSERT INTO inbox_messages (consumer, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
      RUNS_CONSUMER,
      f.envelopeID,
    ]);
    if (inbox.rowCount === 0) {
      return { status: "duplicate" };
    }
    const mark = await tx.query<{ merchant_id: string; stale: boolean }>(
      `SELECT merchant_id::text, ($2::timestamptz, $3::uuid) <= (last_completed_at, last_run_id) AS stale
         FROM scope_syncs WHERE scope_id = $1::uuid`,
      [f.scopeID, f.completedAt, f.runID],
    );
    const prev = mark.rows[0];
    if (prev !== undefined && prev.merchant_id !== f.merchantID) {
      throw new FindingsError(`scope ${f.scopeID} belongs to merchant ${prev.merchant_id}, the event says ${f.merchantID}`);
    }
    if (prev?.stale === true) {
      return { status: "stale" }; // an older run, delivered late: the newer one already decided
    }

    await stageFindings(tx, staged);
    const out: OutboxRow[] = [];
    const counts: SyncCounts = {
      findings: findings.length,
      opened: 0,
      occurred: 0,
      reopened: 0,
      autoResolved: 0,
      suppressed: 0,
      resolutionsApplied: 0,
      resolutionsFailed: 0,
    };
    const args = [f.scopeID, f.runID, f.asOf];

    // 1. Still open: one more occurrence. A snooze that has run out while the problem is still
    //    there ends (WF-11 A2). Unchanged occurrences add a row, not an event.
    const occurred = await tx.query<{ id: string; severity: string; amount_minor: bigint; currency: string; age: number; changed: boolean }>(
      `WITH upd AS (
         UPDATE exceptions e
            SET last_run_id = $2::uuid, last_seen_at = $3::timestamptz, occurrence_count = e.occurrence_count + 1,
                amount_minor = s.amount_minor, severity = s.severity, subject_refs = s.subject_refs,
                finding_kind = s.finding_kind, finding_reason = s.finding_reason, last_age_days = s.age_days,
                status = CASE WHEN e.status = 'snoozed' AND e.snoozed_until <= $3::timestamptz THEN 'open' ELSE e.status END,
                snoozed_until = CASE WHEN e.status = 'snoozed' AND e.snoozed_until <= $3::timestamptz THEN NULL ELSE e.snoozed_until END,
                -- What a person sees changed (amount, severity, records, snooze): stale versions must fail.
                version = e.version + CASE WHEN (e.status = 'snoozed' AND e.snoozed_until <= $3::timestamptz)
                                            OR e.amount_minor <> s.amount_minor OR e.severity <> s.severity
                                            OR e.subject_refs <> s.subject_refs THEN 1 ELSE 0 END,
                updated_at = now()
           FROM pg_temp.staged s
          WHERE e.scope_id = $1::uuid AND e.fingerprint = s.fingerprint AND e.status NOT IN ${TERMINAL}
         RETURNING WITH (OLD AS o, NEW AS n) n.id, n.severity, n.amount_minor, n.currency, n.last_age_days,
                   (o.amount_minor <> n.amount_minor OR o.severity <> n.severity) AS changed),
       occ AS (
         INSERT INTO exception_occurrences (tenant_id, exception_id, run_id, amount_minor, age_days, observed_at)
         SELECT app_current_tenant(), id, $2::uuid, amount_minor, last_age_days, $3::timestamptz FROM upd
         ON CONFLICT DO NOTHING)
       SELECT id::text, severity, amount_minor, currency, last_age_days AS age, changed FROM upd`,
      args,
    );
    counts.occurred = occurred.rowCount ?? 0;
    for (const r of occurred.rows.filter((r) => r.changed)) {
      out.push(
        event(meta, EventType.occurred, ExceptionOccurredSchema, {
          exceptionId: r.id,
          merchantId: f.merchantID,
          runId: f.runID,
          severity: r.severity,
          amountMinor: r.amount_minor,
          currency: r.currency,
          ageDays: r.age,
        }),
      );
    }
    await tx.query(
      `DELETE FROM pg_temp.staged s USING exceptions e
        WHERE e.scope_id = $1::uuid AND e.fingerprint = s.fingerprint AND e.status NOT IN ${TERMINAL}`,
      [f.scopeID],
    );

    // 2. Suppressed (WF-11 A1, §5.7.3): a false-positive dismissal that has not expired hides the
    //    same problem at the same amount. A changed amount is new information and reopens it.
    const suppressed = await tx.query(
      `DELETE FROM pg_temp.staged s USING fingerprint_suppressions x, exception_resolutions r, exceptions d
        WHERE x.scope_id = $1::uuid AND x.fingerprint = s.fingerprint AND x.expires_at > $2::timestamptz
          AND r.tenant_id = x.tenant_id AND r.id = x.resolution_id
          AND d.tenant_id = r.tenant_id AND d.id = r.exception_id AND d.amount_minor = s.amount_minor`,
      [f.scopeID, f.asOf],
    );
    counts.suppressed = suppressed.rowCount ?? 0;

    // 3. Closed before and back again: the latest closed exception for the fingerprint reopens,
    //    keeping its history in one place.
    const reopened = await tx.query<{ id: string; amount_minor: bigint; currency: string; severity: string }>(
      `WITH last AS (
         SELECT DISTINCT ON (e.fingerprint) e.id, e.fingerprint
           FROM exceptions e JOIN pg_temp.staged s ON s.fingerprint = e.fingerprint
          WHERE e.scope_id = $1::uuid AND e.status IN ${TERMINAL}
          ORDER BY e.fingerprint, e.closed_at DESC, e.id DESC),
       pick AS (SELECT l.id, s.* FROM last l JOIN pg_temp.staged s ON s.fingerprint = l.fingerprint),
       upd AS (
         UPDATE exceptions e
            SET status = 'reopened', closed_reason = NULL, closed_at = NULL, current_resolution_id = NULL,
                last_run_id = $2::uuid, last_seen_at = $3::timestamptz, occurrence_count = e.occurrence_count + 1,
                amount_minor = p.amount_minor, severity = p.severity, subject_refs = p.subject_refs,
                finding_kind = p.finding_kind, finding_reason = p.finding_reason, last_age_days = p.age_days,
                version = e.version + 1, updated_at = now()
           FROM pick p WHERE e.id = p.id
         RETURNING e.id, e.amount_minor, e.currency, e.severity, e.last_age_days),
       occ AS (
         INSERT INTO exception_occurrences (tenant_id, exception_id, run_id, amount_minor, age_days, observed_at)
         SELECT app_current_tenant(), id, $2::uuid, amount_minor, last_age_days, $3::timestamptz FROM upd
         ON CONFLICT DO NOTHING)
       SELECT id::text, amount_minor, currency, severity FROM upd`,
      args,
    );
    counts.reopened = reopened.rowCount ?? 0;
    // A dismissal that the problem outgrew ends with the reopen: it must not hide a later recurrence
    // at the new amount.
    await tx.query(
      `UPDATE fingerprint_suppressions x SET expires_at = clock_timestamp()
         FROM exceptions e
        WHERE e.id = ANY($2::uuid[]) AND x.scope_id = $1::uuid AND x.fingerprint = e.fingerprint
          AND x.expires_at > clock_timestamp()`,
      [f.scopeID, reopened.rows.map((r) => r.id)],
    );
    for (const r of reopened.rows) {
      out.push(
        event(meta, EventType.reopened, ExceptionReopenedSchema, {
          exceptionId: r.id,
          merchantId: f.merchantID,
          cause: "fingerprint_reappeared",
          runId: f.runID,
          amountMinor: r.amount_minor,
          currency: r.currency,
          severity: r.severity,
        }),
      );
    }
    await tx.query(`DELETE FROM pg_temp.staged s USING exceptions e WHERE e.scope_id = $1::uuid AND e.fingerprint = s.fingerprint`, [f.scopeID]);

    // 4. New problems.
    const opened = await tx.query<{ id: string; fingerprint: string; type: string; severity: string; amount_minor: bigint; currency: string; opened_at: Date }>(
      `WITH ins AS (
         INSERT INTO exceptions (tenant_id, merchant_id, scope_id, fingerprint, type, severity, amount_minor, currency,
                                 subject_refs, first_run_id, last_run_id, first_seen_at, last_seen_at,
                                 finding_kind, finding_reason, last_age_days)
         SELECT app_current_tenant(), $4::uuid, $1::uuid, fingerprint, type, severity, amount_minor, currency,
                subject_refs, $2::uuid, $2::uuid, $3::timestamptz, $3::timestamptz, finding_kind, finding_reason, age_days
           FROM pg_temp.staged ORDER BY fingerprint
         RETURNING id, fingerprint, type, severity, amount_minor, currency, last_age_days, opened_at),
       occ AS (
         INSERT INTO exception_occurrences (tenant_id, exception_id, run_id, amount_minor, age_days, observed_at)
         SELECT app_current_tenant(), id, $2::uuid, amount_minor, last_age_days, $3::timestamptz FROM ins)
       SELECT id::text, encode(fingerprint, 'hex') AS fingerprint, type, severity, amount_minor, currency, opened_at FROM ins`,
      [...args, f.merchantID],
    );
    counts.opened = opened.rowCount ?? 0;
    for (const r of opened.rows) {
      out.push(
        event(meta, EventType.opened, ExceptionOpenedSchema, {
          exceptionId: r.id,
          merchantId: f.merchantID,
          scopeId: f.scopeID,
          fingerprint: r.fingerprint,
          type: r.type,
          severity: r.severity,
          amountMinor: r.amount_minor,
          currency: r.currency,
          runId: f.runID,
          openedAt: timestampFromDate(r.opened_at),
        }),
      );
    }

    // 5. Gone from this run: resolved by reconciliation (E1). Exceptions mid-saga (applying) wait
    //    for their own outcome below; a pending proposal for a problem that went away is revoked.
    const resolved = await tx.query<{ id: string; was: string }>(
      `UPDATE exceptions e
          SET status = 'resolved', closed_reason = 'resolved_by_reconciliation', closed_at = clock_timestamp(),
              snoozed_until = NULL, version = e.version + 1, updated_at = now()
        WHERE e.scope_id = $1::uuid AND e.last_run_id <> $2::uuid
          AND e.status IN ('open', 'assigned', 'investigating', 'snoozed', 'reopened', 'pending_approval')
        RETURNING WITH (OLD AS o) e.id::text, o.status AS was`,
      [f.scopeID, f.runID],
    );
    counts.autoResolved = resolved.rowCount ?? 0;
    for (const r of resolved.rows) {
      out.push(
        event(meta, EventType.resolved, ExceptionResolvedSchema, {
          exceptionId: r.id,
          merchantId: f.merchantID,
          closedReason: "resolved_by_reconciliation",
          runId: f.runID,
        }),
      );
    }
    const pending = resolved.rows.filter((r) => r.was === "pending_approval").map((r) => r.id);
    if (pending.length > 0) {
      const revoked = await tx.query<{ id: string; exception_id: string }>(
        `UPDATE exception_resolutions SET status = 'revoked', updated_at = now(), version = version + 1
          WHERE exception_id = ANY($1::uuid[]) AND status = 'pending_approval' RETURNING id::text, exception_id::text`,
        [pending],
      );
      await recordTransitions(
        tx,
        revoked.rows.map((r) => ({ resolutionID: r.id, from: "pending_approval", to: "revoked" })),
        "system",
        `run ${f.runID} no longer shows the problem`,
      );
      await appendOutbox(
        tx,
        revoked.rows.map((r) =>
          systemAudit(meta, {
            action: "resolution.revoked",
            subjectType: "resolution",
            subjectID: r.id,
            details: { exception_id: r.exception_id, run_id: f.runID },
          }),
        ),
      );
    }

    // 6. Saga S2: a run whose as_of is at or after a directive's creation reflects it. The problem
    //    gone means the resolution worked; still there means it did not, and is compensated.
    await settleSagas(tx, f, meta, counts);

    await tx.query(
      `INSERT INTO scope_syncs (tenant_id, scope_id, merchant_id, last_run_id, last_completed_at, last_as_of, findings_hash, findings_count)
       VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::timestamptz, decode($6, 'hex'), $7)
       ON CONFLICT (tenant_id, scope_id) DO UPDATE
         SET last_run_id = EXCLUDED.last_run_id, last_completed_at = EXCLUDED.last_completed_at,
             last_as_of = EXCLUDED.last_as_of, findings_hash = EXCLUDED.findings_hash,
             findings_count = EXCLUDED.findings_count, synced_at = now()`,
      [f.scopeID, f.merchantID, f.runID, f.completedAt, f.asOf, f.findingsHash, findings.length],
    );
    out.push(
      event(meta, EventType.synced, FindingsSyncedSchema, {
        runId: f.runID,
        scopeId: f.scopeID,
        merchantId: f.merchantID,
        findings: counts.findings,
        opened: counts.opened,
        occurred: counts.occurred,
        reopened: counts.reopened,
        autoResolved: counts.autoResolved,
        suppressed: counts.suppressed,
        resolutionsApplied: counts.resolutionsApplied,
        resolutionsFailed: counts.resolutionsFailed,
      }),
    );
    await appendOutbox(tx, out);
    return { status: "synced", counts };
  });
}

async function stageFindings(tx: Tx, staged: readonly Staged[]): Promise<void> {
  await tx.query(
    `CREATE TEMP TABLE staged (
       fingerprint    bytea PRIMARY KEY,
       type           text NOT NULL,
       finding_kind   text NOT NULL,
       finding_reason text,
       severity       text NOT NULL,
       amount_minor   bigint NOT NULL,
       currency       char(3) NOT NULL,
       age_days       int NOT NULL,
       subject_refs   jsonb NOT NULL
     ) ON COMMIT DROP`,
  );
  for (let i = 0; i < staged.length; i += STAGE_CHUNK) {
    const c = staged.slice(i, i + STAGE_CHUNK);
    await tx.query(
      `INSERT INTO pg_temp.staged
       SELECT decode(f, 'hex'), t, k, r, s, a, c, d, j::jsonb
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::int[], $9::text[])
              AS x (f, t, k, r, s, a, c, d, j)`,
      [
        c.map((s) => s.fingerprint),
        c.map((s) => s.type),
        c.map((s) => s.findingKind),
        c.map((s) => s.findingReason),
        c.map((s) => s.severity),
        c.map((s) => s.amountMinor.toString()),
        c.map((s) => s.currency),
        c.map((s) => s.ageDays),
        c.map((s) => JSON.stringify(s.subjects)),
      ],
    );
  }
  await tx.query(`ANALYZE pg_temp.staged`);
}

async function settleSagas(tx: Tx, f: RunCompletedFact, meta: Meta, counts: SyncCounts): Promise<void> {
  // Exceptions first, then their resolutions: the lock order every path uses.
  await tx.query(`SELECT 1 FROM exceptions WHERE scope_id = $1::uuid AND status = 'applying' ORDER BY id FOR UPDATE`, [f.scopeID]);
  const due = await tx.query<{ id: string; exception_id: string; present: boolean }>(
    `SELECT r.id::text, r.exception_id::text, e.last_run_id = $2::uuid AS present
       FROM exception_resolutions r JOIN exceptions e ON e.tenant_id = r.tenant_id AND e.id = r.exception_id
      WHERE e.scope_id = $1::uuid AND e.status = 'applying' AND r.status = 'applying'
        AND r.directive_recorded_at IS NOT NULL AND r.directive_recorded_at <= $3::timestamptz
      ORDER BY r.id FOR UPDATE OF r`,
    [f.scopeID, f.runID, f.asOf],
  );
  const worked = due.rows.filter((r) => !r.present);
  const failed = due.rows.filter((r) => r.present);
  if (worked.length > 0) {
    await tx.query(
      `UPDATE exception_resolutions SET status = 'applied', updated_at = now(), version = version + 1, next_attempt_at = NULL
        WHERE id = ANY($1::uuid[])`,
      [worked.map((r) => r.id)],
    );
    await tx.query(
      `UPDATE exceptions SET status = 'resolved', closed_reason = 'resolved_by_resolution', closed_at = clock_timestamp(),
              version = version + 1, updated_at = now()
        WHERE id = ANY($1::uuid[])`,
      [worked.map((r) => r.exception_id)],
    );
    await recordTransitions(
      tx,
      worked.map((r) => ({ resolutionID: r.id, from: "applying", to: "applied" })),
      "system",
      `run ${f.runID} reflects the directive and no longer shows the problem`,
    );
    await appendOutbox(
      tx,
      worked.flatMap((r) => [
        event(meta, EventType.resolved, ExceptionResolvedSchema, {
          exceptionId: r.exception_id,
          merchantId: f.merchantID,
          closedReason: "resolved_by_resolution",
          runId: f.runID,
          resolutionId: r.id,
        }),
        systemAudit(meta, {
          action: "resolution.applied",
          subjectType: "resolution",
          subjectID: r.id,
          details: { exception_id: r.exception_id, run_id: f.runID },
        }),
      ]),
    );
  }
  const compensated = await failResolutions(
    tx,
    failed.map((r) => ({ resolutionID: r.id, exceptionID: r.exception_id, merchantID: f.merchantID })),
    "effect_not_observed",
    true,
    meta,
    "system",
    `run ${f.runID} reflects the directive but still shows the problem`,
  );
  counts.resolutionsApplied = worked.length;
  counts.resolutionsFailed = compensated.length;
}
