// Who may call what, decided before Nest sees the request. A Fastify onRequest hook classifies every
// request by its matched route (never the raw URL: the router decodes the path, so /%76%31/... would
// slip past a check on the text) and runs before the body is parsed, so an unauthenticated caller
// learns nothing about the API's shapes and costs no parsing:
//
//   public    /healthz, /readyz
//   operator  /v1/operator/*          Bearer operator token, or the bootstrap token
//   edge      /v1/authn,              the gateway token only: the caller is not yet authenticated
//             /v1/invitations/accept,
//             /v1/shops/:handle
//   shopper   /v1/storefront/*        the gateway token and the shop's tenant; X-Customer-Id when the edge
//                                     found whose session it is (/v1/storefront/authn)
//   service   /internal/v1/*          dispatcher's own token, and the tenant and merchant it writes for
//   tenant    everything else         the gateway token and the identity the edge asserted
//
// An unknown path answers 401 before 404 for the same reason. Errors leave as RFC 9457 problems.
import { isIP } from "node:net";
import { Catch, createParamDecorator, HttpException, type ArgumentsHost, type ExceptionFilter, type ExecutionContext, type PipeTransform } from "@nestjs/common";
import { sqlState } from "@commerceos/runtime";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "pino";
import type { z } from "zod";
import type { Config } from "../config.js";
import type { Shopper, SignedIn } from "../customers/accounts.js";
import { ApiError, UUID_RE, type Operator, type Principal } from "../model.js";
import type { Authority } from "../operator.js";
import { tokenMatches } from "../secrets.js";

const PUBLIC = new Set(["/healthz", "/readyz"]);
const EDGE = new Set(["/v1/authn", "/v1/invitations/accept", "/v1/shops/:handle"]);

const TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  410: "Gone",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

export function problem(reply: FastifyReply, status: number, code: string, detail: string, extra: Record<string, unknown> = {}): FastifyReply {
  return reply
    .code(status)
    .type("application/problem+json")
    .send({ type: `https://commerceos.dev/problems/${code}`, title: TITLES[status] ?? "Internal Server Error", status, code, detail, ...extra });
}

export interface RequestInfo {
  correlationID: string;
  requestID: string;
  clientIP: string;
}

interface Attached {
  principal?: Principal;
  operator?: { op: Operator; authority: Authority };
  shopper?: Shopper;
  service?: { tenantID: string; merchantID: string };
  meta: RequestInfo;
}
const attached = new WeakMap<object, Attached>();

/** Request ids and the client's address; X-Client-Ip only counts on requests that came through the edge. */
function info(req: FastifyRequest, reply: FastifyReply, viaEdge: boolean): RequestInfo {
  let corr = String(req.headers["x-correlation-id"] ?? "").toLowerCase();
  if (!UUID_RE.test(corr)) {
    corr = req.id;
  }
  void reply.header("X-Correlation-Id", corr);
  // The edge writes the client's address; a direct caller (operator tooling) is its own address,
  // whatever it claims.
  const fwd = viaEdge ? String(req.headers["x-client-ip"] ?? "") : "";
  return { correlationID: corr, requestID: req.id, clientIP: isIP(fwd) !== 0 ? fwd : req.ip };
}

export function installAccessHook(app: FastifyInstance, cfg: Config): void {
  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    if (route !== undefined && PUBLIC.has(route)) {
      return;
    }
    if (route !== undefined && route.startsWith("/v1/operator/")) {
      const m = info(req, reply, false);
      const auth = /^Bearer ([\x21-\x7e]{1,512})$/.exec(String(req.headers.authorization ?? ""))?.[1];
      let authority: Authority | undefined;
      if (tokenMatches(auth, cfg.operatorToken)) {
        authority = "operator";
      } else if (tokenMatches(auth, cfg.bootstrapToken)) {
        authority = cfg.bootstrapReenabled ? "bootstrap_reenabled" : "bootstrap";
      }
      if (authority === undefined) {
        return problem(reply, 401, "unauthenticated", "send Authorization: Bearer <operator or bootstrap token>");
      }
      const via = authority === "operator" ? "operator_token" : "bootstrap_token";
      attached.set(req.raw, { meta: m, operator: { op: { via, ...m }, authority } });
      return;
    }
    if (route !== undefined && route.startsWith("/internal/")) {
      const auth = /^Bearer ([\x21-\x7e]{1,512})$/.exec(String(req.headers.authorization ?? ""))?.[1];
      const tenantID = String(req.headers["x-tenant-id"] ?? "").toLowerCase();
      const merchantID = String(req.headers["x-merchant-id"] ?? "").toLowerCase();
      if (!tokenMatches(auth, cfg.customers?.dispatcherToken ?? "") || !UUID_RE.test(tenantID) || !UUID_RE.test(merchantID)) {
        return problem(reply, 401, "unauthenticated", "send the service token and name a tenant and a merchant");
      }
      attached.set(req.raw, { meta: info(req, reply, false), service: { tenantID, merchantID } });
      return;
    }
    if (cfg.gatewayToken !== "" && !tokenMatches(req.headers["x-gateway-token"] as string | undefined, cfg.gatewayToken)) {
      return problem(reply, 401, "unauthenticated", "the request did not come through the gateway");
    }
    const m = info(req, reply, true);
    if (route !== undefined && EDGE.has(route)) {
      attached.set(req.raw, { meta: m });
      return;
    }
    const tenant = String(req.headers["x-tenant-id"] ?? "").toLowerCase();
    if (route !== undefined && route.startsWith("/v1/storefront/")) {
      const customer = String(req.headers["x-customer-id"] ?? "").toLowerCase();
      if (!UUID_RE.test(tenant) || (customer !== "" && !UUID_RE.test(customer))) {
        return problem(reply, 401, "unauthenticated", "missing or malformed identity headers");
      }
      attached.set(req.raw, { meta: m, shopper: { tenantID: tenant, customerID: customer === "" ? null : customer, ...m } });
      return;
    }
    const id = String(req.headers["x-principal-id"] ?? "").toLowerCase();
    const type = req.headers["x-principal-type"];
    if (!UUID_RE.test(tenant) || !UUID_RE.test(id) || (type !== "user" && type !== "api_key")) {
      return problem(reply, 401, "unauthenticated", "missing or malformed identity headers");
    }
    attached.set(req.raw, { meta: m, principal: { tenantID: tenant, type, id, ...m } });
  });
}

