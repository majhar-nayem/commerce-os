// Who calls checkout and how errors leave it. Two kinds of caller (src/http/context.ts):
//   a shopper   the storefront, through the edge: a tenant, and the customer the edge signed in, if any
//   a service   payments, with the service token (internal routes)

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface RequestInfo {
  correlationID: string;
  requestID: string;
}

/** The storefront: a tenant, the customer the edge signed in (X-Customer-Id), and any tokens a guest holds. */
export interface Shopper extends RequestInfo {
  tenantID: string;
  customerID: string | null;
  /** X-Cart-Token: what an anonymous cart was created with. */
  cartToken: string | null;
  /** X-Checkout-Token: what a guest checkout was started with. */
  checkoutToken: string | null;
}

/** Another CommerceOS service calling an internal route for one tenant. */
export interface ServiceCaller extends RequestInfo {
  tenantID: string;
  service: string;
}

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
export const forbiddenService = (service: string) => new ApiError(403, "forbidden", `${service} may not call this route`);
export const conflict = (code: string, why: string, extra: Record<string, unknown> = {}) => new ApiError(409, code, why, extra);
export const unprocessable = (code: string, why: string, extra: Record<string, unknown> = {}) => new ApiError(422, code, why, extra);
/** The work is safe to retry as is: a dependency did not answer, or another driver holds the checkout. */
export const retryLater = (code: string, why: string, extra: Record<string, unknown> = {}) => new ApiError(503, code, why, extra);

/** JSON for the wire: bigints become decimal strings (M2.3). */
export function toJSON(v: unknown): string {
  return JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x));
}

/** A value as the client will receive it, with bigints as strings. */
export function wire(v: unknown): unknown {
  return JSON.parse(toJSON(v));
}
