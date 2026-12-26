// Integration tests against PostgreSQL 18 with the real migrations (scripts/integration.sh): finding
// sync, the workflow through the HTTP API, and saga S2 against a fake recon directive API.
import { fromBinary } from "@bufbuild/protobuf";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { AuditRecordedSchema } from "@commerceos/contracts/platform/v1/events";
import { ExceptionReopenedSchema } from "@commerceos/contracts/exceptions/v1/events";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { pino } from "pino";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newPool, type Pool } from "@commerceos/runtime";
import { buildApi } from "../../src/http.js";
import { FSObjects } from "../../src/objects.js";
import { ReconClient } from "../../src/recon-client.js";
import { Saga } from "../../src/saga.js";
import { syncRun, type RunCompletedFact, type SyncDeps } from "../../src/sync.js";

const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    throw new Error(`${k} is required: run scripts/integration.sh`);
  }
  return v;
};

const T = uuidv7();
const OTHER_TENANT = uuidv7();
const M = uuidv7();
const RECONCILER = uuidv7();
const APPROVER = uuidv7();
const ADMIN = uuidv7();
const VIEWER = uuidv7();
const SUPPORT = uuidv7();
const OUTSIDER = uuidv7();
const API_KEY = uuidv7();
const ACCOUNT = uuidv7();
const log = pino({ level: "silent" });

let admin: pg.Pool; // superuser: seeds and inspects, bypassing RLS
let pool: Pool;
let maint: Pool;
let objectsDir: string;
let deps: SyncDeps;
let api: ReturnType<typeof buildApi>;
let recon: FakeRecon;
let reconURL: string;

// -------------------------------------------------------------------------------------------------
// Fixtures
// -------------------------------------------------------------------------------------------------

interface Call {
  principal: string;
  scope: string;
  body: { kind: string; subjects: string[]; subject_revisions?: Record<string, number>; resolution_id?: string; revokes_directive_id?: string };
}

/** recon's directive endpoint: records each call and answers as `mode` says. */
class FakeRecon {
  calls: Call[] = [];
  mode: "ok" | "refuse" | "down" = "ok";
  private readonly server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      if (req.headers["x-gateway-token"] !== "recon-token" || req.headers["x-principal-type"] !== "user") {
        res.writeHead(401).end();
        return;
      }
      const scope = /^\/v1\/scopes\/([^/]+)\/directives$/.exec(req.url ?? "")?.[1] ?? "";
      this.calls.push({ principal: String(req.headers["x-principal-id"]), scope, body: JSON.parse(raw) as Call["body"] });
      if (this.mode === "down") {
        res.writeHead(503).end();
      } else if (this.mode === "refuse") {
        res.writeHead(422, { "content-type": "application/problem+json" }).end(JSON.stringify({ code: "record_not_in_scope" }));
      } else {
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: uuidv7(), created_at: new Date().toISOString() }));
      }
    });
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

const saga = (deadlineMs = 30 * 60_000) => new Saga({ pool, maint, recon: new ReconClient(reconURL, "recon-token"), log, deadlineMs });

interface Spec {
  fp: string;
  kind?: string;
  amount?: bigint;
  /** A finding on an order's payment at this revision, compared with these provider transactions. */
  tender?: { revision: number; related: string[] };
}

const records = new Map<string, string>();
/** The record behind a fingerprint, stable across runs. */
const recordOf = (fp: string): string => {
  let id = records.get(fp);
  if (id === undefined) {
    id = uuidv7();
    records.set(fp, id);
  }
  return id;
};
const fpOf = (label: string): string => createHash("sha256").update(label).digest("hex");

/** Writes a findings file to the object store as recon would, returning its hash. */
async function writeFindings(tenant: string, specs: Spec[]): Promise<string> {
  const lines = specs
    .map((s) => ({ ...s, kind: s.kind ?? "unmatched_order" }))
    .sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
    .map((s) =>
      JSON.stringify({
        fingerprint: s.fp,
        kind: s.kind,
        record_id: recordOf(s.fp),
        record_kind: s.tender === undefined ? "order" : "order_tender",
        ...(s.tender === undefined
          ? {}
          : {
              record_revision: s.tender.revision,
              related: s.tender.related.map((id) => ({
                record_id: id,
                record_revision: 1,
                record_kind: "provider_transaction",
                account_id: ACCOUNT,
                external_id: `ch-${id}`,
              })),
            }),
        account_id: ACCOUNT,
        external_id: `ext-${s.fp.slice(0, 8)}`,
        amount_minor: "__AMOUNT__",
        currency: "USD",
        age_days: 2,
        reason: "no_counterpart",
      }).replace('"__AMOUNT__"', String(s.amount ?? 12_345n)),
    );
  const body = Buffer.from(lines.map((l) => `${l}\n`).join(""));
  const hash = createHash("sha256").update(body).digest("hex");
  const dir = path.join(objectsDir, "recon", tenant, "findings");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, hash), body);
  return hash;
}

// Run times stay ahead of the wall clock, so a directive recorded now is reflected by the next run.
let clock = Date.now();
const nextTime = (): string => {
  clock = Math.max(clock + 1_000, Date.now() + 1_000);
  return new Date(clock).toISOString();
};

