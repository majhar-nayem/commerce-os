// The platform's vocabulary (Part 05 §5.4) and the API's error type. The database repeats the rules
// as CHECK constraints, triggers and RLS; these checks give callers precise errors first.

import { exponent } from "@commerceos/money";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Who is calling, as the edge asserted it after /v1/authn. */
export interface Principal {
  tenantID: string;
  type: "user" | "api_key";
  id: string;
  correlationID: string;
  requestID: string;
  clientIP: string;
}

/** An installation operator (WF-02): authenticated by the operator or bootstrap token. */
export interface Operator {
  via: "operator_token" | "bootstrap_token";
  correlationID: string;
  requestID: string;
  clientIP: string;
}

/** The nil UUID marks the installation operator where a column names who granted or created. */
export const OPERATOR_ID = "00000000-0000-0000-0000-000000000000";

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

export function checkVersion(current: bigint | number, given: number): void {
  if (BigInt(current) !== BigInt(given)) {
    throw new ApiError(409, "version_conflict", "the resource changed since you read it: reload and retry", {
      current_version: Number(current),
    });
  }
}

// IANA time zones this runtime knows (WF-03 "invalid time zone → 422 listing valid examples").
const ZONES = new Set<string>([...Intl.supportedValuesOf("timeZone"), "UTC"]);
export const ZONE_EXAMPLES = ["Asia/Dhaka", "Europe/London", "America/New_York", "UTC"];

export function validTimeZone(tz: string): boolean {
  return ZONES.has(tz);
}

/** Every amount of a merchant is shown and compared in its currency, so one that does not exist breaks them all. */
export function requireCurrency(field: string, code: string): void {
  try {
    exponent(code);
  } catch {
    throw new ApiError(422, "invalid_currency", `${field} must be an ISO 4217 currency code`);
  }
}

export function requireTimeZone(field: string, tz: string): void {
  if (!validTimeZone(tz)) {
    throw new ApiError(422, "invalid_timezone", `${field} must be an IANA time zone name`, { examples: ZONE_EXAMPLES });
  }
}
