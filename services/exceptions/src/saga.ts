// Saga S2's driver (WF-13). A resolution enters `applying` in the transaction that authorised it;
// this sweeper then does the steps that need recon, never holding a transaction across the call:
//   record   - send the directive (idempotent per resolution in recon), retried until recon answers;
//   deadline - a recorded directive no run has reflected in time is compensated;
//   revoke   - a failed resolution's directive is revoked (idempotent per directive in recon).
// The run that reflects a directive is judged by the finding sync (sync.ts), not here.
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ResolutionApplyingSchema } from "@commerceos/contracts/exceptions/v1/events";
import type { Logger } from "pino";
import { inTenant, type Pool, type Tx } from "@commerceos/runtime";
import { appendOutbox, event, EventType, systemAudit } from "./events.js";
import { DIRECTIVE_KIND, isEngineKind, type ResolutionKind } from "./model.js";
import type { DirectiveRequest, ReconDirectives } from "./recon-client.js";
import { failResolutions } from "./store.js";

export interface SagaDeps {
  pool: Pool;
  /** svc_maintenance: lists due resolutions across tenants, and nothing else. */
  maint: Pool;
  recon: ReconDirectives;
  log: Logger;
  deadlineMs: number;
  batch?: number;
}

export interface TickResult {
  recorded: number;
  refused: number;
  retried: number;
  expired: number;
  revoked: number;
}

/** How long a claimed step is hidden from other sweepers while it calls recon. */
const CLAIM = "2 minutes";

/** Backoff after an unanswered call: 5 s doubling, at most 5 minutes. */
export function backoffMs(attempts: number): number {
  return Math.min(5_000 * 2 ** Math.max(0, Math.min(attempts - 1, 10)), 300_000);
}

interface Claimed {
  tenantID: string;
  resolutionID: string;
  exceptionID: string;
  merchantID: string;
  scopeID: string;
  author: string;
  attempts: number;
  request: DirectiveRequest;
}

interface ResolutionRow {
  id: string;
  exception_id: string;
  kind: ResolutionKind;
  status: string;
  reason_code: string;
  note: string | null;
  parameters: { record_ids?: string[]; record_revisions?: Record<string, number> };
  proposed_by: string;
  approved_by: string | null;
  directive_id: string | null;
  revoke_directive_id: string | null;
  failure_code: string | null;
  apply_attempts: number;
  due: boolean;
  expired: boolean;
  scope_id: string;
  merchant_id: string;
}

export class Saga {
  constructor(private readonly d: SagaDeps) {}

  private signal: AbortSignal | undefined;

  /**
   * One pass over every kind of due work. Errors on one resolution never stop the others; an aborted
   * signal stops between resolutions and cancels the recon call in flight (it is retried later).
   */
  async tick(signal?: AbortSignal): Promise<TickResult> {
    this.signal = signal;
    const r: TickResult = { recorded: 0, refused: 0, retried: 0, expired: 0, revoked: 0 };
    const limit = this.d.batch ?? 50;
    for (const [t, id] of await this.due(
      `status = 'applying' AND directive_id IS NULL AND next_attempt_at <= now() ORDER BY next_attempt_at`,
      limit,
    )) {
      if (signal?.aborted) {
        break;
      }
      await this.guard(id, async () => {
        const out = await this.record(t, id);
        if (out !== undefined) {
          r[out] += 1;
        }
      });
    }
    for (const [t, id] of await this.due(`status = 'applying' AND saga_deadline < now() ORDER BY saga_deadline`, limit)) {
      if (signal?.aborted) {
        break;
      }
      await this.guard(id, async () => {
        r.expired += (await this.expire(t, id)) ? 1 : 0;
      });
    }
    for (const [t, id] of await this.due(
      `status = 'failed' AND directive_id IS NOT NULL AND revoke_directive_id IS NULL AND next_attempt_at <= now()
       ORDER BY next_attempt_at`,
      limit,
    )) {
      if (signal?.aborted) {
        break;
      }
      await this.guard(id, async () => {
        r.revoked += (await this.revoke(t, id)) ? 1 : 0;
      });
    }
    return r;
  }

  private async due(where: string, limit: number): Promise<[string, string][]> {
    const res = await this.d.maint.query<{ tenant_id: string; id: string }>(
      `SELECT tenant_id::text, id::text FROM exception_resolutions WHERE ${where} LIMIT $1`,
      [limit],
    );
    return res.rows.map((x) => [x.tenant_id, x.id]);
  }

