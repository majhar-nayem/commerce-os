// The exceptions domain's vocabulary (Part 05 §5.7). The database repeats these as CHECK constraints.

export const TERMINAL_STATUSES = ["resolved", "dismissed"] as const;

export type ExceptionStatus =
  | "open"
  | "assigned"
  | "investigating"
  | "snoozed"
  | "pending_approval"
  | "applying"
  | "resolved"
  | "dismissed"
  | "reopened";

export type Severity = "low" | "medium" | "high" | "critical";

export type ExceptionType =
  | "unmatched_order"
  | "unmatched_capture"
  | "unsettled_capture"
  | "payout_residual"
  | "payout_without_deposit"
  | "deposit_without_payout"
  | "amount_variance"
  | "proposed_match"
  | "duplicate_record"
  | "record_revised"
  | "data_quality"
  | "fx_unexplained"
  | "unsettled_refund";

export const RESOLUTION_KINDS = [
  "confirm_proposed_match",
  "manual_match",
  "unmatch",
  "accept_variance",
  "mark_resolved_externally",
  "expected_later",
  "dismiss_false_positive",
  "refund_customer",
] as const;

export type ResolutionKind = (typeof RESOLUTION_KINDS)[number];

/** Kinds whose effect is a recon directive, observed in a later run (saga S2). */
export type EngineKind = "confirm_proposed_match" | "manual_match" | "unmatch" | "accept_variance";

export type ResolutionStatus = "pending_approval" | "rejected" | "applying" | "applied" | "failed" | "revoked";

/** The recon directive each engine-effect kind records (Part 05 §5.7.4). */
export const DIRECTIVE_KIND: Readonly<Record<EngineKind, "force_match" | "force_unmatch" | "accept_variance">> = {
  confirm_proposed_match: "force_match",
  manual_match: "force_match",
  unmatch: "force_unmatch",
  accept_variance: "accept_variance",
};

export function isEngineKind(kind: ResolutionKind): kind is EngineKind {
  return Object.hasOwn(DIRECTIVE_KIND, kind);
}

/** Roles, as recon names them; the role bindings come from the tenancy replica. */
export const READ_ROLES = ["viewer", "reconciler", "rule_author", "approver", "integrator", "admin"];
/** Who may read an exception's summary: support answers customers with it (SUP-1), and sees no more. */
export const SUMMARY_ROLES = [...READ_ROLES, "support_agent", "support_lead"];
export const WORK_ROLES = ["reconciler", "approver", "admin"];
/** Who may approve, and who may record a directive in recon (its DirectiveRoles). */
export const APPROVER_ROLES = ["approver", "admin"];

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A gateway-asserted caller. Only users write: API keys (and so AI agents) may only read. */
export interface Principal {
  tenantID: string;
  type: "user" | "api_key";
  id: string;
  correlationID: string;
  /** The caller's address as the edge saw it; "" when not known. */
  clientIP: string;
}
