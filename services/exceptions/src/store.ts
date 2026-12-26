// SQL shared by the finding sync, the workflow commands and the saga. Every function runs inside the
// caller's tenant transaction. Lock order everywhere: an exception row first, then its resolutions.
import { ResolutionFailedSchema } from "@commerceos/contracts/exceptions/v1/events";
import type { Tx } from "@commerceos/runtime";
import { appendOutbox, event, EventType, systemAudit, type Meta } from "./events.js";
import type { ResolutionStatus } from "./model.js";

export interface Transition {
  resolutionID: string;
  from: ResolutionStatus | null;
  to: ResolutionStatus;
}

/**
 * Appends to the resolutions' saga history. The caller holds each resolution's row lock, so the next
 * sequence number cannot race.
 */
export async function recordTransitions(tx: Tx, items: readonly Transition[], actor: string, cause: string): Promise<void> {
  if (items.length === 0) {
    return;
  }
  await tx.query(
    `INSERT INTO resolution_transitions (tenant_id, resolution_id, seq, from_status, to_status, actor, cause)
     SELECT app_current_tenant(), x.id,
            coalesce((SELECT max(t.seq) FROM resolution_transitions t WHERE t.resolution_id = x.id), 0) + 1,
            x.f, x.t, $4, $5
       FROM unnest($1::uuid[], $2::text[], $3::text[]) AS x (id, f, t)`,
    [items.map((i) => i.resolutionID), items.map((i) => i.from), items.map((i) => i.to), actor, cause],
  );
}

export interface FailedResolution {
  resolutionID: string;
  exceptionID: string;
  merchantID: string;
}

/**
 * Fails applying resolutions and sends their exceptions back to investigating (S2 compensation).
 * With `revoke`, the directive the resolution recorded is revoked by the saga sweeper next.
 * Returns the resolutions it failed; ones no longer applying are left alone.
 */
export async function failResolutions(
  tx: Tx,
  rows: readonly FailedResolution[],
  code: string,
  revoke: boolean,
  meta: Omit<Meta, "merchantID">,
  actor: string,
  cause: string,
): Promise<FailedResolution[]> {
  if (rows.length === 0) {
    return [];
  }
  const res = await tx.query<{ id: string }>(
    `UPDATE exception_resolutions
        SET status = 'failed', failure_code = $2, updated_at = now(), version = version + 1,
            next_attempt_at = CASE WHEN $3 AND directive_id IS NOT NULL THEN now() END, apply_attempts = 0
      WHERE id = ANY($1::uuid[]) AND status = 'applying'
      RETURNING id::text`,
    [rows.map((r) => r.resolutionID), code, revoke],
  );
  const failed = new Set(res.rows.map((r) => r.id));
  const done = rows.filter((r) => failed.has(r.resolutionID));
  await tx.query(
    `UPDATE exceptions SET status = 'investigating', version = version + 1, updated_at = now()
      WHERE id = ANY($1::uuid[]) AND status = 'applying'`,
    [done.map((r) => r.exceptionID)],
  );
  await recordTransitions(
    tx,
    done.map((r) => ({ resolutionID: r.resolutionID, from: "applying", to: "failed" })),
    actor,
    cause,
  );
  await appendOutbox(
    tx,
    done.flatMap((r) => [
      event({ ...meta, merchantID: r.merchantID }, EventType.failed, ResolutionFailedSchema, {
        resolutionId: r.resolutionID,
        exceptionId: r.exceptionID,
        merchantId: r.merchantID,
        failureCode: code,
      }),
      systemAudit({ ...meta, merchantID: r.merchantID }, {
        action: "resolution.failed",
        subjectType: "resolution",
        subjectID: r.resolutionID,
        details: { exception_id: r.exceptionID, failure_code: code },
      }),
    ]),
  );
  return done;
}

/** Whether a principal holds one of the roles for the merchant (or tenant-wide), per the replica. */
export async function hasRole(tx: Tx, principalType: string, principalID: string, merchantID: string, roles: readonly string[]): Promise<boolean> {
  const res = await tx.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM replica_role_bindings
        WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked
          AND role = ANY($3) AND (merchant_id IS NULL OR merchant_id = $4::uuid)) AS ok`,
    [principalType, principalID, roles, merchantID],
  );
  return res.rows[0]?.ok === true;
}

export interface MerchantPolicy {
  reportingCurrency: string;
  approvalThresholdMinor: bigint;
}

/** The merchant's approval settings from the tenancy replica, or undefined before it arrives. */
export async function merchantPolicy(tx: Tx, merchantID: string): Promise<MerchantPolicy | undefined> {
  const res = await tx.query<{ reporting_currency: string; approval_threshold_minor: bigint }>(
    `SELECT reporting_currency, approval_threshold_minor FROM replica_merchants WHERE id = $1::uuid AND status = 'active'`,
    [merchantID],
  );
  const row = res.rows[0];
  return row === undefined
    ? undefined
    : { reportingCurrency: row.reporting_currency, approvalThresholdMinor: row.approval_threshold_minor };
}