  private async guard(resolutionID: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.d.log.error({ err, resolution_id: resolutionID }, "saga step failed; it will be retried");
    }
  }

  /** Locks a resolution's exception, then the resolution, and reads both. */
  private async lock(tx: Tx, resolutionID: string): Promise<ResolutionRow | undefined> {
    const owner = await tx.query<{ exception_id: string }>(`SELECT exception_id::text FROM exception_resolutions WHERE id = $1::uuid`, [
      resolutionID,
    ]);
    const exceptionID = owner.rows[0]?.exception_id;
    if (exceptionID === undefined) {
      return undefined;
    }
    await tx.query(`SELECT 1 FROM exceptions WHERE id = $1::uuid FOR UPDATE`, [exceptionID]);
    const res = await tx.query<ResolutionRow>(
      `SELECT r.id::text, r.exception_id::text, r.kind, r.status, r.reason_code, r.note, r.parameters,
              r.proposed_by::text, r.approved_by::text, r.directive_id::text, r.revoke_directive_id::text,
              r.failure_code, r.apply_attempts, coalesce(r.next_attempt_at <= now(), false) AS due,
              coalesce(r.saga_deadline < now(), false) AS expired, e.scope_id::text, e.merchant_id::text
         FROM exception_resolutions r JOIN exceptions e ON e.tenant_id = r.tenant_id AND e.id = r.exception_id
        WHERE r.id = $1::uuid FOR UPDATE OF r`,
      [resolutionID],
    );
    return res.rows[0];
  }

  /** Claims a step: hides it from other sweepers for a while and counts the attempt. */
  private async claim(tx: Tx, row: ResolutionRow, tenantID: string, request: DirectiveRequest): Promise<Claimed> {
    await tx.query(
      `UPDATE exception_resolutions SET next_attempt_at = now() + interval '${CLAIM}', apply_attempts = apply_attempts + 1
        WHERE id = $1::uuid`,
      [row.id],
    );
    return {
      tenantID,
      resolutionID: row.id,
      exceptionID: row.exception_id,
      merchantID: row.merchant_id,
      scopeID: row.scope_id,
      // The person who authorised the effect records it: the approver, or a proposer allowed to apply.
      author: row.approved_by ?? row.proposed_by,
      attempts: row.apply_attempts + 1,
      request,
    };
  }

  private async record(tenantID: string, resolutionID: string): Promise<"recorded" | "refused" | "retried" | undefined> {
    const c = await inTenant(this.d.pool, tenantID, async (tx) => {
      const row = await this.lock(tx, resolutionID);
      if (row === undefined || row.status !== "applying" || row.directive_id !== null || !row.due || !isEngineKind(row.kind)) {
        return undefined;
      }
      const note = row.note === null ? "" : ` - ${row.note}`;
      return this.claim(tx, row, tenantID, {
        kind: DIRECTIVE_KIND[row.kind],
        subjects: row.parameters.record_ids ?? [],
        ...(row.parameters.record_revisions === undefined ? {} : { subject_revisions: row.parameters.record_revisions }),
        justification: `exceptions resolution ${row.id} (${row.kind}): ${row.reason_code}${note}`.slice(0, 2000),
        resolution_id: row.id,
      });
    });
    if (c === undefined) {
      return undefined;
    }
    const res = await this.d.recon.record(c.tenantID, c.author, c.scopeID, c.request, c.resolutionID, this.signal);
    return inTenant(this.d.pool, tenantID, async (tx) => {
      const row = await this.lock(tx, resolutionID);
      if (row === undefined || row.status !== "applying" || row.directive_id !== null) {
        return undefined;
      }
      const meta = { tenantID, correlationID: c.resolutionID, causationID: "" };
      switch (res.outcome) {
        case "recorded": {
          const upd = await tx.query<{ saga_deadline: Date }>(
            `UPDATE exception_resolutions
                SET directive_id = $2::uuid, directive_recorded_at = $3::timestamptz, next_attempt_at = NULL,
                    -- From now at the earliest: a directive recon replays after a long outage
                    -- (idempotent retry) still gets a full window for a run to reflect it.
                    saga_deadline = greatest($3::timestamptz, now()) + make_interval(secs => $4::double precision / 1000),
                    updated_at = now(), version = version + 1
              WHERE id = $1::uuid
              RETURNING saga_deadline`,
            [c.resolutionID, res.directive.id, res.directive.createdAt, this.d.deadlineMs],
          );
          const deadline = upd.rows[0]?.saga_deadline;
          await appendOutbox(tx, [
            event({ ...meta, merchantID: c.merchantID }, EventType.applying, ResolutionApplyingSchema, {
              resolutionId: c.resolutionID,
              exceptionId: c.exceptionID,
              merchantId: c.merchantID,
              kind: row.kind,
              ...(deadline === undefined ? {} : { sagaDeadline: timestampFromDate(deadline) }),
            }),
          ]);
          return "recorded";
        }
        case "refused":
          this.d.log.warn({ resolution_id: c.resolutionID, status: res.status, code: res.code }, "recon refused the directive");
          await failResolutions(
            tx,
            [{ resolutionID: c.resolutionID, exceptionID: c.exceptionID, merchantID: c.merchantID }],
            "directive_refused",
            false,
            meta,
            "system",
            `recon refused the directive: ${res.status} ${res.code}`,
          );
          return "refused";
        case "unknown":
          await this.retryLater(tx, c, res.reason, "recording the directive");
          return "retried";
      }
    });
  }

  private async expire(tenantID: string, resolutionID: string): Promise<boolean> {
    return inTenant(this.d.pool, tenantID, async (tx) => {
      const row = await this.lock(tx, resolutionID);
      if (row === undefined || row.status !== "applying" || !row.expired) {
        return false;
      }
      const done = await failResolutions(
        tx,
        [{ resolutionID, exceptionID: row.exception_id, merchantID: row.merchant_id }],
        "deadline_passed",
        true,
        { tenantID, correlationID: resolutionID, causationID: "" },
        "system",
        "no run reflected the directive before the saga deadline",
      );
      return done.length > 0;
    });
  }

  private async revoke(tenantID: string, resolutionID: string): Promise<boolean> {
    const c = await inTenant(this.d.pool, tenantID, async (tx) => {
      const row = await this.lock(tx, resolutionID);
      if (row === undefined || row.status !== "failed" || row.directive_id === null || row.revoke_directive_id !== null || !row.due) {
        return undefined;
      }
      return this.claim(tx, row, tenantID, {
        kind: "revoke",
        subjects: [],
        justification: `compensation for exceptions resolution ${row.id}: ${row.failure_code ?? "failed"}`,
        revokes_directive_id: row.directive_id,
      });
    });
    if (c === undefined) {
      return false;
    }
    const res = await this.d.recon.record(c.tenantID, c.author, c.scopeID, c.request, c.resolutionID, this.signal);
    return inTenant(this.d.pool, tenantID, async (tx) => {
      const row = await this.lock(tx, resolutionID);
      if (row === undefined || row.status !== "failed" || row.revoke_directive_id !== null) {
        return false;
      }
      if (res.outcome === "recorded") {
        await tx.query(
          `UPDATE exception_resolutions
              SET revoke_directive_id = $2::uuid, compensated_at = now(), next_attempt_at = NULL, updated_at = now()
            WHERE id = $1::uuid`,
          [resolutionID, res.directive.id],
        );
        // recon records the revocation under the person who authorised the decision; this says who did it.
        await appendOutbox(tx, [
          systemAudit({ tenantID, merchantID: c.merchantID, correlationID: resolutionID, causationID: "" }, {
            action: "resolution.compensated",
            subjectType: "resolution",
            subjectID: resolutionID,
            details: { exception_id: c.exceptionID, directive_id: row.directive_id, revoke_directive_id: res.directive.id },
          }),
        ]);
        return true;
      }
      if (res.outcome === "refused") {
        // The directive stays in force until someone acts: page, and try again much later.
        this.d.log.error(
          { resolution_id: resolutionID, directive_id: row.directive_id, status: res.status, code: res.code },
          "recon refused to revoke a failed resolution's directive; it stays in force until a person revokes it",
        );
        await tx.query(`UPDATE exception_resolutions SET next_attempt_at = now() + interval '1 hour' WHERE id = $1::uuid`, [resolutionID]);
        return false;
      }
      await this.retryLater(tx, c, res.reason, "revoking the directive");
      return false;
    });
  }

  private async retryLater(tx: Tx, c: Claimed, reason: string, step: string): Promise<void> {
    await tx.query(
      `UPDATE exception_resolutions SET next_attempt_at = now() + make_interval(secs => $2::double precision / 1000)
        WHERE id = $1::uuid`,
      [c.resolutionID, backoffMs(c.attempts)],
    );
    const fields = { resolution_id: c.resolutionID, attempts: c.attempts, reason };
    if (c.attempts >= 10) {
      this.d.log.error(fields, `recon has not answered ${step} after ${c.attempts} attempts`);
    } else {
      this.d.log.warn(fields, `recon did not answer ${step}; retrying`);
    }
  }
}
