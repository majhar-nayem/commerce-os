// The HTTP edge of the service: who is calling, input validation, and errors as RFC 9457 problems.
//
//   internal    /internal/v1/*        Bearer service token, X-Tenant-Id, X-Merchant-Id, X-Caller-Service
//   storefront  /v1/storefront/*      the gateway token and X-Tenant-Id; X-Customer-Id when the edge signed the
//                                     shopper in (the edge sets or strips it, never passing a client's)
//   console     everything else       the gateway token and the identity the edge asserted
//
// An unknown path answers 401 before 404, so an unauthenticated caller learns nothing about the API's shape.
import { createHash, timingSafeEqual } from "node:crypto";
import { Catch, createParamDecorator, HttpException, type ArgumentsHost, type ExceptionFilter, type ExecutionContext, type PipeTransform } from "@nestjs/common";
import { auditIP, sqlState } from "@commerceos/runtime";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "pino";
import type { z } from "zod";
import type { Config } from "../config.js";
import { ApiError, notFound, UUID_RE, type Principal, type RequestInfo, type ServiceCaller, type Shopper } from "../model.js";

const PUBLIC = new Set(["/healthz", "/readyz"]);

const TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  428: "Precondition Required",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

export function problem(reply: FastifyReply, status: number, code: string, detail: string, extra: Record<string, unknown> = {}): FastifyReply {
  return reply
    .code(status)
    .type("application/problem+json")
    .send({ type: `https://commerceos.dev/problems/${code}`, title: TITLES[status] ?? "Internal Server Error", status, code, detail, ...extra });
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** Constant-time, whatever the lengths: compares digests. */
export function tokenMatches(got: string | undefined, want: string): boolean {
  if (got === undefined || want === "") {
    return false;
  }
  return timingSafeEqual(sha256(got), sha256(want));
}

interface Attached {
  principal?: Principal;
  service?: ServiceCaller;
  shopper?: Shopper;
}
const attached = new WeakMap<object, Attached>();

function info(req: FastifyRequest, reply: FastifyReply): RequestInfo {
  let corr = String(req.headers["x-correlation-id"] ?? "").toLowerCase();
  if (!UUID_RE.test(corr)) {
    corr = req.id;
  }
  void reply.header("X-Correlation-Id", corr);
  return { correlationID: corr, requestID: req.id };
}

const uuidHeader = (req: FastifyRequest, name: string) => String(req.headers[name] ?? "").toLowerCase();

export function installAccessHook(app: FastifyInstance, cfg: Pick<Config, "gatewayToken" | "serviceToken">): void {
  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    if (route !== undefined && PUBLIC.has(route)) {
      return;
    }
    const tenant = uuidHeader(req, "x-tenant-id");
    if (route?.startsWith("/internal/") === true) {
      const bearer = /^Bearer ([\x21-\x7e]{1,512})$/.exec(String(req.headers.authorization ?? ""))?.[1];
      if (cfg.serviceToken !== "" && !tokenMatches(bearer, cfg.serviceToken)) {
        return problem(reply, 401, "unauthenticated", "send Authorization: Bearer <service token>");
      }
      const merchant = uuidHeader(req, "x-merchant-id");
      const service = String(req.headers["x-caller-service"] ?? "");
      if (!UUID_RE.test(tenant) || !UUID_RE.test(merchant) || !/^[a-z_]{2,40}$/.test(service)) {
        return problem(reply, 401, "unauthenticated", "send X-Tenant-Id, X-Merchant-Id and X-Caller-Service");
      }
      attached.set(req.raw, { service: { tenantID: tenant, merchantID: merchant, service, ...info(req, reply) } });
      return;
    }
    if (cfg.gatewayToken !== "" && !tokenMatches(req.headers["x-gateway-token"] as string | undefined, cfg.gatewayToken)) {
      return problem(reply, 401, "unauthenticated", "the request did not come through the gateway");
    }
    if (route?.startsWith("/v1/storefront/") === true) {
      if (!UUID_RE.test(tenant)) {
        return problem(reply, 401, "unauthenticated", "missing or malformed X-Tenant-Id");
      }
      const customer = uuidHeader(req, "x-customer-id");
      if (customer !== "" && !UUID_RE.test(customer)) {
        return problem(reply, 401, "unauthenticated", "malformed X-Customer-Id");
      }
      attached.set(req.raw, { shopper: { tenantID: tenant, customerID: customer === "" ? null : customer, ...info(req, reply) } });
      return;
    }
    const id = uuidHeader(req, "x-principal-id");
    const type = req.headers["x-principal-type"];
    if (!UUID_RE.test(tenant) || !UUID_RE.test(id) || (type !== "user" && type !== "api_key")) {
      return problem(reply, 401, "unauthenticated", "missing or malformed identity headers");
    }
    // Only the gateway can say where a request came from.
    const clientIP = cfg.gatewayToken === "" ? "" : auditIP(String(req.headers["x-client-ip"] ?? ""));
    attached.set(req.raw, { principal: { tenantID: tenant, type, id, clientIP, ...info(req, reply) } });
  });
}

