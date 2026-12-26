// The audit chain (INV-A-1..3, WF-15). Every service asks for entries by publishing AuditRecorded on
// platform.audit.v1; the audit writer appends them to the tenant's chain, one at a time under the
// chain head's row lock, so `seq` has no gaps and each entry's hash covers the one before it:
//
//   hash = SHA-256(prev_hash ‖ UTF-8(canonical entry))
//   canonical entry = JSON array of strings, in this order:
//     tenant_id, seq, recorded_at, occurred_at, event_id, actor_type, actor_id, action,
//     subject_type, subject_id, merchant_id, source_service, request_id, client_ip, details
//   with times as UTC "YYYY-MM-DDTHH:MM:SS.ffffffZ", absent values as "", client_ip as PostgreSQL's
//   host() text and details as PostgreSQL's jsonb text. The writer reads those forms back from
//   PostgreSQL before hashing, so the verifier, reading the stored row, computes the same bytes.
//
// The app role may only INSERT audit rows (no UPDATE or DELETE privilege), and an entry is accepted
// only when its action names the service that sent it (INV-A-3: action "exceptions.…" from source
// "exceptions"), so no service writes another's entries. The verifier recomputes every hash, checks
// the links and the sequence, and compares the end of the chain with its head, so a modified,
// deleted, inserted or reordered entry, or a removed tail, is found.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { fromBinary } from "@bufbuild/protobuf";
import { EnvelopeSchema, type Envelope } from "@commerceos/contracts/events/v1/envelope";
import { AuditRecordedSchema, type AuditRecorded } from "@commerceos/contracts/platform/v1/events";
import { firstDelivery, inTenant, sqlState, type Pool, type Tx } from "@commerceos/runtime";
import { requireAny, ADMIN } from "./access.js";
import { EventType } from "./events.js";
import { ApiError, UUID_RE, type Principal } from "./model.js";

export const AUDIT_CONSUMER = "platform.audit-writer";
const TIME = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const ACTION_RE = /^[a-z_]+\.[a-z_]+(\.[a-z_]+)*$/;
const MAX_DETAILS = 16 * 1024;
const ZERO: Buffer = Buffer.alloc(32);

/** An event that can never become an entry: logged and skipped, never retried. */
export class PoisonAudit extends Error {}

export interface AuditRequest {
  env: Envelope;
  rec: AuditRecorded;
  occurredAt: string;
}

/** Decodes and checks one platform.audit.v1 message. */
export function decodeAudit(value: Uint8Array): AuditRequest {
  let env: Envelope;
  let rec: AuditRecorded;
  try {
    env = fromBinary(EnvelopeSchema, value);
    rec = fromBinary(AuditRecordedSchema, env.data);
  } catch {
    throw new PoisonAudit("not an AuditRecorded envelope");
  }
  const bad = (why: string) => new PoisonAudit(`${why} (event ${env.id})`);
  if (env.type !== EventType.audit) {
    throw bad(`unexpected type ${env.type}`);
  }
  if (!UUID_RE.test(env.id) || !UUID_RE.test(env.tenantId) || (env.merchantId !== "" && !UUID_RE.test(env.merchantId))) {
    throw bad("ids must be lowercase UUIDs");
  }
  if (!/^[a-z_]{2,40}$/.test(env.source)) {
    throw bad("source must name a service");
  }
  if (rec.action.length > 120 || !ACTION_RE.test(rec.action) || rec.action.split(".")[0] !== env.source) {
    throw bad(`action ${JSON.stringify(rec.action)} is not one ${env.source} may record (INV-A-3)`);
  }
  if (!["user", "api_key", "service", "system"].includes(rec.actorType) || rec.actorId === "" || rec.actorId.length > 200) {
    throw bad("actor is missing or malformed");
  }
  if (!/^[a-z_]{1,40}$/.test(rec.subjectType) || rec.subjectId === "" || rec.subjectId.length > 200 || rec.requestId.length > 200) {
    throw bad("subject or request id is missing or malformed");
  }
  if (rec.clientIp !== "" && isIP(rec.clientIp) === 0) {
    throw bad("client_ip is not an IP address");
  }
  if (rec.detailsJson.length > MAX_DETAILS) {
    throw bad("details are larger than 16 KiB");
  }
  let details: unknown;
  try {
    details = JSON.parse(rec.detailsJson === "" ? "{}" : rec.detailsJson);
  } catch {
    throw bad("details are not JSON");
  }
  if (details === null || typeof details !== "object" || Array.isArray(details)) {
    throw bad("details must be a JSON object");
  }
  // PostgreSQL's jsonb cannot hold U+0000 or a lone surrogate. Refusing the entry would let anyone
  // who can put one into a recorded value erase the record of their action, so each is replaced
  // (U+FFFD) instead.
  if (/\\u0000|\\ud[89a-f]/i.test(rec.detailsJson)) {
    rec.detailsJson = JSON.stringify(withoutNul(details));
  }
  const ts = env.occurredAt;
  if (ts === undefined || ts.seconds < 946_684_800n || ts.seconds >= 4_102_444_800n || ts.nanos < 0 || ts.nanos > 999_999_999) {
    throw bad("occurred_at is missing or outside 2000-2099");
  }
  const micros = Math.floor(ts.nanos / 1000).toString().padStart(6, "0");
  const occurredAt = `${new Date(Number(ts.seconds) * 1000).toISOString().slice(0, 19)}.${micros}Z`;
  return { env, rec, occurredAt };
}