/** Syncs a live run of the scope with these findings. */
async function run(scope: string, specs: Spec[], over: Partial<RunCompletedFact> = {}) {
  const hash = await writeFindings(T, specs);
  const asOf = nextTime();
  const fact: RunCompletedFact = {
    envelopeID: uuidv7(),
    correlationID: uuidv7(),
    tenantID: T,
    merchantID: M,
    scopeID: scope,
    runID: uuidv7(),
    findingsURI: `recon/${T}/findings/${hash}`,
    findingsHash: hash,
    asOf,
    completedAt: asOf,
    ...over,
  };
  return { fact, out: await syncRun(deps, fact) };
}

interface Who {
  type: "user" | "api_key";
  id: string;
  tenant?: string;
}
const user = (id: string): Who => ({ type: "user", id });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

async function call(method: "GET" | "POST", url: string, who: Who, body?: object, headers: Record<string, string> = {}) {
  const res = await api.inject({
    method,
    url,
    headers: { "x-gateway-token": "gw-token", "x-tenant-id": who.tenant ?? T, "x-principal-type": who.type, "x-principal-id": who.id, ...headers },
    ...(body === undefined ? {} : { payload: body }),
  });
  return { status: res.statusCode, body: (res.body === "" ? undefined : JSON.parse(res.body)) as Json | undefined };
}

async function exceptionOf(scope: string, fp: string): Promise<{ id: string; status: string; closed_reason: string | null }> {
  const r = await admin.query(
    `SELECT id::text, status, closed_reason FROM exceptions
      WHERE scope_id = $1 AND fingerprint = decode($2, 'hex') ORDER BY opened_at DESC LIMIT 1`,
    [scope, fp],
  );
  return r.rows[0];
}

async function resolution(id: string): Promise<Json> {
  const r = await admin.query(
    `SELECT status, failure_code, directive_id::text, revoke_directive_id::text, compensated_at FROM exception_resolutions WHERE id = $1`,
    [id],
  );
  return r.rows[0];
}

const version = async (id: string): Promise<number> => (await call("GET", `/v1/exceptions/${id}`, user(APPROVER))).body?.exception.version;

/** Starts work on an exception if needed and proposes a resolution, returning the API's reply. */
async function propose(scope: string, fp: string, by: string, body: Json, key: string = uuidv7()) {
  const e = await exceptionOf(scope, fp);
  if (e.status !== "investigating") {
    expect((await call("POST", `/v1/exceptions/${e.id}/start`, user(by), { version: await version(e.id) })).status).toBe(200);
  }
  return call(
    "POST",
    `/v1/exceptions/${e.id}/resolutions`,
    user(by),
    { version: await version(e.id), reason_code: "matched_manually", evidence: [{ kind: "record", id: recordOf(fp) }], ...body },
    { "idempotency-key": key },
  );
}

/** A manual match of the exception's record with another exception's record in the same scope. */
const match = (fp: string, partner: string) => ({ kind: "manual_match", parameters: { record_ids: [recordOf(fp), recordOf(partner)] } });

/** What the exception's last reopened event says. */
async function lastReopened(id: string): Promise<object> {
  const r = await admin.query<{ payload: Buffer }>(
    `SELECT payload FROM outbox_events WHERE tenant_id = $1 AND event_type = 'commerceos.exceptions.exception.reopened.v1' ORDER BY id DESC`,
    [T],
  );
  const all = r.rows.map((x) => fromBinary(ExceptionReopenedSchema, fromBinary(EnvelopeSchema, x.payload).data));
  const m = all.find((x) => x.exceptionId === id);
  return { cause: m?.cause, amount: m?.amountMinor, currency: m?.currency, severity: m?.severity };
}

async function outboxCount(eventType: string): Promise<number> {
  const r = await admin.query(`SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = $1 AND event_type = $2`, [T, eventType]);
  return r.rows[0].n;
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: env("EXCEPTIONS_TEST_ADMIN_URL"), max: 2 });
  pool = newPool(env("EXCEPTIONS_TEST_APP_URL"), 10, (err) => log.error(err));
  maint = newPool(env("EXCEPTIONS_TEST_MAINT_URL"), 4, (err) => log.error(err), "svc_maintenance");
  objectsDir = await mkdtemp(path.join(tmpdir(), "exceptions-it-"));
  deps = { pool, objects: new FSObjects(objectsDir), findingsMaxBytes: 1 << 20 };
  api = buildApi({ pool, gatewayToken: "gw-token", log, ready: async () => undefined });
  recon = new FakeRecon();
  reconURL = await recon.start();

  await admin.query(
    `INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor, review_variance_threshold_minor,
                                    status, source_version, source_event_id)
     VALUES ($1, $2, 'UTC', 'USD', 50000, 0, 'active', 1, $3)`,
    [T, M, uuidv7()],
  );
  for (const [type, id, role] of [
    ["user", RECONCILER, "reconciler"],
    ["user", APPROVER, "approver"],
    ["user", ADMIN, "admin"],
    ["user", VIEWER, "viewer"],
    ["user", SUPPORT, "support_agent"],
    ["api_key", API_KEY, "integrator"],
  ]) {
    await admin.query(
      `INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, source_version, source_event_id)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7)`,
      [T, uuidv7(), type, id, role, M, uuidv7()],
    );
  }
}, 30_000);

