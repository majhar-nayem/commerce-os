// The exception workflow (WF-12, WF-13): the queue, the evidence, and the commands people run.
// Every function runs inside the caller's tenant transaction. Only users write: an API key (and so
// an AI agent) can read and suggest, never propose, approve or apply (INV-E-6, INV-AI-3).
import { createHash } from "node:crypto";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  ExceptionAssignedSchema,
  ExceptionDismissedSchema,
  ExceptionReopenedSchema,
  ExceptionResolvedSchema,
  ResolutionApprovedSchema,
  ResolutionProposedSchema,
  ResolutionRejectedSchema,
} from "@commerceos/contracts/exceptions/v1/events";
import { toJSON as moneyJSON } from "@commerceos/money";
import { auditRow, constraintOf, sqlState, type AuditEntry, type Tx } from "@commerceos/runtime";
import { appendOutbox, event, EventType, SOURCE, type Meta, type OutboxRow } from "./events.js";
import type { SubjectRef } from "./findings.js";
import { APPROVER_ROLES, isEngineKind, READ_ROLES, SUMMARY_ROLES, UUID_RE, WORK_ROLES, type Principal, type ResolutionKind } from "./model.js";
import { InvalidError, needsApproval, validateProposal, type ProposalInput } from "./proposal.js";
import { hasRole, merchantPolicy, recordTransitions } from "./store.js";

/** An HTTP-facing failure: status, a stable code, a human detail and optional extra members. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail);
    this.name = "ApiError";
  }
}

const notFound = (what: string) => new ApiError(404, "not_found", `no such ${what}`);

const OPEN_FOR_WORK = new Set(["open", "assigned", "investigating", "snoozed", "reopened", "pending_approval", "applying"]);

const EXC_COLS = `id::text, merchant_id::text, scope_id::text, encode(fingerprint, 'hex') AS fingerprint, type, severity,
  severity_rank, status, amount_minor, currency, subject_refs, finding_kind, finding_reason, last_age_days, occurrence_count,
  first_run_id::text, last_run_id::text, first_seen_at, last_seen_at, assignee_user_id::text, snoozed_until,
  current_resolution_id::text, closed_reason, closed_at, opened_at, opened_at::text AS opened_at_text, updated_at, version`;

interface ExceptionRow {
  id: string;
  merchant_id: string;
  scope_id: string;
  fingerprint: string;
  type: string;
  severity: string;
  severity_rank: number;
  status: string;
  amount_minor: bigint;
  currency: string;
  subject_refs: SubjectRef[];
  finding_kind: string | null;
  finding_reason: string | null;
  last_age_days: number;
  occurrence_count: number;
  first_run_id: string;
  last_run_id: string;
  first_seen_at: Date;
  last_seen_at: Date;
  assignee_user_id: string | null;
  snoozed_until: Date | null;
  current_resolution_id: string | null;
  closed_reason: string | null;
  closed_at: Date | null;
  opened_at: Date;
  opened_at_text: string;
  updated_at: Date;
  version: bigint;
}

export function exceptionJSON(r: ExceptionRow): Record<string, unknown> {
  return {
    id: r.id,
    merchant_id: r.merchant_id,
    scope_id: r.scope_id,
    fingerprint: r.fingerprint,
    type: r.type,
    severity: r.severity,
    status: r.status,
    amount: moneyJSON({ minor: r.amount_minor, currency: r.currency }),
    subjects: r.subject_refs,
    finding_kind: r.finding_kind,
    finding_reason: r.finding_reason,
    age_days: r.last_age_days,
    occurrence_count: r.occurrence_count,
    first_run_id: r.first_run_id,
    last_run_id: r.last_run_id,
    first_seen_at: r.first_seen_at,
    last_seen_at: r.last_seen_at,
    assignee_user_id: r.assignee_user_id,
    snoozed_until: r.snoozed_until,
    current_resolution_id: r.current_resolution_id,
    closed_reason: r.closed_reason,
    closed_at: r.closed_at,
    opened_at: r.opened_at,
    updated_at: r.updated_at,
    version: Number(r.version),
  };
}

const RES_COLS = `id::text, exception_id::text, kind, status, reason_code, note, evidence, parameters, proposed_by::text,
  suggested_by, requires_approval, approved_by::text, approved_at, rejected_by::text, directive_id::text,
  directive_recorded_at, saga_deadline, failure_code, revoke_directive_id::text, compensated_at, created_at, updated_at, version`;

interface ResolutionRow {
  id: string;
  exception_id: string;
  kind: ResolutionKind;
  status: string;
  reason_code: string;
  note: string | null;
  evidence: unknown;
  parameters: Record<string, unknown>;
  proposed_by: string;
  suggested_by: string | null;
  requires_approval: boolean;
  approved_by: string | null;
  approved_at: Date | null;
  rejected_by: string | null;
  directive_id: string | null;
  directive_recorded_at: Date | null;
  saga_deadline: Date | null;
  failure_code: string | null;
  revoke_directive_id: string | null;
  compensated_at: Date | null;
  created_at: Date;
  updated_at: Date;
  version: bigint;
}

export function resolutionJSON(r: ResolutionRow): Record<string, unknown> {
  return { ...r, version: Number(r.version) };
}

function meta(p: Principal, merchantID: string): Meta {
  return { tenantID: p.tenantID, merchantID, correlationID: p.correlationID, causationID: "" };
}

/** The audit entry of a command (WF-15): one each, in its transaction. */
const audit = (p: Principal, merchantID: string, e: AuditEntry): OutboxRow => auditRow(SOURCE, meta(p, merchantID), p, e);

