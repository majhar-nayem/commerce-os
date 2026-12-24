// Calls to other CommerceOS services (CK-2). Every call has a deadline and carries the step's derived
// idempotency key, and its result is one of three outcomes, because a saga must tell them apart:
//
//   ok        2xx: the callee did it, and the body says what
//   refused   a definite 4xx answer (400, 404, 409, 422): the callee did not do it, and will not
//   unknown   timeout, network error, 5xx, 408, 429, a malformed body or an open circuit: it may or
//             may not have happened, so the step is retried with the same key or settled by asking
//
// Treating unknown as refused would leak a reservation, and as ok would place an order nobody paid
// for; the step log records which it was (checkout_steps.state).
//
// A circuit breaker per dependency stops a dead service from holding every request for a full
// deadline: after `threshold` consecutive unknowns it opens and answers unknown at once for `coolMs`,
// then lets one trial call through.
import type { z } from "zod";
import type { Dependency } from "../config.js";

export type Outcome<T> =
  | { kind: "ok"; status: number; body: T }
  | { kind: "refused"; status: number; code: string; detail: string }
  | { kind: "unknown"; reason: string };

export interface CallContext {
  tenantID: string;
  correlationID: string;
}

export class Breaker {
  private failures = 0;
  private openedAt = 0;
  private trial = false;

  constructor(
    private readonly threshold = 5,
    private readonly coolMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether a call may go out now. */
  allow(): boolean {
    if (this.failures < this.threshold) {
      return true;
    }
    if (this.now() - this.openedAt < this.coolMs || this.trial) {
      return false;
    }
    this.trial = true; // half-open: one call decides
    return true;
  }

  success(): void {
    this.failures = 0;
    this.trial = false;
  }

  failure(): void {
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.openedAt = this.now();
    }
    this.trial = false;
  }

  get open(): boolean {
    return this.failures >= this.threshold;
  }
}

const DEFINITE = new Set([400, 401, 403, 404, 409, 410, 422]);

export class Downstream {
  readonly breaker: Breaker;

  constructor(
    readonly name: string,
    private readonly dep: Dependency,
    private readonly timeoutMs: number,
    breaker?: Breaker,
  ) {
    this.breaker = breaker ?? new Breaker();
  }

  async call<S extends z.ZodType>(
    ctx: CallContext,
    method: "GET" | "POST",
    path: string,
    schema: S,
    opts: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<Outcome<z.infer<S>>> {
    if (!this.breaker.allow()) {
      return { kind: "unknown", reason: `${this.name}: circuit open` };
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-tenant-id": ctx.tenantID,
      "x-caller-service": "checkout",
      "x-correlation-id": ctx.correlationID,
    };
    if (this.dep.token !== "") {
      headers.authorization = `Bearer ${this.dep.token}`;
    }
    if (opts.idempotencyKey !== undefined) {
      headers["idempotency-key"] = opts.idempotencyKey;
    }
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${this.dep.url}${path}`, {
        method,
        headers,
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
      text = await res.text();
    } catch (err) {
      this.breaker.failure();
      const e = err as Error;
      return { kind: "unknown", reason: `${this.name}: ${e.name === "TimeoutError" ? "timed out" : "unreachable"}` };
    }
    if (res.status >= 200 && res.status < 300) {
      let parsed: unknown;
      try {
        parsed = text === "" ? {} : JSON.parse(text);
      } catch {
        this.breaker.failure();
        return { kind: "unknown", reason: `${this.name}: answered ${res.status} with a body that is not JSON` };
      }
      const r = schema.safeParse(parsed);
      if (!r.success) {
        // It said yes to something checkout cannot read: what happened is unknown, so it is not a refusal.
        this.breaker.failure();
        return { kind: "unknown", reason: `${this.name}: answered ${res.status} with an unexpected body` };
      }
      this.breaker.success();
      return { kind: "ok", status: res.status, body: r.data as z.infer<S> };
    }
    if (DEFINITE.has(res.status)) {
      // The service is up and gave an answer: that is not a failure of the service.
      this.breaker.success();
      if (res.status === 401 || res.status === 403) {
        // checkout's own credentials are wrong: an operator must fix them, and nothing happened at the callee
        return { kind: "refused", status: res.status, code: "dependency_auth", detail: `${this.name} refused checkout's credentials` };
      }
      let code = `http_${res.status}`;
      let detail = "";
      try {
        const p = JSON.parse(text) as { code?: unknown; detail?: unknown };
        if (typeof p.code === "string" && /^[a-z0-9_]{1,64}$/.test(p.code)) {
          code = p.code;
        }
        if (typeof p.detail === "string") {
          detail = p.detail.slice(0, 300);
        }
      } catch {
        // no problem document: the status is the answer
      }
      return { kind: "refused", status: res.status, code, detail };
    }
    this.breaker.failure();
    return { kind: "unknown", reason: `${this.name}: answered ${res.status}` };
  }
}