function attachedTo<K extends keyof Attached>(ctx: ExecutionContext, what: K): NonNullable<Attached[K]> {
  const found = attached.get(ctx.switchToHttp().getRequest<FastifyRequest>().raw)?.[what];
  if (found === undefined) {
    throw new Error(`the access hook attached no ${what} for this route`);
  }
  return found as NonNullable<Attached[K]>;
}

/** The console principal the edge asserted. */
export const Who = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => attachedTo(ctx, "principal"));

/** The service calling an internal route. */
export const Service = createParamDecorator((_: unknown, ctx: ExecutionContext): ServiceCaller => attachedTo(ctx, "service"));

/** Whoever writes from the storefront, signed in or not. */
export const Visitor = createParamDecorator((_: unknown, ctx: ExecutionContext): Shopper => attachedTo(ctx, "shopper"));

export type SignedIn = Shopper & { customerID: string };

/** The signed-in shopper. A guest's conversation goes on by email. */
export const Customer = createParamDecorator((_: unknown, ctx: ExecutionContext): SignedIn => {
  const s = attachedTo(ctx, "shopper");
  if (s.customerID === null) {
    throw new ApiError(401, "sign_in_required", "sign in to see your tickets");
  }
  return { ...s, customerID: s.customerID };
});

/** Validates a body or query against a zod schema. */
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

/** A path id: anything but a lowercase UUID names nothing (404, like an unknown one). */
export class Id implements PipeTransform<string, string> {
  constructor(private readonly what: string) {}

  transform(value: string): string {
    if (!UUID_RE.test(value)) {
      throw notFound(this.what);
    }
    return value;
  }
}

/** Request logs name the path only: a query may hold what somebody searched for. */
export const requestLog = (log: Logger): Logger =>
  log.child({}, { serializers: { req: (r: FastifyRequest) => ({ method: r.method, url: r.url.split("?", 1)[0], remoteAddress: r.ip }) } });

/** Every error leaves as a problem document; internal ones are logged and not described. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly log: Logger) {}

  catch(err: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const req = host.switchToHttp().getRequest<FastifyRequest>();
    if (err instanceof ApiError) {
      if (err.status === 503) {
        void reply.header("Retry-After", "1");
      }
      void problem(reply, err.status, err.code, err.message, err.extra);
      return;
    }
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
        void problem(reply, 400, "invalid_json", "the body must be one JSON object");
        return;
    }
    if (err instanceof HttpException && err.getStatus() < 500) {
      void problem(reply, err.getStatus(), "invalid_request", "the request is not acceptable");
      return;
    }
    const state = sqlState(err);
    if (state === "23505") {
      void problem(reply, 409, "conflict", "a concurrent change got there first: reload and retry");
      return;
    }
    if (state === "23514" || state === "42501") {
      // The code checks first and says why; reaching the database's own check means a gap in that.
      this.log.warn({ err, req_id: req.id }, "refused by a database invariant");
      if (state === "23514") {
        void problem(reply, 409, "refused_by_policy", "the ticket's rules do not allow this");
      } else {
        void problem(reply, 403, "forbidden", "not allowed for this merchant");
      }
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