/** What the audit log says of every step of a decision, so that each entry can be read alone. */
const decision = (e: ExceptionRow, r: ResolutionRow, status: string): Record<string, unknown> => ({
  exception_id: e.id,
  kind: r.kind,
  reason_code: r.reason_code,
  amount_minor: e.amount_minor,
  currency: e.currency,
  status,
});

/** A user who may act on the merchant; API keys never write. */
async function requireWriter(tx: Tx, p: Principal, merchantID: string, roles: readonly string[]): Promise<void> {
  if (p.type !== "user") {
    throw new ApiError(403, "forbidden", "only people act on exceptions; API keys may read");
  }
  if (!(await hasRole(tx, p.type, p.id, merchantID, roles))) {
    throw new ApiError(403, "forbidden", `this needs one of the roles ${roles.join(", ")} for the merchant`);
  }
}

/** Loads an exception the caller may read (404 otherwise, so ids do not leak), optionally locked. */
async function loadException(tx: Tx, p: Principal, id: string, lock: boolean, roles: readonly string[] = READ_ROLES): Promise<ExceptionRow> {
  if (!UUID_RE.test(id)) {
    throw notFound("exception");
  }
  const res = await tx.query<ExceptionRow>(`SELECT ${EXC_COLS} FROM exceptions WHERE id = $1::uuid${lock ? " FOR UPDATE" : ""}`, [id]);
  const row = res.rows[0];
  if (row === undefined || !(await hasRole(tx, p.type, p.id, row.merchant_id, roles))) {
    throw notFound("exception");
  }
  return row;
}

/** What became of a problem, without the work on it: no comments, notes, evidence or resolutions. */
export async function getSummary(tx: Tx, p: Principal, id: string): Promise<Record<string, unknown>> {
  const r = await loadException(tx, p, id, false, SUMMARY_ROLES);
  return {
    id: r.id,
    merchant_id: r.merchant_id,
    type: r.type,
    severity: r.severity,
    status: r.status,
    amount: moneyJSON({ minor: r.amount_minor, currency: r.currency }),
    opened_at: r.opened_at,
    closed_at: r.closed_at,
  };
}

