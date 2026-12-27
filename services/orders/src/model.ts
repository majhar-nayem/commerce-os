// Who calls orders and how errors leave it. Three kinds of caller (src/http/context.ts):
//   a principal   a user or API key the edge authenticated (the console, integrations)
//   a service     checkout, fulfilment, support and others, with the service token (internal routes)
//   a shopper     the storefront, through the edge, with the customer it signed in

import type { AuditActor } from "@commerceos/runtime";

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

/** Another CommerceOS service calling an internal route for one tenant. */
export interface ServiceCaller extends RequestInfo {
  tenantID: string;
  service: string;
}

/** The storefront: a tenant, and the customer the edge signed in, if any (X-Customer-Id). */
export interface Shopper extends RequestInfo {
  tenantID: string;
  customerID: string | null;
}

/** Who is behind a decision: the ID kept with the money, and the label on the order's timeline. */
export interface Actor {
  id: string;
  label: string;
  /** Staff only: how the audit log names them (WF-15). A shopper's own acts are on the order's timeline. */
  audit?: AuditActor;
  /** The service whose command carried the request, and its own ID for it. */
  via?: { source_service: string; source_id?: string };
}

export const staff = (p: AuditActor): Actor => ({ id: p.id, label: `staff:${p.id}`, audit: p });
export const customer = (id: string): Actor => ({ id, label: `customer:${id}` });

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
/** Nothing was decided: a dependency did not answer, or this service has not caught up. Retry as is. */
export const retryLater = (code: string, why: string) => new ApiError(503, code, why);

/** JSON for the wire and for jsonb: bigints become decimal strings (M2.3). */
export function toJSON(v: unknown): string {
  return JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x));
}

/** A value as the client will receive it, with bigints as strings. */
export function wire(v: unknown): unknown {
  return JSON.parse(toJSON(v));
}