afterAll(async () => {
  await api?.close();
  await recon?.stop();
  await Promise.allSettled([pool?.end(), maint?.end(), admin?.end()]);
});

// -------------------------------------------------------------------------------------------------
// Finding sync (WF-11)
// -------------------------------------------------------------------------------------------------

describe("finding sync", () => {
  const S = uuidv7();
  const A = fpOf("sync-a");
  const B = fpOf("sync-b");

  it("opens one exception per problem, with an occurrence and events", async () => {
    const { out } = await run(S, [{ fp: A }, { fp: B, kind: "payout_residual", amount: 50n }]);
    expect(out).toMatchObject({ status: "synced", counts: { findings: 2, opened: 2, occurred: 0, autoResolved: 0 } });
    const a = await exceptionOf(S, A);
    expect(a.status).toBe("open");
    const b = (await admin.query(`SELECT type, severity, amount_minor::text, subject_refs FROM exceptions WHERE id = $1`, [(await exceptionOf(S, B)).id])).rows[0];
    expect(b).toMatchObject({ type: "payout_residual", severity: "medium", amount_minor: "50" });
    expect(b.subject_refs[0]).toMatchObject({ kind: "order", id: recordOf(B), account_id: ACCOUNT });
    const occ = await admin.query(`SELECT count(*)::int AS n FROM exception_occurrences WHERE exception_id = $1`, [a.id]);
    expect(occ.rows[0].n).toBe(1);
    expect(await outboxCount("commerceos.exceptions.exception.opened.v1")).toBeGreaterThanOrEqual(2);
  });

  it("a redelivered event is a no-op, and an older run never overrides a newer one", async () => {
    const { fact } = await run(S, [{ fp: A }, { fp: B, kind: "payout_residual", amount: 50n }]);
    expect(await syncRun(deps, fact)).toEqual({ status: "duplicate" });
    const old = new Date(Date.parse(fact.completedAt) - 60_000).toISOString();
    expect((await run(S, [], { completedAt: old, asOf: old })).out).toEqual({ status: "stale" });
    expect((await exceptionOf(S, A)).status).toBe("open");
  });

  it("a changed amount is an occurrence event; a problem gone is resolved by reconciliation", async () => {
    const occurred = await outboxCount("commerceos.exceptions.exception.occurred.v1");
    const before = await version((await exceptionOf(S, A)).id);
    const { out } = await run(S, [{ fp: A, amount: 2_000_000n }]);
    expect(await version((await exceptionOf(S, A)).id)).toBe(before + 1); // what a person saw changed
    expect(out).toMatchObject({ status: "synced", counts: { occurred: 1, autoResolved: 1, opened: 0 } });
    expect(await exceptionOf(S, B)).toMatchObject({ status: "resolved", closed_reason: "resolved_by_reconciliation" });
    const sev = await admin.query(`SELECT severity FROM exceptions WHERE id = $1`, [(await exceptionOf(S, A)).id]);
    expect(sev.rows[0].severity).toBe("critical");
    expect(await outboxCount("commerceos.exceptions.exception.occurred.v1")).toBe(occurred + 1);
  });

  it("a problem that comes back reopens the same exception", async () => {
    const { id } = await exceptionOf(S, B);
    const { out } = await run(S, [{ fp: A, amount: 2_000_000n }, { fp: B, kind: "payout_residual", amount: 50n }]);
    expect(out).toMatchObject({ counts: { reopened: 1, opened: 0, occurred: 1 } });
    expect(await exceptionOf(S, B)).toMatchObject({ id, status: "reopened", closed_reason: null });
    const now = await admin.query(`SELECT severity FROM exceptions WHERE id = $1`, [id]);
    expect(await lastReopened(id)).toEqual({ cause: "fingerprint_reappeared", amount: 50n, currency: "USD", severity: now.rows[0].severity });
  });

  it("refuses a run stamped ahead of this clock", async () => {
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    await expect(run(S, [], { completedAt: future, asOf: future })).rejects.toThrow(/ahead of this clock/);
  });

  it("refuses a findings file that is not the tenant's own", async () => {
    const hash = await writeFindings(OTHER_TENANT, [{ fp: A }]);
    await expect(run(S, [], { findingsURI: `recon/${OTHER_TENANT}/findings/${hash}`, findingsHash: hash })).rejects.toThrow(/not this tenant/);
  });
});

// -------------------------------------------------------------------------------------------------
// The workflow through the API (WF-12)
// -------------------------------------------------------------------------------------------------