function checkVersion(current: bigint, version: number, body: () => Record<string, unknown>): void {
  if (BigInt(version) !== current) {
    throw new ApiError(409, "version_conflict", "it changed since you loaded it: reload and retry", { current: body() });
  }
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

export interface QueueQuery {
  merchant_id: string;
  status?: string;
  type?: string;
  assignee?: string;
  limit?: number;
  cursor?: string;
}

/**
 * The work queue (WF-12): non-terminal exceptions by severity, then age, read with a keyset so a
 * page costs the same at any depth (the exceptions_queue index, §8.13 Q2).
 */
export async function listQueue(tx: Tx, p: Principal, q: QueueQuery): Promise<Record<string, unknown>> {
  if (!UUID_RE.test(q.merchant_id) || !(await hasRole(tx, p.type, p.id, q.merchant_id, READ_ROLES))) {
    throw notFound("merchant");
  }
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  const where = [`merchant_id = $1::uuid`];
  const args: unknown[] = [q.merchant_id];
  const add = (sql: string, v: unknown) => {
    args.push(v);
    where.push(sql.replace("?", `$${args.length}`));
  };
  // The queue is open work (the partial exceptions_queue_keyset index); a closed exception is read by id.
  where.push(`status NOT IN ('resolved', 'dismissed')`);
  if (q.status !== undefined) {
    if (!OPEN_FOR_WORK.has(q.status)) {
      throw new ApiError(400, "invalid_request", `status filters open work: ${[...OPEN_FOR_WORK].join(", ")}`);
    }
    add(`status = ?`, q.status);
  }
  if (q.type !== undefined) {
    add(`type = ?`, q.type);
  }
  if (q.assignee !== undefined) {
    if (!UUID_RE.test(q.assignee)) {
      throw new ApiError(400, "invalid_request", "assignee is a user id");
    }
    add(`assignee_user_id = ?::uuid`, q.assignee);
  }
  if (q.cursor !== undefined) {
    const c = decodeCursor(q.cursor);
    args.push(5 - c.rank, c.openedAt, c.id); // queue_rank: critical 1 … low 4
    const [r, o, i] = [args.length - 2, args.length - 1, args.length];
    // One ascending row comparison over the index's own columns: an index range, not a filter.
    where.push(`(queue_rank, opened_at, id) > ($${r}::smallint, $${o}::timestamptz, $${i}::uuid)`);
  }
  args.push(limit + 1);
  const res = await tx.query<ExceptionRow>(
    `SELECT ${EXC_COLS} FROM exceptions WHERE ${where.join(" AND ")}
      ORDER BY queue_rank, opened_at, id LIMIT $${args.length}`,
    args,
  );
  const page = res.rows.slice(0, limit);
  const last = page.at(-1);
  return {
    exceptions: page.map(exceptionJSON),
    next_cursor: res.rows.length > limit && last !== undefined ? encodeCursor(last) : null,
  };
}

function encodeCursor(r: ExceptionRow): string {
  return Buffer.from(JSON.stringify([r.severity_rank, r.opened_at_text, r.id])).toString("base64url");
}

/** PostgreSQL's text form of a timestamptz (DateStyle ISO), as encodeCursor stores it. */
const TIMESTAMP_TEXT = /^(19|20)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

function decodeCursor(s: string): { rank: number; openedAt: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(v) && v.length === 3) {
      const [rank, openedAt, id] = v as [unknown, unknown, unknown];
      if (
        typeof rank === "number" &&
        Number.isInteger(rank) &&
        rank >= 1 &&
        rank <= 4 &&
        typeof openedAt === "string" &&
        TIMESTAMP_TEXT.test(openedAt) &&
        typeof id === "string" &&
        UUID_RE.test(id)
      ) {
        return { rank, openedAt, id };
      }
    }
  } catch {
    // fall through
  }
  throw new ApiError(400, "invalid_cursor", "cursor is not one this API issued");
}

