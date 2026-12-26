import { describe, expect, it } from "vitest";
import type { SubjectRef } from "../../src/findings.js";
import { InvalidError, needsApproval, validateProposal, type ProposalInput } from "../../src/proposal.js";

const NOW = new Date("2026-12-21T00:00:00Z");
const A = "0190f3a2-0000-7000-8000-000000000001";
const B = "0190f3a2-0000-7000-8000-000000000002";
const C = "0190f3a2-0000-7000-8000-000000000003";
const subjects: SubjectRef[] = [{ kind: "order", id: A, account_id: C, external_id: "ord-1" }];
const base = (over: Partial<ProposalInput>): ProposalInput => ({
  kind: "manual_match",
  reason_code: "matched_manually",
  evidence: [{ kind: "record", id: B }],
  parameters: { record_ids: [A, B] },
  ...over,
});
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof InvalidError) {
      return err.code;
    }
    throw err;
  }
  return "ok";
};

describe("validateProposal", () => {
  it("normalises record ids and keeps the evidence", () => {
    const p = validateProposal(base({ parameters: { record_ids: [A, B.toUpperCase()] } }), subjects, NOW);
    expect(p.parameters).toEqual({ record_ids: [A, B] });
    expect(p.evidence).toEqual([{ kind: "record", id: B }]);
  });

  it.each([
    ["an unknown kind", base({ kind: "delete_everything" }), "invalid_kind"],
    ["a refund before payments exists", base({ kind: "refund_customer", note: "charged twice for order 1" }), "not_available"],
    ["a free-text reason", base({ reason_code: "Because" }), "invalid_reason_code"],
    ["no evidence", base({ evidence: [] }), "invalid_evidence"],
    ["an unknown evidence kind", base({ evidence: [{ kind: "rumour", id: "x" }] }), "invalid_evidence"],
    ["a match of one record", base({ parameters: { record_ids: [A] } }), "invalid_parameters"],
    ["a match without this exception's records", base({ parameters: { record_ids: [B, C] } }), "invalid_parameters"],
    ["repeated records", base({ parameters: { record_ids: [A, A] } }), "invalid_parameters"],
    ["an unmatch of three", base({ kind: "unmatch", parameters: { record_ids: [A, B, C] } }), "invalid_parameters"],
    ["an unknown parameter", base({ parameters: { record_ids: [A, B], amount: 5 } }), "invalid_parameters"],
    ["a note with a control character", base({ kind: "accept_variance", note: "agreed by phone\u0007" }), "invalid_note"],
    ["a variance without a note", base({ kind: "accept_variance" }), "note_required"],
    ["a dismissal with a short note", base({ kind: "dismiss_false_positive", note: "no", parameters: {} }), "note_required"],
    ["a snooze in the past", base({ kind: "expected_later", parameters: { until: "2026-12-20T00:00:00Z" } }), "invalid_parameters"],
    ["a snooze past 90 days", base({ kind: "expected_later", parameters: { until: "2027-06-01T00:00:00Z" } }), "invalid_parameters"],
    ["a suppression of 0 days", base({ kind: "dismiss_false_positive", note: "test data from staging", parameters: { suppress_days: 0 } }), "invalid_parameters"],
    ["an external resolution without a reference", base({ kind: "mark_resolved_externally", parameters: {} }), "invalid_parameters"],
    ["a suggestion not from an investigation", base({ suggested_by: "human:me" }), "invalid_suggested_by"],
  ])("refuses %s", (_name, input, want) => {
    expect(code(() => validateProposal(input, subjects, NOW))).toBe(want);
  });

  it("keeps the lines of a note", () => {
    const p = validateProposal(base({ kind: "dismiss_false_positive", note: "test data\r\nfrom staging", parameters: {} }), subjects, NOW);
    expect(p.note).toBe("test data\nfrom staging");
  });

  it("defaults a false-positive suppression to 90 days", () => {
    const p = validateProposal(base({ kind: "dismiss_false_positive", note: "test data from staging", parameters: {} }), subjects, NOW);
    expect(p.parameters).toEqual({ suppress_days: 90 });
  });

  it("accepts a snooze within 90 days, stored as UTC", () => {
    const p = validateProposal(base({ kind: "expected_later", parameters: { until: "2027-01-05T10:00:00+02:00" } }), subjects, NOW);
    expect(p.parameters).toEqual({ until: "2027-01-05T08:00:00.000Z" });
  });

  it("accepts an AI suggestion reference", () => {
    const p = validateProposal(base({ suggested_by: `ai:${C}` }), subjects, NOW);
    expect(p.suggestedBy).toBe(`ai:${C}`);
  });
});

describe("needsApproval", () => {
  const policy = { reportingCurrency: "USD", approvalThresholdMinor: 50_000n };

  it("always for unmatch and refunds, never for a snooze", () => {
    expect(needsApproval("unmatch", 1n, "USD", policy, true)).toBe(true);
    expect(needsApproval("refund_customer", 1n, "USD", policy, true)).toBe(true);
    expect(needsApproval("expected_later", 10n ** 12n, "EUR", undefined, false)).toBe(false);
  });

  it("at or above the merchant's threshold, either sign", () => {
    expect(needsApproval("manual_match", 49_999n, "USD", policy, true)).toBe(false);
    expect(needsApproval("manual_match", 50_000n, "USD", policy, true)).toBe(true);
    expect(needsApproval("mark_resolved_externally", -50_000n, "USD", policy, false)).toBe(true);
  });

  it("fails safe without a comparable threshold", () => {
    expect(needsApproval("mark_resolved_externally", 1n, "EUR", policy, true)).toBe(true);
    expect(needsApproval("mark_resolved_externally", 1n, "USD", undefined, true)).toBe(true);
  });

  it("an engine effect from someone who may not record directives needs an approver", () => {
    expect(needsApproval("manual_match", 1n, "USD", policy, false)).toBe(true);
    expect(needsApproval("mark_resolved_externally", 1n, "USD", policy, false)).toBe(false);
  });
});

describe("canonicalJSON", () => {
  it("hashes the same request the same whatever its key order", async () => {
    const { canonicalJSON } = await import("../../src/workflow.js");
    expect(canonicalJSON({ b: 1, a: [{ d: 2, c: undefined, e: "x" }] })).toBe(canonicalJSON({ a: [{ e: "x", d: 2 }], b: 1 }));
    expect(canonicalJSON({ a: [1, 2] })).not.toBe(canonicalJSON({ a: [2, 1] }));
  });
});