describe("workflow API", () => {
  const S = uuidv7();
  const A = fpOf("api-a");

  beforeAll(async () => {
    await run(S, [{ fp: A }]);
  });

  it("only callers with a role on the merchant see an exception; other tenants never do", async () => {
    const { id } = await exceptionOf(S, A);
    expect((await call("GET", `/v1/exceptions/${id}`, user(VIEWER))).status).toBe(200);
    expect((await call("GET", `/v1/exceptions/${id}`, { type: "api_key", id: API_KEY })).status).toBe(200);
    expect((await call("GET", `/v1/exceptions/${id}`, user(OUTSIDER))).status).toBe(404);
    expect((await call("GET", `/v1/exceptions/${id}`, { ...user(APPROVER), tenant: OTHER_TENANT })).status).toBe(404);
  });

  it("support reads a summary, and nothing of the work on it", async () => {
    const { id } = await exceptionOf(S, A);
    const url = `/v1/exceptions/${id}`;
    const full = (await call("GET", url, user(VIEWER))).body?.exception;
    const res = await call("GET", `${url}/summary`, user(SUPPORT));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body ?? {}).sort()).toEqual(["amount", "closed_at", "id", "merchant_id", "opened_at", "severity", "status", "type"]);
    expect(res.body).toMatchObject({ id, merchant_id: M, status: full.status, amount: full.amount });
    expect((await call("GET", `${url}/summary`, user(VIEWER))).status).toBe(200);
    expect((await call("GET", url, user(SUPPORT))).status).toBe(404);
    expect((await call("GET", `/v1/exceptions?merchant_id=${M}`, user(SUPPORT))).status).toBe(404);
    expect((await call("POST", `${url}/start`, user(SUPPORT), { version: full.version })).status).toBe(404);
    expect((await call("GET", `${url}/summary`, user(OUTSIDER))).status).toBe(404);
    expect((await call("GET", `${url}/summary`, { ...user(SUPPORT), tenant: OTHER_TENANT })).status).toBe(404);
  });

  it("refuses callers that did not come through the gateway", async () => {
    const res = await api.inject({ method: "GET", url: `/v1/exceptions?merchant_id=${M}`, headers: { "x-tenant-id": T, "x-principal-type": "user", "x-principal-id": VIEWER } });
    expect(res.statusCode).toBe(401);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    const { id } = await exceptionOf(S, A);
    const bad = await api.inject({ method: "POST", url: `/v1/exceptions/${id}/start`, payload: { nonsense: true }, headers: { "x-tenant-id": T } });
    expect(bad.statusCode).toBe(401);
    // The router decodes the path; the identity check follows the matched route, not the URL text.
    const encoded = await api.inject({ method: "GET", url: `/%76%31/exceptions?merchant_id=${M}` });
    expect(encoded.statusCode).toBe(401);
    expect((await api.inject({ method: "GET", url: "/v1/no-such-route" })).statusCode).toBe(401);
    expect((await api.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(204);
  });

  it("API keys read but never act; viewers cannot work exceptions", async () => {
    const { id } = await exceptionOf(S, A);
    const v = await version(id);
    expect((await call("POST", `/v1/exceptions/${id}/start`, { type: "api_key", id: API_KEY }, { version: v })).status).toBe(403);
    expect((await call("POST", `/v1/exceptions/${id}/start`, user(VIEWER), { version: v })).status).toBe(403);
  });

  it("assigns, starts work, comments, and checks the version", async () => {
    const { id } = await exceptionOf(S, A);
    const v = await version(id);
    const assigned = await call("POST", `/v1/exceptions/${id}/assign`, user(APPROVER), { assignee_user_id: RECONCILER, version: v });
    expect(assigned.body).toMatchObject({ status: "assigned", assignee_user_id: RECONCILER });
    const stale = await call("POST", `/v1/exceptions/${id}/start`, user(RECONCILER), { version: v });
    expect(stale).toMatchObject({ status: 409, body: { code: "version_conflict" } });
    const started = await call("POST", `/v1/exceptions/${id}/start`, user(RECONCILER), { version: await version(id) });
    expect(started.body).toMatchObject({ status: "investigating" });
    expect((await call("POST", `/v1/exceptions/${id}/comments`, user(RECONCILER), { body: "looking at the PSP export" })).status).toBe(201);
    const viewer = await call("POST", `/v1/exceptions/${id}/assign`, user(APPROVER), { assignee_user_id: VIEWER, version: await version(id) });
    expect(viewer.body).toMatchObject({ code: "invalid_assignee" });
  });

  it("refuses unknown fields and coerced types", async () => {
    const { id } = await exceptionOf(S, A);
    expect((await call("POST", `/v1/exceptions/${id}/comments`, user(RECONCILER), { body: "x", extra: 1 })).status).toBe(400);
    expect((await call("POST", `/v1/exceptions/${id}/start`, user(RECONCILER), { version: "1" })).status).toBe(400);
  });

  it("pages the queue by severity then age without gaps or repeats", async () => {
    await run(
      uuidv7(),
      Array.from({ length: 7 }, (_, i) => ({ fp: fpOf(`queue-${i}`), amount: 10n ** BigInt(i % 4) * 10_000n })),
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    let lastRank = 9;
    do {
      const page = await call("GET", `/v1/exceptions?merchant_id=${M}&limit=2${cursor === null ? "" : `&cursor=${cursor}`}`, user(VIEWER));
      expect(page.status).toBe(200);
      for (const e of (page.body?.exceptions ?? []) as Json[]) {
        const rank = ({ low: 1, medium: 2, high: 3, critical: 4 } as Record<string, number>)[e.severity] ?? 0;
        expect(rank).toBeLessThanOrEqual(lastRank);
        lastRank = rank;
        seen.push(e.id);
      }
      cursor = page.body?.next_cursor ?? null;
    } while (cursor !== null);
    expect(new Set(seen).size).toBe(seen.length);
    const open = await admin.query(`SELECT count(*)::int AS n FROM exceptions WHERE merchant_id = $1 AND status NOT IN ('resolved', 'dismissed')`, [M]);
    expect(seen.length).toBe(open.rows[0].n);
    expect((await call("GET", `/v1/exceptions?merchant_id=${M}&cursor=bm9wZQ`, user(VIEWER))).status).toBe(400);
    const forged = Buffer.from(JSON.stringify([1e30, "garbage", uuidv7()])).toString("base64url");
    expect((await call("GET", `/v1/exceptions?merchant_id=${M}&cursor=${forged}`, user(VIEWER))).status).toBe(400);
    expect((await call("GET", `/v1/exceptions?merchant_id=${M}&status=resolved`, user(VIEWER))).status).toBe(400);
    expect((await call("GET", `/v1/exceptions?merchant_id=${M}&limit=201`, user(VIEWER))).status).toBe(400);
  });
});

// -------------------------------------------------------------------------------------------------
// Resolutions and saga S2 (WF-13)
// -------------------------------------------------------------------------------------------------

describe("resolutions", () => {
  it("a decision about an order's payment names the capture, and holds for the revision that was seen", async () => {
    const S = uuidv7();
    const A = fpOf("tender-short");
    const B = fpOf("tender-other");
    const capture = uuidv7();
    const other = uuidv7();
    const accept = (ids: string[]) => ({
      kind: "accept_variance",
      note: "the provider rounded the capture down",
      parameters: { record_ids: ids },
    });
    // The capture has no finding of its own: it is known through the tender's.
    await run(S, [
      { fp: A, tender: { revision: 1, related: [capture] } },
      { fp: B, tender: { revision: 4, related: [other] } },
    ]);
    const foreign = await propose(S, A, RECONCILER, accept([recordOf(A), recordOf(B), capture]));
    expect(foreign).toMatchObject({ status: 422, body: { code: "invalid_parameters" } });
    const proposed = await propose(S, A, RECONCILER, accept([recordOf(A), capture]));
    expect(proposed.status).toBe(201);
    const r = proposed.body?.resolution as Json;

    // The order changes while the approval waits.
    await run(S, [
      { fp: A, amount: 99_999n, tender: { revision: 2, related: [capture] } },
      { fp: B, tender: { revision: 4, related: [other] } },
    ]);
    const approved = await call("POST", `/v1/resolutions/${r.id}/approve`, user(APPROVER), { version: r.version });
    expect(approved.status).toBe(200);
    recon.mode = "ok";
    recon.calls = [];
    expect((await saga().tick()).recorded).toBe(1);
    // recon refuses it for revision 2: it is asked about revision 1.
    expect(recon.calls[0]?.body.subject_revisions).toEqual({ [recordOf(A)]: 1, [capture]: 1 });
  });

  it("four eyes: a reconciler's match waits for a different approver, then the run confirms it", async () => {
    const S = uuidv7();
    const A = fpOf("saga-ok");
    const P = fpOf("saga-ok-partner");
    await run(S, [{ fp: A }, { fp: P }]);
    const outside = await propose(S, A, RECONCILER, { kind: "manual_match", parameters: { record_ids: [recordOf(A), uuidv7()] } });
    expect(outside).toMatchObject({ status: 422, body: { code: "invalid_parameters" } });
    const proposed = await propose(S, A, RECONCILER, match(A, P));
    expect(proposed.status).toBe(201);
    const r = proposed.body?.resolution as Json;
    expect(r).toMatchObject({ status: "pending_approval", requires_approval: true });
    expect((await call("POST", `/v1/resolutions/${r.id}/approve`, user(RECONCILER), { version: r.version })).status).toBe(403);
    const approved = await call("POST", `/v1/resolutions/${r.id}/approve`, user(APPROVER), { version: r.version });
    expect(approved.body).toMatchObject({ exception: { status: "applying" }, resolution: { status: "applying", approved_by: APPROVER } });

    recon.mode = "ok";
    recon.calls = [];
    expect((await saga().tick()).recorded).toBe(1);
    expect(recon.calls).toHaveLength(1);
    expect(recon.calls[0]).toMatchObject({ principal: APPROVER, scope: S, body: { kind: "force_match", resolution_id: r.id } });
    expect((await resolution(r.id)).directive_id).not.toBeNull();
    expect((await saga().tick()).recorded).toBe(0); // recorded once

    const { out } = await run(S, [{ fp: P }]);
    expect(out).toMatchObject({ counts: { resolutionsApplied: 1, autoResolved: 0 } });
    expect((await resolution(r.id)).status).toBe("applied");
    expect(await exceptionOf(S, A)).toMatchObject({ status: "resolved", closed_reason: "resolved_by_resolution" });
  });

  it("a directive the run does not bear out is failed and revoked (compensation)", async () => {
    const S = uuidv7();
    const A = fpOf("saga-fail");
    const P = fpOf("saga-fail-partner");
    await run(S, [{ fp: A }, { fp: P }]);
    const r = (await propose(S, A, APPROVER, match(A, P))).body?.resolution as Json;
    expect(r).toMatchObject({ status: "applying", requires_approval: false });
    recon.mode = "ok";
    await saga().tick();
    const { out } = await run(S, [{ fp: A }, { fp: P }]);
    expect(out).toMatchObject({ counts: { resolutionsFailed: 1 } });
    expect(await resolution(r.id)).toMatchObject({ status: "failed", failure_code: "effect_not_observed" });
    expect((await exceptionOf(S, A)).status).toBe("investigating");
    recon.calls = [];
    expect((await saga().tick()).revoked).toBe(1);
    const res = await resolution(r.id);
    expect(recon.calls[0]).toMatchObject({ principal: APPROVER, body: { kind: "revoke", revokes_directive_id: res.directive_id } });
    expect(res.revoke_directive_id).not.toBeNull();
    expect(res.compensated_at).not.toBeNull();
  });

  it("a refused directive fails with nothing to revoke; an unanswered one is retried later", async () => {
    const S = uuidv7();
    const A = fpOf("saga-refused");
    const B = fpOf("saga-down");
    await run(S, [{ fp: A }, { fp: B }]);
    const ra = (await propose(S, A, APPROVER, match(A, B))).body?.resolution as Json;
    recon.mode = "refuse";
    expect((await saga().tick()).refused).toBe(1);
    expect(await resolution(ra.id)).toMatchObject({ status: "failed", failure_code: "directive_refused", directive_id: null });
    expect((await exceptionOf(S, A)).status).toBe("investigating");

    const rb = (await propose(S, B, APPROVER, match(B, A))).body?.resolution as Json;
    recon.mode = "down";
    expect((await saga().tick()).retried).toBe(1);
    expect(await resolution(rb.id)).toMatchObject({ status: "applying", directive_id: null });
    expect((await saga().tick()).retried).toBe(0); // backing off
    recon.mode = "ok";
  });

  it("a directive no run reflects before the deadline is compensated", async () => {
    const S = uuidv7();
    const A = fpOf("saga-deadline");
    const P = fpOf("saga-deadline-partner");
    await run(S, [{ fp: A }, { fp: P }]);
    const r = (await propose(S, A, APPROVER, match(A, P))).body?.resolution as Json;
    recon.mode = "ok";
    const s = saga(200);
    expect(await s.tick()).toMatchObject({ recorded: 1, expired: 0 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const t = await s.tick();
    expect(t).toMatchObject({ expired: 1, revoked: 1 });
    expect(await resolution(r.id)).toMatchObject({ status: "failed", failure_code: "deadline_passed" });
  });

  it("a proposal replays per Idempotency-Key, and a reused key with another body is refused", async () => {
    const S = uuidv7();
    const A = fpOf("idem");
    const P = fpOf("idem-partner");
    const Q = fpOf("idem-partner-2");
    await run(S, [{ fp: A }, { fp: P }, { fp: Q }]);
    const key = "idem-key-0001";
    const first = await propose(S, A, RECONCILER, match(A, P), key);
    expect(first.status).toBe(201);
    const { id } = await exceptionOf(S, A);
    const body = { version: (first.body?.exception.version as number) - 1, reason_code: "matched_manually", evidence: [{ kind: "record", id: recordOf(A) }] };
    // The same request with its keys in another order is the same request.
    const reordered = { ...match(A, P), evidence: body.evidence, reason_code: body.reason_code, version: body.version };
    const replay = await call("POST", `/v1/exceptions/${id}/resolutions`, user(RECONCILER), reordered, { "idempotency-key": key });
    expect(replay).toMatchObject({ status: 201, body: { resolution: { id: first.body?.resolution.id } } });
    const reused = await call("POST", `/v1/exceptions/${id}/resolutions`, user(RECONCILER), { ...body, ...match(A, Q) }, { "idempotency-key": key });
    expect(reused).toMatchObject({ status: 422, body: { code: "idempotency_key_reused" } });
    const missing = await call("POST", `/v1/exceptions/${id}/resolutions`, user(RECONCILER), { ...body, ...match(A, Q) });
    expect(missing).toMatchObject({ status: 400, body: { code: "idempotency_key_required" } });
    // A replay is still an action: someone who may no longer work the merchant gets no answer from it.
    const viewer = await call("POST", `/v1/exceptions/${id}/resolutions`, user(VIEWER), { ...body, ...match(A, P) }, { "idempotency-key": key });
    expect(viewer.status).toBe(403);
    // A key past its 24 hours starts afresh rather than replaying.
    await admin.query(`UPDATE idempotency_records SET expires_at = now() - interval '1 second' WHERE idempotency_key = $1`, [key]);
    const expired = await call("POST", `/v1/exceptions/${id}/resolutions`, user(RECONCILER), { ...body, ...match(A, Q) }, { "idempotency-key": key });
    expect(expired).toMatchObject({ status: 409, body: { code: "version_conflict" } }); // evaluated anew
  });

  it("a pending proposal is revoked when its problem goes away", async () => {
    const S = uuidv7();
    const A = fpOf("pending-gone");
    const P = fpOf("pending-gone-partner");
    await run(S, [{ fp: A }, { fp: P }]);
    const r = (await propose(S, A, RECONCILER, match(A, P))).body?.resolution as Json;
    await run(S, []);
    expect((await resolution(r.id)).status).toBe("revoked");
    expect(await exceptionOf(S, A)).toMatchObject({ status: "resolved", closed_reason: "resolved_by_reconciliation" });
  });

  it("a false-positive dismissal hides the same problem, not a changed one", async () => {
    const S = uuidv7();
    const A = fpOf("dismiss");
    await run(S, [{ fp: A, amount: 100n }]);
    const res = await propose(S, A, APPROVER, { kind: "dismiss_false_positive", note: "staging test order, not real money", parameters: { suppress_days: 30 } });
    expect(res.body).toMatchObject({ exception: { status: "dismissed" }, resolution: { status: "applied" } });
    expect((await run(S, [{ fp: A, amount: 100n }])).out).toMatchObject({ counts: { suppressed: 1, reopened: 0, opened: 0 } });
    expect((await run(S, [{ fp: A, amount: 101n }])).out).toMatchObject({ counts: { suppressed: 0, reopened: 1 } });
    expect((await exceptionOf(S, A)).status).toBe("reopened");
    // The reopen ended the dismissal: gone and back at the new amount, it is not hidden.
    await run(S, []);
    expect((await run(S, [{ fp: A, amount: 101n }])).out).toMatchObject({ counts: { suppressed: 0, reopened: 1 } });
  });

  it("a resolution recorded elsewhere closes the exception at once; a refund is not available yet", async () => {
    const S = uuidv7();
    const A = fpOf("external");
    await run(S, [{ fp: A, amount: 100n }]);
    const res = await propose(S, A, RECONCILER, { kind: "mark_resolved_externally", parameters: { external_reference: "JE-2026-0042" } });
    expect(res.body).toMatchObject({ exception: { status: "resolved", closed_reason: "resolved_by_resolution" }, resolution: { status: "applied" } });
    const reopened = await call("POST", `/v1/exceptions/${res.body?.exception.id}/reopen`, user(RECONCILER), { version: res.body?.exception.version });
    expect(reopened.body).toMatchObject({ status: "reopened" });
    expect(await lastReopened(res.body?.exception.id)).toMatchObject({ cause: "reopened_by_user", amount: 100n, currency: "USD" });
    const refund = await propose(S, A, RECONCILER, { kind: "refund_customer", note: "customer charged twice" });
    expect(refund).toMatchObject({ status: 422, body: { code: "not_available" } });
    // Parameters are flat: a nested value is refused by the schema, before anything recurses into it.
    let deep: unknown = "x";
    for (let i = 0; i < 2000; i++) deep = [deep];
    const nested = await propose(S, A, RECONCILER, { kind: "manual_match", parameters: { record_ids: deep } });
    expect(nested.status).toBe(400);
  });
});

describe("WF-15 every write leaves one audit entry", () => {
  /** The audit entries about an exception and its resolutions, oldest first. */
  async function entries(id: string) {
    const r = await admin.query<{ payload: Buffer }>(
      `SELECT payload FROM outbox_events WHERE tenant_id = $1::uuid AND topic = 'platform.audit.v1' AND partition_key = $1::text ORDER BY id`,
      [T],
    );
    return r.rows
      .map((x) => fromBinary(EnvelopeSchema, x.payload))
      .map((e) => ({ env: e, rec: fromBinary(AuditRecordedSchema, e.data) }))
      .map(({ env, rec }) => ({ ...rec, merchant: env.merchantId, details: JSON.parse(rec.detailsJson) as Json }))
      .filter((x) => x.subjectId === id || x.details.exception_id === id);
  }
  const actions = async (id: string) => (await entries(id)).map((x) => `${x.action.replace("exceptions.", "")} ${x.actorType}`);

  it("names who did what, from where, in order; refused and repeated requests leave nothing", async () => {
    const S = uuidv7();
    const A = fpOf("audit");
    const P = fpOf("audit-partner");
    await run(S, [{ fp: A, amount: 100n }, { fp: P }]);
    const { id } = await exceptionOf(S, A);
    const from = { "x-client-ip": "203.0.113.9", "x-correlation-id": uuidv7() };
    const post = async (who: string, path: string, body: Json = {}, headers = {}) =>
      call("POST", `/v1/${path}`, user(who), { version: await version(id), ...body }, { ...from, ...headers });
    expect((await post(VIEWER, `exceptions/${id}/assign`, { assignee_user_id: RECONCILER })).status).toBe(403);
    expect((await post(RECONCILER, `exceptions/${id}/assign`, { assignee_user_id: RECONCILER })).status).toBe(200);
    expect((await post(RECONCILER, `exceptions/${id}/start`)).status).toBe(200);
    expect((await post(RECONCILER, `exceptions/${id}/start`)).status).toBe(409);
    expect((await call("POST", `/v1/exceptions/${id}/comments`, user(RECONCILER), { body: "called the shop" }, from)).status).toBe(201);

    const what = { reason_code: "matched_manually", note: "the shop agreed by phone", evidence: [{ kind: "record", id: recordOf(A) }], ...match(A, P) };
    const key = { "idempotency-key": uuidv7() };
    const body = { version: await version(id), ...what };
    const send = () => call("POST", `/v1/exceptions/${id}/resolutions`, user(RECONCILER), body, { ...from, ...key });
    const first = (await send()).body?.resolution as Json;
    expect((await send()).body?.resolution.id).toBe(first.id); // a replay
    const act = (who: string, verb: string, r: Json, more: Json = {}) => call("POST", `/v1/resolutions/${r.id}/${verb}`, user(who), { version: r.version, ...more }, from);
    expect((await act(RECONCILER, "approve", first)).status).toBe(403);
    expect((await act(APPROVER, "reject", first, { reason: "ask them in writing" })).status).toBe(200);
    const second = (await propose(S, A, RECONCILER, what)).body?.resolution as Json;
    expect((await act(RECONCILER, "withdraw", second)).status).toBe(200);
    const third = (await propose(S, A, RECONCILER, what)).body?.resolution as Json;
    expect((await act(APPROVER, "approve", third)).status).toBe(200);
    recon.mode = "ok";
    await saga().tick();
    await run(S, [{ fp: P }]);
    expect((await post(RECONCILER, `exceptions/${id}/reopen`)).status).toBe(200);

    const got = await entries(id);
    expect(got.map((x) => `${x.action} ${x.actorType}`)).toEqual([
      "exceptions.exception.assigned user",
      "exceptions.exception.started user",
      "exceptions.exception.commented user",
      "exceptions.resolution.proposed user",
      "exceptions.resolution.rejected user",
      "exceptions.resolution.proposed user",
      "exceptions.resolution.withdrawn user",
      "exceptions.resolution.proposed user",
      "exceptions.resolution.approved user",
      "exceptions.resolution.applied system",
      "exceptions.exception.reopened user",
    ]);
    expect(got[3]).toMatchObject({ actorId: RECONCILER, subjectId: first.id, merchant: M, clientIp: "203.0.113.9", requestId: from["x-correlation-id"] });
    expect(got[3]?.details).toEqual({
      exception_id: id,
      kind: "manual_match",
      reason_code: "matched_manually",
      amount_minor: "100",
      currency: "USD",
      status: "pending_approval",
      requires_approval: true,
      record_ids: [recordOf(A), recordOf(P)],
      suggested_by: null,
    });
    expect(got[8]).toMatchObject({ actorId: APPROVER, subjectId: third.id, details: { proposed_by: RECONCILER, status: "applying" } });
    expect(got[9]?.actorId).toBe("exceptions");
    // What people wrote stays where it can be erased.
    expect(JSON.stringify(got.map((x) => x.details))).not.toMatch(/shop|phone|writing/);
  });

  it("says when a decision failed, was undone or lapsed", async () => {
    const S = uuidv7();
    const [A, B, P] = [fpOf("audit-failed"), fpOf("audit-lapsed"), fpOf("audit-failed-partner")];
    await run(S, [{ fp: A }, { fp: B }, { fp: P }]);
    const a = (await exceptionOf(S, A)).id;
    const b = (await exceptionOf(S, B)).id;
    await propose(S, A, APPROVER, match(A, P));
    await propose(S, B, RECONCILER, match(B, P));
    recon.mode = "ok";
    await saga().tick();
    await run(S, [{ fp: A }, { fp: P }]);
    await saga().tick();
    expect(await actions(a)).toEqual(["exception.started user", "resolution.proposed user", "resolution.failed system", "resolution.compensated system"]);
    expect(await actions(b)).toEqual(["exception.started user", "resolution.proposed user", "resolution.revoked system"]);
  });

  it("does nothing it cannot record", async () => {
    const S = uuidv7();
    const A = fpOf("audit-refused");
    const [W, L, P] = [fpOf("audit-refused-waiting"), fpOf("audit-refused-applying"), fpOf("audit-refused-partner")];
    await run(S, [{ fp: A }, { fp: W }, { fp: L }, { fp: P }]);
    const { id } = await exceptionOf(S, A);
    const waiting = (await propose(S, W, RECONCILER, match(W, P))).body?.resolution as Json;
    const applying = (await propose(S, L, APPROVER, match(L, P))).body?.resolution as Json;
    recon.mode = "ok";
    await saga().tick();
    await admin.query(`CREATE FUNCTION refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$`);
    await admin.query(`CREATE TRIGGER refuse_audit BEFORE INSERT ON outbox_events FOR EACH ROW WHEN (NEW.topic = 'platform.audit.v1') EXECUTE FUNCTION refuse_audit()`);
    try {
      expect((await call("POST", `/v1/exceptions/${id}/start`, user(RECONCILER), { version: await version(id) })).status).toBe(500);
      expect((await call("POST", `/v1/resolutions/${waiting.id}/approve`, user(APPROVER), { version: waiting.version })).status).toBe(500);
      await expect(run(S, [{ fp: A }, { fp: W }, { fp: P }])).rejects.toThrow(/no audit/); // it would settle one
      await expect(run(S, [{ fp: A }, { fp: W }, { fp: L }, { fp: P }])).rejects.toThrow(/no audit/); // or fail it
    } finally {
      await admin.query(`DROP FUNCTION refuse_audit() CASCADE`);
    }
    expect((await exceptionOf(S, A)).status).toBe("open");
    expect((await resolution(waiting.id)).status).toBe("pending_approval");
    expect((await resolution(applying.id)).status).toBe("applying");
  });
});
