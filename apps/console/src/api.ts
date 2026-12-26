// The console's one way to the API: same-origin requests that carry the session cookie, which this
// code cannot read. Errors arrive as problem documents and leave as Problem.

export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail);
    this.name = "Problem";
  }
}

/**
 * Parses an answer without losing a digit. Some services write amounts as JSON numbers up to 2^63,
 * and a JavaScript number is exact to 2^53 only, so every *_minor is read from its source text and
 * kept as a string. A number that cannot be kept exactly is an error, never a rounded amount.
 */
export function parseAnswer(text: string): unknown {
  return JSON.parse(text, function (key: string, value: unknown, context?: { source?: string }) {
    if (typeof value !== "number") {
      return value;
    }
    if (key.endsWith("_minor")) {
      const source = context?.source ?? (Number.isSafeInteger(value) ? String(value) : undefined);
      if (source === undefined || !/^-?(0|[1-9][0-9]*)$/.test(source)) {
        throw new Problem(0, "unreadable_amount", `an amount could not be read exactly (${key})`);
      }
      return source === "-0" ? "0" : source;
    }
    return value;
  } as (this: unknown, key: string, value: unknown) => unknown);
}

const TENANT = "commerceos.tenant";
export const tenant = {
  get: (): string | null => localStorage.getItem(TENANT),
  set: (slug: string): void => localStorage.setItem(TENANT, slug),
  clear: (): void => localStorage.removeItem(TENANT),
};

export interface Send {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  idempotencyKey?: string;
  /** A POST that changes nothing, such as a search: a lost answer leaves no doubt. */
  reads?: true;
  signal?: AbortSignal;
}

export async function api<T>(path: string, o: Send = {}): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  const slug = tenant.get();
  if (slug !== null) {
    headers["x-tenant-slug"] = slug;
  }
  if (o.idempotencyKey !== undefined) {
    headers["idempotency-key"] = o.idempotencyKey;
  }
  if (o.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const method = o.method ?? "GET";
  let res: Response;
  let text: string;
  try {
    res = await fetch(`/api/v1/${path}`, {
      method,
      headers,
      credentials: "same-origin",
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
      ...(o.signal === undefined ? {} : { signal: o.signal }),
    });
    text = await res.text();
  } catch (err) {
    if (o.signal?.aborted === true) {
      throw err;
    }
    // A write whose answer was lost may have been done.
    throw method === "GET" || o.reads === true
      ? new Problem(0, "offline", "The console could not reach the server. Check your connection and try again.")
      : new Problem(0, "outcome_unknown", "The connection broke before the answer arrived, so this may have been done. Reload before trying again.");
  }
  if (res.ok) {
    return (text === "" ? undefined : parseAnswer(text)) as T;
  }
  let p: Record<string, unknown> = {};
  try {
    p = parseAnswer(text) as Record<string, unknown>;
  } catch {
    // not one of ours: a proxy's page, or nothing
  }
  const { status: _s, code, detail, title: _t, type: _u, ...extra } = p;
  throw new Problem(res.status, typeof code === "string" ? code : "unknown", typeof detail === "string" ? detail : `The server answered ${res.status}.`, extra);
}

/** Builds a query string, leaving out what is not set. */
export function query(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      q.set(k, String(v));
    }
  }
  const s = q.toString();
  return s === "" ? "" : `?${s}`;
}
