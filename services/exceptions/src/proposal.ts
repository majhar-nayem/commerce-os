// Validating a proposed resolution (WF-13) and deciding whether it needs a second person (E3).
// Pure functions: the workflow supplies the exception and the merchant's policy.
import type { SubjectRef } from "./findings.js";
import { isEngineKind, RESOLUTION_KINDS, UUID_RE, type ResolutionKind } from "./model.js";
import type { MerchantPolicy } from "./store.js";

/** A request the caller got wrong: 422 with a code. */
export class InvalidError extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(detail);
    this.name = "InvalidError";
  }
}

export interface EvidenceRef {
  kind: "run" | "record" | "trace" | "external" | "investigation";
  id: string;
}

export interface ProposalInput {
  kind: string;
  reason_code: string;
  note?: string;
  evidence: { kind: string; id: string }[];
  parameters?: Record<string, unknown>;
  suggested_by?: string;
}

export interface Proposal {
  kind: ResolutionKind;
  reasonCode: string;
  note: string | null;
  evidence: EvidenceRef[];
  /** Normalised, stored as the resolution's immutable parameters. */
  parameters: Record<string, unknown>;
  suggestedBy: string | null;
}

/** Kinds whose note is mandatory (INV-E-4). */
const NOTE_REQUIRED: ReadonlySet<ResolutionKind> = new Set(["accept_variance", "dismiss_false_positive", "refund_customer"]);
const EVIDENCE_KINDS = new Set(["run", "record", "trace", "external", "investigation"]);
/** Notes are written in a text box: they may have lines. */
const WRITTEN = /^[^\u0000-\u0009\u000b-\u001f\u007f]+$/u;
const PRINTABLE = /^[^\u0000-\u001f\u007f]+$/u;
const MAX_SNOOZE_DAYS = 90;

/** Validates a proposal against the exception it resolves. `now` is injected for tests. */
export function validateProposal(input: ProposalInput, subjects: readonly SubjectRef[], now: Date): Proposal {
  if (!(RESOLUTION_KINDS as readonly string[]).includes(input.kind)) {
    throw new InvalidError("invalid_kind", `kind must be one of ${RESOLUTION_KINDS.join(", ")}`);
  }
  const kind = input.kind as ResolutionKind;
  if (kind === "refund_customer") {
    // ADR-003: only payments moves money, and payments is not built yet.
    throw new InvalidError("not_available", "refund_customer needs the payments service, which is not available yet");
  }
  if (!/^[a-z_]{1,64}$/.test(input.reason_code)) {
    throw new InvalidError("invalid_reason_code", "reason_code is a lower-case code such as rounding_difference");
  }
  const note = input.note === undefined ? null : input.note.replaceAll("\r\n", "\n").trim();
  if (note !== null && (note.length > 2000 || !WRITTEN.test(note))) {
    throw new InvalidError("invalid_note", "a note is 1 to 2000 printable characters");
  }
  if (NOTE_REQUIRED.has(kind) && (note === null || note.length < 10)) {
    throw new InvalidError("note_required", `${kind} needs a note of at least 10 characters explaining why`);
  }
  if (input.evidence.length < 1 || input.evidence.length > 20) {
    throw new InvalidError("invalid_evidence", "between 1 and 20 evidence references are required");
  }
  const evidence = input.evidence.map((e) => {
    if (!EVIDENCE_KINDS.has(e.kind) || e.id.length < 1 || e.id.length > 200 || !PRINTABLE.test(e.id)) {
      throw new InvalidError("invalid_evidence", "evidence is {kind: run|record|trace|external|investigation, id}");
    }
    return { kind: e.kind as EvidenceRef["kind"], id: e.id };
  });
  let suggestedBy: string | null = null;
  if (input.suggested_by !== undefined) {
    const m = /^ai:(.+)$/.exec(input.suggested_by);
    if (m === null || !UUID_RE.test(m[1] as string)) {
      throw new InvalidError("invalid_suggested_by", "suggested_by is ai:<investigation id>");
    }
    suggestedBy = input.suggested_by;
  }
  return { kind, reasonCode: input.reason_code, note, evidence, parameters: parameters(kind, input.parameters ?? {}, subjects, now), suggestedBy };
}

