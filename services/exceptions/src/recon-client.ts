// The recon directive API (POST /v1/scopes/{id}/directives), called through the same gateway
// contract every service uses: a shared token plus asserted identity headers. A directive is
// recorded as the person who authorised it, because recon accepts directives only from users with
// the approver role (its DirectiveRoles), never from a service identity.
import { UUID_RE } from "./model.js";

export interface DirectiveRequest {
  kind: "force_match" | "force_unmatch" | "accept_variance" | "revoke";
  subjects: string[];
  /** The revisions decided on, by record id. */
  subject_revisions?: Record<string, number>;
  justification: string;
  resolution_id?: string;
  revokes_directive_id?: string;
}

export interface RecordedDirective {
  id: string;
  /** RFC 3339 with recon's database precision; runs with as_of at or after it apply the directive. */
  createdAt: string;
}

/** recon answered: `refused` is definite (4xx), so retrying the same request cannot succeed. */
export type DirectiveResult =
  | { outcome: "recorded"; directive: RecordedDirective }
  | { outcome: "refused"; status: number; code: string }
  | { outcome: "unknown"; reason: string };

export interface ReconDirectives {
  record(
    tenantID: string,
    authorUserID: string,
    scopeID: string,
    req: DirectiveRequest,
    correlationID: string,
    signal?: AbortSignal,
  ): Promise<DirectiveResult>;
}

/**
 * The refusals that mean the request itself is wrong (validation, state conflict). Authentication,
 * authorisation and routing failures (401, 403, 404) can be a rotated token, a role replica catching
 * up or a deploy in progress: those are retried like an outage, never turned into a failed resolution.
 */
const DEFINITE = new Set([400, 409, 422]);

export class ReconClient implements ReconDirectives {
  constructor(
    private readonly baseURL: string,
    private readonly gatewayToken: string,
    private readonly timeoutMs = 10_000,
  ) {}

  async record(
    tenantID: string,
    authorUserID: string,
    scopeID: string,
    req: DirectiveRequest,
    correlationID: string,
    signal?: AbortSignal,
  ): Promise<DirectiveResult> {
    if (!UUID_RE.test(scopeID)) {
      return { outcome: "refused", status: 400, code: "invalid_scope" };
    }
    let res: Response;
    try {
      res = await fetch(`${this.baseURL}/v1/scopes/${scopeID}/directives`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Token": this.gatewayToken,
          "X-Tenant-Id": tenantID,
          "X-Principal-Type": "user",
          "X-Principal-Id": authorUserID,
          "X-Correlation-Id": correlationID,
        },
        body: JSON.stringify(req),
        signal: signal === undefined ? AbortSignal.timeout(this.timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
        redirect: "error",
      });
    } catch (err) {
      return { outcome: "unknown", reason: err instanceof Error ? err.message : String(err) };
    }
    const text = await res.text().catch(() => "");
    if (res.status === 200 || res.status === 201) {
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return { outcome: "unknown", reason: "recon answered with malformed JSON" };
      }
      const b = body as { id?: unknown; created_at?: unknown };
      if (typeof b.id !== "string" || !UUID_RE.test(b.id) || typeof b.created_at !== "string" || Number.isNaN(Date.parse(b.created_at))) {
        return { outcome: "unknown", reason: "recon's directive has no id or created_at" };
      }
      return { outcome: "recorded", directive: { id: b.id, createdAt: b.created_at } };
    }
    // Timeouts, throttling, server errors and access failures leave the outcome open: the same request is retried, and
    // recon's idempotency per resolution (or per revoked directive) makes the retry safe.
    if (!DEFINITE.has(res.status)) {
      return { outcome: "unknown", reason: `recon answered ${res.status}` };
    }
    let code = "refused";
    try {
      const p = JSON.parse(text) as { code?: unknown };
      if (typeof p.code === "string" && /^[a-z_]{1,64}$/.test(p.code)) {
        code = p.code;
      }
    } catch {
      // a refusal without a problem document keeps the generic code
    }
    return { outcome: "refused", status: res.status, code };
  }
}