function attachedTo(ctx: ExecutionContext): Attached {
  const req = ctx.switchToHttp().getRequest<FastifyRequest>();
  const a = attached.get(req.raw);
  if (a === undefined) {
    throw new Error("the access hook did not run for this route");
  }
  return a;
}

/** The tenant principal the edge asserted. */
export const Who = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => {
  const p = attachedTo(ctx).principal;
  if (p === undefined) {
    throw new Error("route has no tenant principal");
  }
  return p;
});

/** The operator and how they authenticated. */
export const OperatorOf = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  const o = attachedTo(ctx).operator;
  if (o === undefined) {
    throw new Error("route has no operator");
  }
  return o;
});

/** Somebody in a shop, signed in or not. */
export const ShopperOf = createParamDecorator((_: unknown, ctx: ExecutionContext): Shopper => {
  const s = attachedTo(ctx).shopper;
  if (s === undefined) {
    throw new Error("route has no shopper");
  }
  return s;
});

/** A signed-in shopper; 401 for anybody else. */
export const CustomerOf = createParamDecorator((_: unknown, ctx: ExecutionContext): SignedIn => {
  const s = attachedTo(ctx).shopper;
  if (s === undefined || s.customerID === null) {
    throw new ApiError(401, "sign_in_required", "sign in first");
  }
  return { ...s, customerID: s.customerID };
});

/** The tenant and merchant a service asks for. */
export const ServiceOf = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  const s = attachedTo(ctx).service;
  if (s === undefined) {
    throw new Error("route has no calling service");
  }
  return s;
});

/** Correlation, request id and client address, for routes without a principal. */
export const Info = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestInfo => attachedTo(ctx).meta);

/** Validates a body or query against a zod schema: strict, no coercion. */
export class Zod<S extends z.ZodType> implements PipeTransform<unknown, z.infer<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.infer<S> {
    const r = this.schema.safeParse(value ?? {});
    if (!r.success) {
      const first = r.error.issues[0];
      const where = first === undefined || first.path.length === 0 ? "" : `${first.path.join(".")}: `;
      throw new ApiError(400, "invalid_request", `${where}${first?.message ?? "the request does not match the documented shape"}`);
    }
    return r.data;
  }
}

/** Every error leaves as a problem document; internal ones are logged and not described. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly log: Logger) {}

  catch(err: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const req = host.switchToHttp().getRequest<FastifyRequest>();
    if (err instanceof ApiError) {
      if (err.status >= 500) {
        this.log.error({ err: err.cause ?? err, req_id: req.id, code: err.code }, "request failed");
      }
      void problem(reply, err.status, err.code, err.message, err.extra);
      return;
    }
    // Body errors reach here as Nest HttpExceptions (Nest wraps Fastify's parser errors) or, on paths
    // Nest does not wrap, as Fastify errors with a statusCode.
    const status = err instanceof HttpException ? err.getStatus() : (err as { statusCode?: number }).statusCode;
    switch (status) {
      case 404:
        void problem(reply, 404, "not_found", "no such route");
        return;
      case 413:
        void problem(reply, 413, "body_too_large", "the request body is too large");
        return;
      case 415:
        void problem(reply, 415, "unsupported_media_type", "send application/json");
        return;
      case 400:
        // Validation errors are ApiErrors; a 400 from the framework is a body that is not JSON.
        void problem(reply, 400, "invalid_json", "the body must be one JSON object");
        return;
    }
    if (err instanceof HttpException && err.getStatus() < 500) {
      void problem(reply, err.getStatus(), "invalid_request", "the request is not acceptable");
      return;
    }
    const state = sqlState(err);
    if (state === "23514" && /must keep at least one active admin/.test(String((err as Error).message))) {
      void problem(reply, 409, "last_admin", "the tenant must keep at least one active tenant-wide admin (INV-T-5)");
      return;
    }
    if (state === "23505") {
      void problem(reply, 409, "conflict", "a concurrent change got there first: reload and retry");
      return;
    }
    if (state.startsWith("22")) {
      void problem(reply, 400, "invalid_request", "a value is out of range or malformed");
      return;
    }
    if (state === "40001" || state === "40P01" || state === "55P03" || state === "57014") {
      void reply.header("Retry-After", "1");
      void problem(reply, 503, "retry", "the request conflicted with another; retry it");
      return;
    }
    this.log.error({ err, req_id: req.id }, "request failed");
    void problem(reply, 500, "internal", "something went wrong; it has been logged");
  }
}
