// The exceptions API (Part 06). Identity is asserted by the API gateway in headers until the platform
// service exists [OPEN: verify a signed gateway assertion or mTLS]; a shared token, compared in
// constant time, keeps the service from trusting a direct caller. Bodies are validated strictly:
// unknown fields are errors, nothing is coerced. Errors are RFC 9457 problem documents.
import { timingSafeEqual, createHash } from "node:crypto";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { Logger } from "pino";
import { v4 as uuidv4 } from "uuid";
import { auditIP, inTenant, sqlState, type Pool, type Tx } from "@commerceos/runtime";
import { UUID_RE, type Principal } from "./model.js";
import * as wf from "./workflow.js";

export interface ApiDeps {
  pool: Pool;
  gatewayToken: string;
  log: Logger;
  ready: () => Promise<void>;
  now?: () => Date;
}

const MAX_BODY = 64 * 1024;

function problem(reply: FastifyReply, status: number, code: string, detail: string, extra: Record<string, unknown> = {}): FastifyReply {
  const title = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 413: "Content Too Large", 415: "Unsupported Media Type", 422: "Unprocessable Content", 503: "Service Unavailable" }[status] ?? "Internal Server Error";
  return reply
    .code(status)
    .type("application/problem+json")
    .send({ type: `https://commerceos.dev/problems/${code}`, title, status, code, detail, ...extra });
}

function tokenMatches(got: string | undefined, want: string): boolean {
  // Hash both sides so the comparison is constant-time whatever the lengths.
  const a = createHash("sha256").update(got ?? "").digest();
  const b = createHash("sha256").update(want).digest();
  return timingSafeEqual(a, b) && got !== undefined;
}

