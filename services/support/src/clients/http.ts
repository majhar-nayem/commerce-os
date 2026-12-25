// Calls to other CommerceOS services. Support changes nothing over HTTP: what it asks of others goes to orders
// as a command (src/actions.ts). A result is one of:
//
//   ok        the callee answered, and the body says what
//   missing   404: the callee shows this caller no such record. It may not have heard of it yet
//   refused   another 4xx with a problem code, where the caller asked for something (ai: turned off, no budget)
//   unknown   anything else (timeout, network error, 5xx, 401, 403, a malformed body, an open circuit): the
//             evidence panel says "unavailable", and never shows an old or a guessed value instead
import type { z } from "zod";
import type { Dependency } from "../config.js";
import type { Principal } from "../model.js";

export type Outcome<T> = { kind: "ok"; body: T } | { kind: "missing" } | { kind: "refused"; status: number; code: string } | { kind: "unknown"; reason: string };

export interface CallContext {
  tenantID: string;
  merchantID: string;
  correlationID: string;
  /** Who looks: exceptions and ai apply this person's own scope. */
  principal: Pick<Principal, "type" | "id">;
}

/** How the callee knows who asks: support as a service, or the person, through the edge's own headers. */
export type Identity = "service" | "person";

/** Stops a dead service from holding every panel for a full deadline: opens after `threshold` unknowns. */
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
}

/** The code of a problem document, if that is what it is. */
function codeIn(text: string): string {
  try {
    const { code } = JSON.parse(text) as { code?: unknown };
    return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : "refused";
  } catch {
    return "refused";
  }
}

export class Downstream {
  constructor(
    readonly name: string,
    private readonly dep: Dependency,
    private readonly timeoutMs: number,
    private readonly identity: Identity = "service",
    readonly breaker: Breaker = new Breaker(),
  ) {}

  get<S extends z.ZodType>(ctx: CallContext, path: string, schema: S): Promise<Outcome<z.infer<S>>> {
    return this.call(ctx, path, schema);
  }

  private headers(ctx: CallContext): Record<string, string> {
    const { token } = this.dep;
    const base = { accept: "application/json", "x-tenant-id": ctx.tenantID, "x-correlation-id": ctx.correlationID };
    return this.identity === "person"
      ? { ...base, "x-principal-type": ctx.principal.type, "x-principal-id": ctx.principal.id, ...(token === "" ? {} : { "x-gateway-token": token }) }
      : { ...base, "x-merchant-id": ctx.merchantID, "x-caller-service": "support", ...(token === "" ? {} : { authorization: `Bearer ${token}` }) };
  }

  /** With a body it is a POST on behalf of the person in `ctx`, and a refusal is told apart from no answer. */
  async call<S extends z.ZodType>(ctx: CallContext, path: string, schema: S, body?: unknown): Promise<Outcome<z.infer<S>>> {
    if (!this.breaker.allow()) {
      return { kind: "unknown", reason: `${this.name}: circuit open` };
    }
    const unknown = (reason: string): Outcome<never> => {
      this.breaker.failure();
      return { kind: "unknown", reason: `${this.name}: ${reason}` };
    };
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${this.dep.url}${path}`, {
        headers: { ...this.headers(ctx), ...(body === undefined ? {} : { "content-type": "application/json", "x-on-behalf-of": ctx.principal.id }) },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
      text = await res.text();
    } catch (err) {
      return unknown((err as Error).name === "TimeoutError" ? "timed out" : "unreachable");
    }
    if (res.status === 404) {
      this.breaker.success(); // the service is up and gave an answer
      return { kind: "missing" };
    }
    if (body !== undefined && [403, 409, 429].includes(res.status)) {
      this.breaker.success();
      return { kind: "refused", status: res.status, code: codeIn(text) };
    }
    if (res.status !== 200) {
      return unknown(`answered ${res.status}`);
    }
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      return unknown("answered with a body that is not JSON");
    }
    const r = schema.safeParse(answer);
    if (!r.success) {
      return unknown("answered with an unexpected body");
    }
    this.breaker.success();
    return { kind: "ok", body: r.data as z.infer<S> };
  }
}