/** The value with U+0000 and lone surrogates replaced by U+FFFD in every string and key. */
export function withoutNul(v: unknown): unknown {
  if (typeof v === "string") {
    return v.toWellFormed().replaceAll("\u0000", "\uFFFD");
  }
  if (Array.isArray(v)) {
    return v.map(withoutNul);
  }
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [withoutNul(k) as string, withoutNul(x)]));
  }
  return v;
}

interface Canonical {
  tenant_id: string;
  seq: string;
  recorded_at: string;
  occurred_at: string;
  event_id: string;
  actor_type: string;
  actor_id: string;
  action: string;
  subject_type: string;
  subject_id: string;
  merchant_id: string;
  source_service: string;
  request_id: string;
  client_ip: string;
  details: string;
}

export function entryHash(prev: Buffer, e: Canonical): Buffer {
  const canonical = JSON.stringify([
    e.tenant_id,
    e.seq,
    e.recorded_at,
    e.occurred_at,
    e.event_id,
    e.actor_type,
    e.actor_id,
    e.action,
    e.subject_type,
    e.subject_id,
    e.merchant_id,
    e.source_service,
    e.request_id,
    e.client_ip,
    e.details,
  ]);
  return createHash("sha256").update(prev).update(canonical, "utf8").digest();
}