function parameters(kind: ResolutionKind, p: Record<string, unknown>, subjects: readonly SubjectRef[], now: Date): Record<string, unknown> {
  const only = (...keys: string[]) => {
    const extra = Object.keys(p).filter((k) => !keys.includes(k));
    if (extra.length > 0) {
      throw new InvalidError("invalid_parameters", `${kind} takes no parameter ${extra.join(", ")}`);
    }
  };
  switch (kind) {
    case "confirm_proposed_match":
    case "manual_match":
    case "accept_variance":
      only("record_ids");
      return withRevisions(recordIDs(kind, p.record_ids, 2, 50, subjects), subjects);
    case "unmatch":
      only("record_ids");
      return { record_ids: recordIDs(kind, p.record_ids, 2, 2, subjects) };
    case "mark_resolved_externally": {
      only("external_reference");
      const ref = p.external_reference;
      if (typeof ref !== "string" || ref.trim().length < 1 || ref.length > 200 || !PRINTABLE.test(ref)) {
        throw new InvalidError("invalid_parameters", "external_reference (e.g. an accounting entry id) is required");
      }
      return { external_reference: ref.trim() };
    }
    case "expected_later": {
      only("until");
      const until = typeof p.until === "string" ? new Date(p.until) : undefined;
      const max = now.getTime() + MAX_SNOOZE_DAYS * 86_400_000;
      if (until === undefined || Number.isNaN(until.getTime()) || until.getTime() <= now.getTime() || until.getTime() > max) {
        throw new InvalidError("invalid_parameters", `until is a time in the next ${MAX_SNOOZE_DAYS} days (RFC 3339)`);
      }
      return { until: until.toISOString() };
    }
    case "dismiss_false_positive": {
      only("suppress_days");
      const days = p.suppress_days ?? 90;
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) {
        throw new InvalidError("invalid_parameters", "suppress_days is a whole number of days, 1 to 365");
      }
      return { suppress_days: days };
    }
    case "refund_customer":
      throw new InvalidError("not_available", "refund_customer is not available yet");
  }
}

/**
 * Keeps the revisions the proposer saw. An order's payment has one record id for all its revisions, so
 * without them an approval would settle whatever the order says by then.
 */
function withRevisions(ids: string[], subjects: readonly SubjectRef[]): Record<string, unknown> {
  const seen = subjects.filter((s) => s.revision !== undefined && ids.includes(s.id)).map((s) => [s.id, s.revision]);
  return seen.length === 0 ? { record_ids: ids } : { record_ids: ids, record_revisions: Object.fromEntries(seen) };
}

function recordIDs(kind: ResolutionKind, v: unknown, min: number, max: number, subjects: readonly SubjectRef[]): string[] {
  if (!Array.isArray(v) || v.length < min || v.length > max || !v.every((x) => typeof x === "string" && UUID_RE.test(x.toLowerCase()))) {
    throw new InvalidError("invalid_parameters", `${kind} takes ${min === max ? min : `${min} to ${max}`} record ids in record_ids`);
  }
  const ids = (v as string[]).map((x) => x.toLowerCase());
  if (new Set(ids).size !== ids.length) {
    throw new InvalidError("invalid_parameters", "record_ids must be distinct");
  }
  if (!ids.some((id) => subjects.some((s) => s.id === id))) {
    throw new InvalidError("invalid_parameters", "record_ids must include a record of this exception");
  }
  return ids;
}

/**
 * Whether a second person must approve (E3, WF-13): always for unmatch and refunds; never for a
 * snooze; for the rest when the amount reaches the merchant's threshold. A threshold in another
 * currency cannot be compared without a rate, and an unknown merchant has no threshold: both need
 * approval. An engine-effect resolution also needs one when its proposer may not apply directives
 * (recon accepts them only from approvers), so a reconciler's match is always seen by an approver.
 */
export function needsApproval(
  kind: ResolutionKind,
  amountMinor: bigint,
  currency: string,
  policy: MerchantPolicy | undefined,
  proposerMayApply: boolean,
): boolean {
  if (kind === "unmatch" || kind === "refund_customer") {
    return true;
  }
  if (kind === "expected_later") {
    return false;
  }
  if (isEngineKind(kind) && !proposerMayApply) {
    return true;
  }
  if (policy === undefined || policy.reportingCurrency !== currency) {
    return true;
  }
  const abs = amountMinor < 0n ? -amountMinor : amountMinor;
  return abs >= policy.approvalThresholdMinor;
}