/** One exception with its evidence: occurrences, comments, and resolutions with their history. */
export async function getException(tx: Tx, p: Principal, id: string): Promise<Record<string, unknown>> {
  const e = await loadException(tx, p, id, false);
  // One transaction is one connection: its queries run one after another.
  const occ = await tx.query(
    `SELECT run_id::text, amount_minor, age_days, observed_at FROM exception_occurrences
      WHERE exception_id = $1::uuid ORDER BY observed_at DESC, run_id DESC LIMIT 50`,
    [id],
  );
  const comments = await tx.query(
    `SELECT id::text, author_id::text, body, created_at FROM exception_comments WHERE exception_id = $1::uuid ORDER BY created_at, id LIMIT 500`,
    [id],
  );
  const resolutions = await tx.query<ResolutionRow>(`SELECT ${RES_COLS} FROM exception_resolutions WHERE exception_id = $1::uuid ORDER BY created_at, id`, [id]);
  const transitions = await tx.query(
    `SELECT t.resolution_id::text, t.seq, t.from_status, t.to_status, t.actor, t.cause, t.occurred_at
       FROM resolution_transitions t JOIN exception_resolutions r ON r.tenant_id = t.tenant_id AND r.id = t.resolution_id
      WHERE r.exception_id = $1::uuid ORDER BY t.resolution_id, t.seq`,
    [id],
  );
  return {
    exception: exceptionJSON(e),
    occurrences: occ.rows.map((o: { run_id: string; amount_minor: bigint; age_days: number; observed_at: Date }) => ({
      run_id: o.run_id,
      amount: moneyJSON({ minor: o.amount_minor, currency: e.currency }),
      age_days: o.age_days,
      observed_at: o.observed_at,
    })),
    comments: comments.rows,
    resolutions: resolutions.rows.map((r) => ({
      ...resolutionJSON(r),
      transitions: transitions.rows.filter((t: { resolution_id: string }) => t.resolution_id === r.id),
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Exception commands
// ---------------------------------------------------------------------------------------------


export async function assign(tx: Tx, p: Principal, id: string, body: { assignee_user_id: string; version: number }): Promise<Record<string, unknown>> {
  const e = await loadException(tx, p, id, true);
  await requireWriter(tx, p, e.merchant_id, WORK_ROLES);
  checkVersion(e.version, body.version, () => exceptionJSON(e));
  if (!OPEN_FOR_WORK.has(e.status)) {
    throw new ApiError(409, "invalid_state", `a ${e.status} exception cannot be assigned`);
  }
  const assignee = body.assignee_user_id.toLowerCase();
  if (!UUID_RE.test(assignee) || !(await hasRole(tx, "user", assignee, e.merchant_id, WORK_ROLES))) {
    throw new ApiError(422, "invalid_assignee", "the assignee must be a user who can work this merchant's exceptions");
  }
  const res = await tx.query<ExceptionRow>(
    `UPDATE exceptions SET assignee_user_id = $2::uuid,
            status = CASE WHEN status IN ('open', 'reopened') THEN 'assigned' ELSE status END,
            version = version + 1, updated_at = now()
      WHERE id = $1::uuid RETURNING ${EXC_COLS}`,
    [id, assignee],
  );
  await appendOutbox(tx, [
    event(meta(p, e.merchant_id), EventType.assigned, ExceptionAssignedSchema, { exceptionId: id, merchantId: e.merchant_id, assigneeUserId: assignee }),
    audit(p, e.merchant_id, {
      action: "exception.assigned",
      subjectType: "exception",
      subjectID: id,
      details: { assignee_user_id: assignee, previous_assignee_user_id: e.assignee_user_id },
    }),
  ]);
  return exceptionJSON(res.rows[0] as ExceptionRow);
}

/** StartWork: open, assigned or reopened → investigating; an unassigned exception becomes the caller's. */
export async function start(tx: Tx, p: Principal, id: string, body: { version: number }): Promise<Record<string, unknown>> {
  const e = await loadException(tx, p, id, true);
  await requireWriter(tx, p, e.merchant_id, WORK_ROLES);
  checkVersion(e.version, body.version, () => exceptionJSON(e));
  if (!["open", "assigned", "reopened"].includes(e.status)) {
    throw new ApiError(409, "invalid_state", `work cannot start on a ${e.status} exception`);
  }
  const res = await tx.query<ExceptionRow>(
    `UPDATE exceptions SET status = 'investigating', assignee_user_id = coalesce(assignee_user_id, $2::uuid),
            version = version + 1, updated_at = now()
      WHERE id = $1::uuid RETURNING ${EXC_COLS}`,
    [id, p.id],
  );
  const row = res.rows[0] as ExceptionRow;
  await appendOutbox(tx, [
    audit(p, e.merchant_id, { action: "exception.started", subjectType: "exception", subjectID: id, details: { assignee_user_id: row.assignee_user_id } }),
  ]);
  return exceptionJSON(row);
}

export async function comment(tx: Tx, p: Principal, id: string, body: { body: string }): Promise<Record<string, unknown>> {
  const e = await loadException(tx, p, id, false);
  await requireWriter(tx, p, e.merchant_id, WORK_ROLES);
  const text = body.body.trim();
  if (text.length < 1 || text.length > 10_000) {
    throw new ApiError(422, "invalid_comment", "a comment is 1 to 10,000 characters");
  }
  const res = await tx.query(
    `INSERT INTO exception_comments (tenant_id, exception_id, author_id, body)
     VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3) RETURNING id::text, author_id::text, body, created_at`,
    [id, p.id, text],
  );
  const row = res.rows[0] as Record<string, unknown>;
  await appendOutbox(tx, [audit(p, e.merchant_id, { action: "exception.commented", subjectType: "exception", subjectID: id, details: { comment_id: row.id } })]);
  return row;
}

/** Reopen: a person brings a closed exception back; a dismissal's suppression ends with it. */
export async function reopen(tx: Tx, p: Principal, id: string, body: { version: number }): Promise<Record<string, unknown>> {
  // The finding sync's scope lock first (then the row, as everywhere): a reopen racing a sync could
  // otherwise reopen a second exception for the fingerprint, or be auto-resolved by a run that saw it.
  if (UUID_RE.test(id)) {
    const owner = await tx.query<{ scope_id: string }>(`SELECT scope_id::text FROM exceptions WHERE id = $1::uuid`, [id]);
    const scope = owner.rows[0]?.scope_id;
    if (scope !== undefined) {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('exceptions.sync:' || $1, 0))`, [scope]);
    }
  }
  const e = await loadException(tx, p, id, true);
  await requireWriter(tx, p, e.merchant_id, WORK_ROLES);
  checkVersion(e.version, body.version, () => exceptionJSON(e));
  if (e.status !== "resolved" && e.status !== "dismissed") {
    throw new ApiError(409, "invalid_state", `a ${e.status} exception is not closed`);
  }
  const open = await tx.query(
    `SELECT 1 FROM exceptions WHERE scope_id = $1::uuid AND fingerprint = decode($2, 'hex') AND status NOT IN ('resolved', 'dismissed')`,
    [e.scope_id, e.fingerprint],
  );
  if ((open.rowCount ?? 0) > 0) {
    throw new ApiError(409, "already_open", "a later exception for the same problem is open: work on that one");
  }
  await tx.query(
    `UPDATE fingerprint_suppressions SET expires_at = now()
      WHERE scope_id = $1::uuid AND fingerprint = decode($2, 'hex') AND expires_at > now()`,
    [e.scope_id, e.fingerprint],
  );
  const res = await tx.query<ExceptionRow>(
    `UPDATE exceptions SET status = 'reopened', closed_reason = NULL, closed_at = NULL, current_resolution_id = NULL,
            version = version + 1, updated_at = now()
      WHERE id = $1::uuid RETURNING ${EXC_COLS}`,
    [id],
  );
  await appendOutbox(tx, [
    event(meta(p, e.merchant_id), EventType.reopened, ExceptionReopenedSchema, {
      exceptionId: id,
      merchantId: e.merchant_id,
      cause: "reopened_by_user",
      amountMinor: e.amount_minor,
      currency: e.currency,
      severity: e.severity,
    }),
    audit(p, e.merchant_id, {
      action: "exception.reopened",
      subjectType: "exception",
      subjectID: id,
      details: { closed_reason: e.closed_reason, resolution_id: e.current_resolution_id, amount_minor: e.amount_minor, currency: e.currency },
    }),
  ]);
  return exceptionJSON(res.rows[0] as ExceptionRow);
}

// ---------------------------------------------------------------------------------------------
// Resolutions (saga S2 starts here)
// ---------------------------------------------------------------------------------------------

export type ProposeBody = ProposalInput & { version: number };

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

/**
 * ProposeResolution (WF-13), idempotent per Idempotency-Key: the key's row is taken first, so a
 * concurrent duplicate waits, then replays the stored answer; the same key with a different body is
 * refused. A failed request rolls the key back with everything else, so it can be retried.
 */
/** JSON with object keys sorted, so the same request hashes the same whatever its key order. */
export function canonicalJSON(v: unknown): string {
  if (Array.isArray(v)) {
    return `[${v.map(canonicalJSON).join(",")}]`;
  }
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJSON(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export async function propose(
  tx: Tx,
  p: Principal,
  id: string,
  body: ProposeBody,
  idempotencyKey: string,
  now: Date,
): Promise<Reply> {
  // Who may act is checked now, not when the key was first used: a replay is still an action.
  const owner = await loadException(tx, p, id, false);
  await requireWriter(tx, p, owner.merchant_id, WORK_ROLES);
  const scope = `POST /v1/exceptions/${id}/resolutions`;
  const hash = createHash("sha256").update(canonicalJSON([p.type, p.id, body])).digest();
  // A key is remembered for 24 hours; an expired one starts afresh.
  const taken = await tx.query(
    `INSERT INTO idempotency_records (tenant_id, scope, idempotency_key, request_hash, status, locked_until)
     VALUES (app_current_tenant(), $1, $2, $3, 'in_progress', now() + interval '1 minute')
     ON CONFLICT (tenant_id, scope, idempotency_key) DO UPDATE
       SET request_hash = EXCLUDED.request_hash, status = 'in_progress', response_status = NULL, response_body = NULL,
           resource_ref = NULL, locked_until = EXCLUDED.locked_until, created_at = now(), expires_at = now() + interval '24 hours'
       WHERE idempotency_records.expires_at <= now()`,
    [scope, idempotencyKey, hash],
  );
  if (taken.rowCount === 0) {
    const prev = await tx.query<{ request_hash: Buffer; status: string; response_status: number | null; response_body: Buffer | null }>(
      `SELECT request_hash, status, response_status, response_body FROM idempotency_records WHERE scope = $1 AND idempotency_key = $2`,
      [scope, idempotencyKey],
    );
    const row = prev.rows[0];
    if (row === undefined || !row.request_hash.equals(hash)) {
      throw new ApiError(422, "idempotency_key_reused", "this Idempotency-Key was used for a different request");
    }
    if (row.status !== "completed" || row.response_status === null || row.response_body === null) {
      throw new ApiError(409, "request_in_progress", "a request with this Idempotency-Key is still in progress");
    }
    return { status: row.response_status, body: JSON.parse(row.response_body.toString("utf8")) as Record<string, unknown> };
  }
  const reply = await proposeOnce(tx, p, id, body, now);
  await tx.query(
    `UPDATE idempotency_records SET status = 'completed', response_status = $3, response_body = $4, resource_ref = $5, locked_until = NULL
      WHERE scope = $1 AND idempotency_key = $2`,
    [scope, idempotencyKey, reply.status, Buffer.from(JSON.stringify(reply.body)), (reply.body.resolution as { id?: string } | undefined)?.id ?? null],
  );
  return reply;
}

async function proposeOnce(tx: Tx, p: Principal, id: string, body: ProposeBody, now: Date): Promise<Reply> {
  const e = await loadException(tx, p, id, true);
  await requireWriter(tx, p, e.merchant_id, WORK_ROLES);
  checkVersion(e.version, body.version, () => exceptionJSON(e));
  if (e.status !== "investigating") {
    throw new ApiError(409, "invalid_state", `resolutions are proposed while investigating; this exception is ${e.status}`);
  }
  let proposal;
  try {
    proposal = validateProposal(body, e.subject_refs, now);
  } catch (err) {
    if (err instanceof InvalidError) {
      throw new ApiError(422, err.code, err.message);
    }
    throw err;
  }
  const ids = proposal.parameters.record_ids;
  if (Array.isArray(ids)) {
    // Every record must be one this scope's reconciliation knows as a subject of an exception: a
    // directive can never reach a record of another scope or merchant through this proposal.
    const known = await tx.query<{ n: number }>(
      `SELECT count(DISTINCT record_id)::int AS n FROM exception_subjects
        WHERE scope_id = $2::uuid AND record_id = ANY ($1::text[])`,
      [ids, e.scope_id],
    );
    if (known.rows[0]?.n !== ids.length) {
      throw new ApiError(422, "invalid_parameters", "every record in record_ids must belong to an exception of this scope");
    }
    // An order's payment must be decided on as this exception shows it: one of another exception has no
    // revision here, and recon would refuse the decision.
    const own = new Set(e.subject_refs.map((s) => s.id));
    const foreign = await tx.query(
      `SELECT 1 FROM exception_subjects x JOIN exceptions o ON o.tenant_id = x.tenant_id AND o.id = x.exception_id
        WHERE x.scope_id = $2::uuid AND x.record_id = ANY ($1::text[])
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(o.subject_refs) AS s (ref)
                       WHERE ref->>'id' = x.record_id AND ref->>'kind' = 'order_tender')
        LIMIT 1`,
      [ids.filter((x) => !own.has(x as string)), e.scope_id],
    );
    if (foreign.rowCount !== 0) {
      throw new ApiError(422, "invalid_parameters", "a decision about an order's payment is proposed on that order's exception");
    }
  }
  const mayApply = await hasRole(tx, p.type, p.id, e.merchant_id, APPROVER_ROLES);
  const approval = needsApproval(proposal.kind, e.amount_minor, e.currency, await merchantPolicy(tx, e.merchant_id), mayApply);
  const ins = await tx.query<ResolutionRow>(
    `INSERT INTO exception_resolutions (tenant_id, exception_id, kind, status, reason_code, note, evidence, parameters,
                                        proposed_by, suggested_by, requires_approval)
     VALUES (app_current_tenant(), $1::uuid, $2, 'pending_approval', $3, $4, $5::jsonb, $6::jsonb, $7::uuid, $8, $9)
     RETURNING ${RES_COLS}`,
    [id, proposal.kind, proposal.reasonCode, proposal.note, JSON.stringify(proposal.evidence), JSON.stringify(proposal.parameters), p.id, proposal.suggestedBy, approval],
  );
  const r = ins.rows[0] as ResolutionRow;
  await recordTransitions(tx, [{ resolutionID: r.id, from: null, to: "pending_approval" }], `user:${p.id}`, "ProposeResolution");
  await tx.query(`UPDATE exceptions SET current_resolution_id = $2::uuid, version = version + 1, updated_at = now() WHERE id = $1::uuid`, [id, r.id]);
  const out: OutboxRow[] = [
    event(meta(p, e.merchant_id), EventType.proposed, ResolutionProposedSchema, {
      resolutionId: r.id,
      exceptionId: id,
      merchantId: e.merchant_id,
      kind: r.kind,
      requiresApproval: approval,
      proposedBy: p.id,
      suggestedBy: proposal.suggestedBy ?? "",
    }),
    audit(p, e.merchant_id, {
      action: "resolution.proposed",
      subjectType: "resolution",
      subjectID: r.id,
      details: {
        ...decision(e, r, approval ? "pending_approval" : effectOf(r)),
        requires_approval: approval,
        record_ids: proposal.parameters.record_ids ?? [],
        suggested_by: proposal.suggestedBy,
      },
    }),
  ];
  if (approval) {
    await tx.query(`UPDATE exceptions SET status = 'pending_approval' WHERE id = $1::uuid`, [id]);
  } else {
    await authorise(tx, p, e, r, null, out);
  }
  await appendOutbox(tx, out);
  return { status: 201, body: await resolutionReply(tx, p, id, r.id) };
}

/** What an authorised resolution becomes at once. */
const effectOf = (r: ResolutionRow): string => (isEngineKind(r.kind) ? "applying" : "applied");

/**
 * Starts the effect of an authorised resolution: an engine-effect kind goes to `applying` and the
 * saga records its directive next; the others take effect here, in this transaction.
 */
async function authorise(tx: Tx, p: Principal, e: ExceptionRow, r: ResolutionRow, approvedBy: string | null, out: OutboxRow[]): Promise<void> {
  const m = meta(p, e.merchant_id);
  const actor = `user:${p.id}`;
  if (isEngineKind(r.kind)) {
    await tx.query(
      `UPDATE exception_resolutions SET status = 'applying', approved_by = $2::uuid, approved_at = CASE WHEN $2::uuid IS NULL THEN NULL ELSE now() END,
              next_attempt_at = now(), updated_at = now(), version = version + 1
        WHERE id = $1::uuid`,
      [r.id, approvedBy],
    );
    await tx.query(`UPDATE exceptions SET status = 'applying', version = version + 1, updated_at = now() WHERE id = $1::uuid`, [e.id]);
    await recordTransitions(tx, [{ resolutionID: r.id, from: "pending_approval", to: "applying" }], actor, approvedBy === null ? "authorised by its proposer" : "Approve");
    return;
  }
  await tx.query(
    `UPDATE exception_resolutions SET status = 'applied', approved_by = $2::uuid, approved_at = CASE WHEN $2::uuid IS NULL THEN NULL ELSE now() END,
            updated_at = now(), version = version + 1
      WHERE id = $1::uuid`,
    [r.id, approvedBy],
  );
  await recordTransitions(tx, [{ resolutionID: r.id, from: "pending_approval", to: "applied" }], actor, approvedBy === null ? "authorised by its proposer" : "Approve");
  switch (r.kind) {
    case "mark_resolved_externally":
      await tx.query(
        `UPDATE exceptions SET status = 'resolved', closed_reason = 'resolved_by_resolution', closed_at = now(),
                version = version + 1, updated_at = now() WHERE id = $1::uuid`,
        [e.id],
      );
      out.push(
        event(m, EventType.resolved, ExceptionResolvedSchema, {
          exceptionId: e.id,
          merchantId: e.merchant_id,
          closedReason: "resolved_by_resolution",
          resolutionId: r.id,
        }),
      );
      return;
    case "expected_later":
      await tx.query(
        `UPDATE exceptions SET status = 'snoozed', snoozed_until = $2::timestamptz, version = version + 1, updated_at = now() WHERE id = $1::uuid`,
        [e.id, r.parameters.until],
      );
      return;
    case "dismiss_false_positive": {
      const sup = await tx.query<{ expires_at: Date }>(
        `INSERT INTO fingerprint_suppressions (tenant_id, scope_id, fingerprint, resolution_id, expires_at)
         VALUES (app_current_tenant(), $1::uuid, decode($2, 'hex'), $3::uuid, now() + make_interval(days => $4))
         ON CONFLICT (tenant_id, scope_id, fingerprint) DO UPDATE
           SET resolution_id = EXCLUDED.resolution_id, expires_at = EXCLUDED.expires_at, created_at = now()
         RETURNING expires_at`,
        [e.scope_id, e.fingerprint, r.id, r.parameters.suppress_days],
      );
      await tx.query(
        `UPDATE exceptions SET status = 'dismissed', closed_reason = 'dismissed', closed_at = now(),
                version = version + 1, updated_at = now() WHERE id = $1::uuid`,
        [e.id],
      );
      const until = sup.rows[0]?.expires_at;
      out.push(
        event(m, EventType.dismissed, ExceptionDismissedSchema, {
          exceptionId: e.id,
          merchantId: e.merchant_id,
          resolutionId: r.id,
          ...(until === undefined ? {} : { suppressedUntil: timestampFromDate(until) }),
        }),
      );
      return;
    }
    default:
      throw new Error(`no immediate effect for ${r.kind}`);
  }
}

async function resolutionReply(tx: Tx, p: Principal, exceptionID: string, resolutionID: string): Promise<Record<string, unknown>> {
  const e = await loadException(tx, p, exceptionID, false);
  const r = await tx.query<ResolutionRow>(`SELECT ${RES_COLS} FROM exception_resolutions WHERE id = $1::uuid`, [resolutionID]);
  return { exception: exceptionJSON(e), resolution: resolutionJSON(r.rows[0] as ResolutionRow) };
}

/** Locks a resolution's exception, then the resolution (the shared lock order). */
async function loadResolution(tx: Tx, p: Principal, resolutionID: string): Promise<{ e: ExceptionRow; r: ResolutionRow }> {
  if (!UUID_RE.test(resolutionID)) {
    throw notFound("resolution");
  }
  const owner = await tx.query<{ exception_id: string }>(`SELECT exception_id::text FROM exception_resolutions WHERE id = $1::uuid`, [resolutionID]);
  const exceptionID = owner.rows[0]?.exception_id;
  if (exceptionID === undefined) {
    throw notFound("resolution");
  }
  const e = await loadException(tx, p, exceptionID, true).catch((err: unknown) => {
    throw err instanceof ApiError && err.status === 404 ? notFound("resolution") : err;
  });
  const r = await tx.query<ResolutionRow>(`SELECT ${RES_COLS} FROM exception_resolutions WHERE id = $1::uuid FOR UPDATE`, [resolutionID]);
  return { e, r: r.rows[0] as ResolutionRow };
}

/** Approve (INV-E-3): a different person, holding approver for the merchant now. */
export async function approve(tx: Tx, p: Principal, resolutionID: string, body: { version: number }): Promise<Record<string, unknown>> {
  const { e, r } = await loadResolution(tx, p, resolutionID);
  await requireWriter(tx, p, e.merchant_id, APPROVER_ROLES);
  checkVersion(r.version, body.version, () => resolutionJSON(r));
  if (r.status !== "pending_approval") {
    throw new ApiError(409, "invalid_state", `a ${r.status} resolution cannot be approved`);
  }
  if (r.proposed_by === p.id) {
    throw new ApiError(403, "four_eyes", "a resolution is approved by someone other than its proposer");
  }
  const out: OutboxRow[] = [
    event(meta(p, e.merchant_id), EventType.approved, ResolutionApprovedSchema, {
      resolutionId: r.id,
      exceptionId: e.id,
      merchantId: e.merchant_id,
      approvedBy: p.id,
    }),
    audit(p, e.merchant_id, {
      action: "resolution.approved",
      subjectType: "resolution",
      subjectID: r.id,
      details: { ...decision(e, r, effectOf(r)), proposed_by: r.proposed_by },
    }),
  ];
  try {
    await authorise(tx, p, e, r, p.id, out);
  } catch (err) {
    if (sqlState(err) === "23514" && constraintOf(err) === "resolution_four_eyes") {
      throw new ApiError(403, "four_eyes", "a resolution is approved by someone other than its proposer");
    }
    throw err;
  }
  await appendOutbox(tx, out);
  return resolutionReply(tx, p, e.id, r.id);
}

/** Reject (an approver) or withdraw (the proposer): back to investigating, nothing applied. */
export async function reject(
  tx: Tx,
  p: Principal,
  resolutionID: string,
  body: { version: number; reason?: string },
  withdraw: boolean,
): Promise<Record<string, unknown>> {
  const { e, r } = await loadResolution(tx, p, resolutionID);
  if (withdraw) {
    await requireWriter(tx, p, e.merchant_id, WORK_ROLES);
    if (r.proposed_by !== p.id) {
      throw new ApiError(403, "forbidden", "only the proposer withdraws a resolution; an approver rejects it");
    }
  } else {
    await requireWriter(tx, p, e.merchant_id, APPROVER_ROLES);
    if (r.proposed_by === p.id) {
      throw new ApiError(403, "four_eyes", "withdraw your own proposal instead of rejecting it");
    }
  }
  checkVersion(r.version, body.version, () => resolutionJSON(r));
  if (r.status !== "pending_approval") {
    throw new ApiError(409, "invalid_state", `a ${r.status} resolution cannot be ${withdraw ? "withdrawn" : "rejected"}`);
  }
  const reason = body.reason?.trim() ?? "";
  if (reason.length > 500) {
    throw new ApiError(422, "invalid_reason", "a reason is at most 500 characters");
  }
  await tx.query(
    `UPDATE exception_resolutions SET status = 'rejected', rejected_by = $2::uuid, updated_at = now(), version = version + 1 WHERE id = $1::uuid`,
    [r.id, p.id],
  );
  await tx.query(
    `UPDATE exceptions SET status = 'investigating', current_resolution_id = NULL, version = version + 1, updated_at = now() WHERE id = $1::uuid`,
    [e.id],
  );
  await recordTransitions(
    tx,
    [{ resolutionID: r.id, from: "pending_approval", to: "rejected" }],
    `user:${p.id}`,
    (withdraw ? "Withdraw" : "Reject") + (reason === "" ? "" : `: ${reason}`),
  );
  await appendOutbox(tx, [
    event(meta(p, e.merchant_id), EventType.rejected, ResolutionRejectedSchema, {
      resolutionId: r.id,
      exceptionId: e.id,
      merchantId: e.merchant_id,
      rejectedBy: p.id,
      withdrawn: withdraw,
    }),
    audit(p, e.merchant_id, {
      action: withdraw ? "resolution.withdrawn" : "resolution.rejected",
      subjectType: "resolution",
      subjectID: r.id,
      details: { ...decision(e, r, "rejected"), proposed_by: r.proposed_by },
    }),
  ]);
  return resolutionReply(tx, p, e.id, r.id);
}