/** Appends one requested entry; "duplicate" when this event was appended before. */
export async function appendAudit(pool: Pool, req: AuditRequest, partitions: PartitionKeeper): Promise<"appended" | "duplicate"> {
  await partitions.ensure(pool);
  const { env, rec } = req;
  try {
    return await inTenant(pool, env.tenantId, async (tx) => {
      if (!(await firstDelivery(tx, AUDIT_CONSUMER, env.id))) {
        return "duplicate";
      }
      await tx.query(`INSERT INTO audit_chain_heads (tenant_id) VALUES (app_current_tenant()) ON CONFLICT DO NOTHING`);
      const head = await tx.query<{ last_seq: bigint; last_hash: Buffer }>(`SELECT last_seq, last_hash FROM audit_chain_heads FOR UPDATE`);
      const h = head.rows[0] as { last_seq: bigint; last_hash: Buffer };
      // The forms PostgreSQL will store and the verifier will read back (see the header).
      const forms = await tx.query<{ recorded_at: string; occurred_at: string; client_ip: string; details: string }>(
        // clock_timestamp(), taken after the head lock: recorded_at follows seq.
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', ${TIME}) AS recorded_at,
                to_char($1::timestamptz AT TIME ZONE 'UTC', ${TIME}) AS occurred_at,
                coalesce(host($2::inet), '') AS client_ip,
                $3::jsonb::text AS details`,
        [req.occurredAt, rec.clientIp === "" ? null : rec.clientIp, rec.detailsJson === "" ? "{}" : rec.detailsJson],
      );
      const f = forms.rows[0] as { recorded_at: string; occurred_at: string; client_ip: string; details: string };
      const seq = h.last_seq + 1n;
      const e: Canonical = {
        tenant_id: env.tenantId,
        seq: seq.toString(),
        recorded_at: f.recorded_at,
        occurred_at: f.occurred_at,
        event_id: env.id,
        actor_type: rec.actorType,
        actor_id: rec.actorId,
        action: rec.action,
        subject_type: rec.subjectType,
        subject_id: rec.subjectId,
        merchant_id: env.merchantId,
        source_service: env.source,
        request_id: rec.requestId,
        client_ip: f.client_ip,
        details: f.details,
      };
      const hash = entryHash(h.last_hash, e);
      await tx.query(
        `INSERT INTO audit_log (tenant_id, seq, recorded_at, occurred_at, event_id, actor_type, actor_id, action, subject_type,
                                subject_id, merchant_id, source_service, request_id, client_ip, details, prev_hash, hash)
         VALUES (app_current_tenant(), $1, $2::timestamptz, $3::timestamptz, $4::uuid, $5, $6, $7, $8, $9, $10::uuid, $11, $12,
                 $13::inet, $14::jsonb, $15, $16)`,
        [
          seq,
          f.recorded_at,
          f.occurred_at,
          env.id,
          rec.actorType,
          rec.actorId,
          rec.action,
          rec.subjectType,
          rec.subjectId,
          env.merchantId === "" ? null : env.merchantId,
          env.source,
          rec.requestId === "" ? null : rec.requestId,
          f.client_ip === "" ? null : f.client_ip,
          f.details,
          h.last_hash,
          hash,
        ],
      );
      await tx.query(`UPDATE audit_chain_heads SET last_seq = $1, last_hash = $2, updated_at = now()`, [seq, hash]);
      return "appended";
    });
  } catch (err) {
    if (sqlState(err) === "23503") {
      throw new PoisonAudit(`no tenant ${env.tenantId} (event ${env.id})`);
    }
    throw err;
  }
}

/** Makes sure audit_log has partitions for the month being written, once per month per process. */
export class PartitionKeeper {
  private month = "";

  async ensure(pool: Pool): Promise<void> {
    const month = new Date().toISOString().slice(0, 7);
    if (month !== this.month) {
      await pool.query(`SELECT ensure_audit_partitions()`);
      this.month = month;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Reading and verifying (WF-15)
// ---------------------------------------------------------------------------------------------

const ENTRY_SELECT = `tenant_id::text, seq, to_char(recorded_at AT TIME ZONE 'UTC', ${TIME}) AS recorded_at,
  to_char(occurred_at AT TIME ZONE 'UTC', ${TIME}) AS occurred_at, event_id::text, actor_type, actor_id, action, subject_type,
  subject_id, coalesce(merchant_id::text, '') AS merchant_id, source_service, coalesce(request_id, '') AS request_id,
  coalesce(host(client_ip), '') AS client_ip, details::text AS details, prev_hash, hash`;

type EntryRow = Omit<Canonical, "seq"> & { seq: bigint; prev_hash: Buffer; hash: Buffer };

function entryJSON(e: EntryRow) {
  return {
    seq: e.seq.toString(),
    recorded_at: e.recorded_at,
    occurred_at: e.occurred_at,
    event_id: e.event_id,
    actor: { type: e.actor_type, id: e.actor_id },
    action: e.action,
    subject: { type: e.subject_type, id: e.subject_id },
    merchant_id: e.merchant_id === "" ? null : e.merchant_id,
    source_service: e.source_service,
    request_id: e.request_id === "" ? null : e.request_id,
    client_ip: e.client_ip === "" ? null : e.client_ip,
    details: JSON.parse(e.details) as unknown,
    prev_hash: e.prev_hash.toString("hex"),
    hash: e.hash.toString("hex"),
  };
}

export interface AuditQuery {
  actor_type?: string | undefined;
  actor_id?: string | undefined;
  subject_type?: string | undefined;
  subject_id?: string | undefined;
  action?: string | undefined;
  service?: string | undefined;
  merchant_id?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  limit?: number | undefined;
  before_seq?: string | undefined;
}

/** Entries newest first, filtered; `next_before_seq` pages on. Admins of the whole tenant only. */
export async function listAudit(tx: Tx, p: Principal, q: AuditQuery) {
  await requireAny(tx, p, ADMIN, null);
  const where = ["true"];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    args.push(v);
    where.push(sql.replace("?", `$${args.length}`));
  };
  const bad = (why: string) => new ApiError(400, "invalid_request", why);
  // An id only means something with its type, and the pair is what the indexes are ordered by.
  if (q.actor_id !== undefined && q.actor_type === undefined) throw bad("actor_id needs actor_type");
  if (q.subject_id !== undefined && q.subject_type === undefined) throw bad("subject_id needs subject_type");
  if (q.actor_type !== undefined) add("actor_type = ?", q.actor_type);
  if (q.actor_id !== undefined) add("actor_id = ?", q.actor_id);
  if (q.subject_type !== undefined) add("subject_type = ?", q.subject_type);
  if (q.subject_id !== undefined) add("subject_id = ?", q.subject_id);
  if (q.action !== undefined) {
    if (!ACTION_RE.test(q.action)) throw bad("action is e.g. platform.role_binding.granted");
    add("action = ?", q.action);
  }
  if (q.service !== undefined) add("source_service = ?", q.service);
  if (q.merchant_id !== undefined) {
    if (!UUID_RE.test(q.merchant_id)) throw bad("merchant_id is a UUID");
    add("merchant_id = ?::uuid", q.merchant_id);
  }
  for (const [k, op] of [["from", ">="], ["to", "<"]] as const) {
    const v = q[k];
    if (v !== undefined) {
      if (Number.isNaN(Date.parse(v)) || !/^\d{4}-\d{2}-\d{2}/.test(v)) throw bad(`${k} is an RFC 3339 time`);
      add(`recorded_at ${op} ?::timestamptz`, v);
    }
  }
  if (q.before_seq !== undefined) {
    if (!/^[1-9][0-9]{0,18}$/.test(q.before_seq)) throw bad("before_seq is a sequence number");
    add("seq < ?::bigint", q.before_seq);
  }
  const limit = q.limit ?? 50;
  args.push(limit + 1);
  const res = await tx.query<EntryRow>(`SELECT ${ENTRY_SELECT} FROM audit_log WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT $${args.length}`, args);
  const page = res.rows.slice(0, limit);
  return {
    entries: page.map(entryJSON),
    next_before_seq: res.rows.length > limit ? (page.at(-1) as EntryRow).seq.toString() : null,
  };
}

const VERIFY_BATCH = 1000;
const VERIFY_MAX = 100_000;
const VERIFY_LOCK = 0x617564; // the advisory-lock class of chain verification

export interface ChainBreak {
  seq: string;
  reason: "gap" | "prev_hash_mismatch" | "hash_mismatch" | "head_mismatch";
}

/**
 * Recomputes the chain from `from_seq` (default 1), at most 100 000 entries per call
 * (`next_from_seq` continues), and stops at the first break. Reaching the end, it checks the chain
 * head, so a deleted tail is a break too.
 */
export async function verifyChain(tx: Tx, p: Principal, fromSeq = 1n) {
  await requireAny(tx, p, ADMIN, null);
  // One verification per tenant at a time: it reads up to 100 000 entries.
  const lock = await tx.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(${VERIFY_LOCK}, hashtext(app_current_tenant()::text)) AS ok`);
  if (lock.rows[0]?.ok !== true) {
    throw new ApiError(429, "verification_running", "this tenant's audit chain is being verified already; try again when it finishes");
  }
  // The caller runs this in one REPEATABLE READ snapshot (inTenant { snapshot: true }), so entries
  // appended meanwhile are neither seen nor mistaken for a mismatch with the head.
  let prev: Buffer = ZERO;
  if (fromSeq > 1n) {
    const before = await tx.query<{ hash: Buffer }>(`SELECT hash FROM audit_log WHERE seq = $1`, [fromSeq - 1n]);
    const b = before.rows[0];
    if (b === undefined) {
      return { ok: false, from_seq: fromSeq.toString(), verified: 0, break: { seq: (fromSeq - 1n).toString(), reason: "gap" } satisfies ChainBreak };
    }
    prev = b.hash;
  }
  let expect = fromSeq;
  let verified = 0;
  for (;;) {
    const res = await tx.query<EntryRow>(`SELECT ${ENTRY_SELECT} FROM audit_log WHERE seq >= $1 ORDER BY seq LIMIT ${VERIFY_BATCH}`, [expect]);
    for (const e of res.rows) {
      const fail = (reason: ChainBreak["reason"]) => ({ ok: false, from_seq: fromSeq.toString(), verified, break: { seq: e.seq.toString(), reason } });
      if (e.seq !== expect) return fail("gap");
      if (!e.prev_hash.equals(prev)) return fail("prev_hash_mismatch");
      if (!entryHash(prev, { ...e, seq: e.seq.toString() }).equals(e.hash)) return fail("hash_mismatch");
      prev = e.hash;
      expect += 1n;
      verified++;
    }
    if (res.rows.length < VERIFY_BATCH) break;
    if (verified >= VERIFY_MAX) {
      return { ok: true, from_seq: fromSeq.toString(), verified, next_from_seq: expect.toString() };
    }
  }
  const head = await tx.query<{ last_seq: bigint; last_hash: Buffer }>(`SELECT last_seq, last_hash FROM audit_chain_heads`);
  const h = head.rows[0];
  const last = expect - 1n;
  if (h !== undefined && (h.last_seq !== last || (last >= 1n && !h.last_hash.equals(prev)))) {
    return { ok: false, from_seq: fromSeq.toString(), verified, break: { seq: h.last_seq.toString(), reason: "head_mismatch" } satisfies ChainBreak };
  }
  return { ok: true, from_seq: fromSeq.toString(), verified, last_seq: last.toString(), last_hash: prev.toString("hex") };
}
