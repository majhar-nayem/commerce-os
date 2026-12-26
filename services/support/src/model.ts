// Who calls support and how errors leave it. Three kinds of caller (src/http/context.ts):
//   a principal   a user or API key the edge authenticated (the console, integrations)
//   a service     ai and dispatcher, with the service token (internal routes)
//   a shopper     the storefront, through the edge, with the customer it signed in, if any
import type { Pool } from "@commerceos/runtime";
import type { Services } from "./clients/services.js";
import type { Config } from "./config.js";
import type { Trace } from "./events.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface RequestInfo {
  correlationID: string;
  requestID: string;
}

export interface Principal extends RequestInfo {
  tenantID: string;
  type: "user" | "api_key";
  id: string;
  /** The caller's address as the edge saw it; "" when not known. */
  clientIP: string;
}

/** Another CommerceOS service calling an internal route for one merchant. */
export interface ServiceCaller extends RequestInfo {
  tenantID: string;
  service: string;
  merchantID: string;
}

/** The storefront: a tenant, and the customer the edge signed in, if any (X-Customer-Id). */
export interface Shopper extends RequestInfo {
  tenantID: string;
  customerID: string | null;
}

/** What the domain functions need besides their transaction. */
export interface Deps {
  pool: Pool;
  /** svc_maintenance: finds a mailbox's tenant, and due work. */
  maint: Pool;
  svc: Services;
  cfg: Config;
}

/** Who did something, for the timeline and the audit trail. */
export interface Actor {
  type: "user" | "api_key" | "customer" | "system";
  id: string;
  /** Where a person or an API key called from; for the audit trail only. */
  clientIP?: string;
}
export const actorOf = (p: Principal): Actor => ({ type: p.type, id: p.id, clientIP: p.clientIP });
export const SYSTEM: Actor = { type: "system", id: "support" };

export const traceOf = (c: { tenantID: string } & RequestInfo): Trace => ({ tenantID: c.tenantID, correlationID: c.correlationID, causationID: c.requestID });

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new ApiError(404, "not_found", `no such ${what}`);
export const forbidden = (why: string) => new ApiError(403, "forbidden", why);
export const conflict = (code: string, why: string, extra: Record<string, unknown> = {}) => new ApiError(409, code, why, extra);
export const unprocessable = (code: string, why: string, extra: Record<string, unknown> = {}) => new ApiError(422, code, why, extra);
/** Nothing was decided: a dependency did not answer. Retry as is. */
export const retryLater = (code: string, why: string) => new ApiError(503, code, why);

/** JSON for the wire and for jsonb: bigints become decimal strings (M2.3). */
export function toJSON(v: unknown): string {
  return JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x));
}

/** A value as the client will receive it, with bigints as strings. */
export function wire(v: unknown): unknown {
  return JSON.parse(toJSON(v));
}