const versionBody = { type: "integer", minimum: 1 } as const;
const uuid = { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" } as const;
const strict = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", additionalProperties: false, properties, required });

const schemas = {
  assign: strict({ assignee_user_id: uuid, version: versionBody }, ["assignee_user_id", "version"]),
  version: strict({ version: versionBody }, ["version"]),
  comment: strict({ body: { type: "string", minLength: 1, maxLength: 10_000 } }, ["body"]),
  reject: strict({ version: versionBody, reason: { type: "string", maxLength: 500 } }, ["version"]),
  propose: strict(
    {
      version: versionBody,
      kind: { type: "string", maxLength: 64 },
      reason_code: { type: "string", maxLength: 64 },
      note: { type: "string", maxLength: 2000 },
      evidence: {
        type: "array",
        maxItems: 20,
        items: strict({ kind: { type: "string", maxLength: 32 }, id: { type: "string", maxLength: 200 } }, ["kind", "id"]),
      },
      // Flat: strings, integers, or a short list of strings (record ids). No nesting to recurse into.
      parameters: {
        type: "object",
        maxProperties: 4,
        propertyNames: { maxLength: 64 },
        additionalProperties: {
          anyOf: [
            { type: "string", maxLength: 200 },
            { type: "integer" },
            { type: "array", maxItems: 50, items: { type: "string", maxLength: 200 } },
          ],
        },
      },
      suggested_by: { type: "string", maxLength: 64 },
    },
    ["version", "kind", "reason_code", "evidence"],
  ),
};

type Body<T> = FastifyRequest<{ Params: { id: string }; Body: T }>;

export function buildApi(d: ApiDeps) {
  const app = Fastify({
    loggerInstance: d.log,
    bodyLimit: MAX_BODY,
    genReqId: () => uuidv4(),
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false, allErrors: false } },
  });
  const now = d.now ?? (() => new Date());

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof wf.ApiError) {
      return problem(reply, err.status, err.code, err.message, err.extra);
    }
    const e = err as { validation?: unknown; statusCode?: number; code?: string; message?: string };
    if (e.validation !== undefined) {
      return problem(reply, 400, "invalid_request", e.message ?? "the request does not match the documented shape");
    }
    if (e.statusCode === 413) {
      return problem(reply, 413, "body_too_large", "the request body is too large");
    }
    if (e.statusCode === 415) {
      return problem(reply, 415, "unsupported_media_type", "send application/json");
    }
    if (e.statusCode === 400) {
      return problem(reply, 400, "invalid_json", "the body must be one JSON object");
    }
    const state = sqlState(err);
    if (state === "23505") {
      // A concurrent request or run made the same change first (e.g. one open exception per problem).
      return problem(reply, 409, "conflict", "a concurrent change got there first: reload and retry");
    }
    if (state.startsWith("22")) {
      return problem(reply, 400, "invalid_request", "a value is out of range or malformed");
    }
    if (state === "40001" || state === "40P01" || state === "55P03" || state === "57014") {
      void reply.header("Retry-After", "1");
      return problem(reply, 503, "retry", "the request conflicted with another; retry it");
    }
    req.log.error({ err }, "request failed");
    return problem(reply, 500, "internal", "something went wrong; it has been logged");
  });

  app.setNotFoundHandler((_req, reply) => problem(reply, 404, "not_found", "no such route"));

  app.get("/healthz", async (_req, reply) => reply.code(204).send());
  app.get("/readyz", async (req, reply) => {
    try {
      await d.ready();
      return reply.code(204).send();
    } catch (err) {
      req.log.warn({ err }, "not ready");
      return reply.code(503).send();
    }
  });

  /** Reads the gateway-asserted identity: every value must be well formed; nothing defaults. */
  const principal = (req: FastifyRequest, reply: FastifyReply): Principal | undefined => {
    if (d.gatewayToken !== "" && !tokenMatches(req.headers["x-gateway-token"] as string | undefined, d.gatewayToken)) {
      void problem(reply, 401, "unauthenticated", "the request did not come through the gateway");
      return undefined;
    }
    const tenant = String(req.headers["x-tenant-id"] ?? "").toLowerCase();
    const id = String(req.headers["x-principal-id"] ?? "").toLowerCase();
    const type = req.headers["x-principal-type"];
    if (!UUID_RE.test(tenant) || !UUID_RE.test(id) || (type !== "user" && type !== "api_key")) {
      void problem(reply, 401, "unauthenticated", "missing or malformed identity headers");
      return undefined;
    }
    let corr = String(req.headers["x-correlation-id"] ?? "").toLowerCase();
    if (!UUID_RE.test(corr)) {
      corr = req.id;
    }
    void reply.header("X-Correlation-Id", corr);
    // Only the gateway can say where a request came from.
    const clientIP = d.gatewayToken === "" ? "" : auditIP(String(req.headers["x-client-ip"] ?? ""));
    return { tenantID: tenant, type, id, correlationID: corr, clientIP };
  };

  // Identity first, before the body is parsed or validated: an unauthenticated caller learns nothing
  // about the API's shapes, and costs no parsing.
  const principals = new WeakMap<FastifyRequest, Principal>();
  // Keyed on the matched route, never the raw URL: the router decodes the path, so a check on the
  // URL text can be sidestepped (/%76%31/...). Every route but the probes needs an identity, and an
  // unknown path answers 401 before 404, so the route table is not probeable either.
  const PUBLIC = new Set(["/healthz", "/readyz"]);
  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    if (route !== undefined && PUBLIC.has(route)) {
      return;
    }
    const p = principal(req, reply);
    if (p === undefined) {
      return reply;
    }
    principals.set(req, p);
  });
  const who = (req: FastifyRequest): Principal => {
    const p = principals.get(req);
    if (p === undefined) {
      throw new Error("route without an authenticated principal");
    }
    return p;
  };

  /** Runs a handler in the caller's tenant transaction. */
  const tx = <T>(p: Principal, fn: (tx: Tx) => Promise<T>): Promise<T> => inTenant(d.pool, p.tenantID, fn);

  app.get("/v1/exceptions", async (req: FastifyRequest<{ Querystring: Record<string, string | string[] | undefined> }>, reply) => {
    const p = who(req);
    const q = req.query;
    const one = (k: string): string | undefined => {
      const v = q[k];
      if (Array.isArray(v)) {
        throw new wf.ApiError(400, "invalid_request", `${k} is given once`);
      }
      return v === undefined || v === "" ? undefined : v;
    };
    const merchant = one("merchant_id")?.toLowerCase();
    if (merchant === undefined) {
      throw new wf.ApiError(400, "invalid_request", "merchant_id is required");
    }
    const limitText = one("limit");
    if (limitText !== undefined && !/^([1-9]|[1-9][0-9]|1[0-9]{2}|200)$/.test(limitText)) {
      throw new wf.ApiError(400, "invalid_request", "limit is 1 to 200");
    }
    const status = one("status");
    const type = one("type");
    if ((status !== undefined && !/^[a-z_]{1,32}$/.test(status)) || (type !== undefined && !/^[a-z_]{1,64}$/.test(type))) {
      throw new wf.ApiError(400, "invalid_request", "status and type are codes such as open or unmatched_order");
    }
    const cursor = one("cursor");
    const assignee = one("assignee")?.toLowerCase();
    const query: wf.QueueQuery = { merchant_id: merchant };
    if (status !== undefined) query.status = status;
    if (type !== undefined) query.type = type;
    if (assignee !== undefined) query.assignee = assignee;
    if (limitText !== undefined) query.limit = Number(limitText);
    if (cursor !== undefined) {
      if (cursor.length > 512) {
        throw new wf.ApiError(400, "invalid_cursor", "cursor is not one this API issued");
      }
      query.cursor = cursor;
    }
    return reply.send(await tx(p, (t) => wf.listQueue(t, p, query)));
  });

  app.get("/v1/exceptions/:id", async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const p = who(req);
    return reply.send(await tx(p, (t) => wf.getException(t, p, req.params.id.toLowerCase())));
  });

  app.get("/v1/exceptions/:id/summary", async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const p = who(req);
    return reply.send(await tx(p, (t) => wf.getSummary(t, p, req.params.id.toLowerCase())));
  });

  app.post("/v1/exceptions/:id/assign", { schema: { body: schemas.assign } }, async (req: Body<{ assignee_user_id: string; version: number }>, reply) => {
    const p = who(req);
    return reply.send(await tx(p, (t) => wf.assign(t, p, req.params.id.toLowerCase(), req.body)));
  });

  app.post("/v1/exceptions/:id/start", { schema: { body: schemas.version } }, async (req: Body<{ version: number }>, reply) => {
    const p = who(req);
    return reply.send(await tx(p, (t) => wf.start(t, p, req.params.id.toLowerCase(), req.body)));
  });

  app.post("/v1/exceptions/:id/comments", { schema: { body: schemas.comment } }, async (req: Body<{ body: string }>, reply) => {
    const p = who(req);
    return reply.code(201).send(await tx(p, (t) => wf.comment(t, p, req.params.id.toLowerCase(), req.body)));
  });

  app.post("/v1/exceptions/:id/reopen", { schema: { body: schemas.version } }, async (req: Body<{ version: number }>, reply) => {
    const p = who(req);
    return reply.send(await tx(p, (t) => wf.reopen(t, p, req.params.id.toLowerCase(), req.body)));
  });

  app.post("/v1/exceptions/:id/resolutions", { schema: { body: schemas.propose } }, async (req: Body<wf.ProposeBody>, reply) => {
    const p = who(req);
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !/^[\x21-\x7e]{8,255}$/.test(key)) {
      throw new wf.ApiError(400, "idempotency_key_required", "send an Idempotency-Key header of 8 to 255 printable characters");
    }
    const out = await tx(p, (t) => wf.propose(t, p, req.params.id.toLowerCase(), req.body, key, now()));
    return reply.code(out.status).send(out.body);
  });

  app.post("/v1/resolutions/:id/approve", { schema: { body: schemas.version } }, async (req: Body<{ version: number }>, reply) => {
    const p = who(req);
    return reply.send(await tx(p, (t) => wf.approve(t, p, req.params.id.toLowerCase(), req.body)));
  });

  for (const [path, withdraw] of [
    ["reject", false],
    ["withdraw", true],
  ] as const) {
    app.post(`/v1/resolutions/:id/${path}`, { schema: { body: schemas.reject } }, async (req: Body<{ version: number; reason?: string }>, reply) => {
      const p = who(req);
      return reply.send(await tx(p, (t) => wf.reject(t, p, req.params.id.toLowerCase(), req.body, withdraw)));
    });
  }

  return app;
}
