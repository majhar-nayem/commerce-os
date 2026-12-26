import { describe, expect, it } from "vitest";
import { exceptionType, FindingsError, parseFindings, severity, stage } from "../../src/findings.js";

const FP = "a".repeat(64);
const line = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    fingerprint: FP,
    kind: "unmatched_order",
    record_id: "0190f3a2-0000-7000-8000-000000000001",
    record_kind: "order",
    account_id: "0190f3a2-0000-7000-8000-0000000000aa",
    external_id: "ord-1",
    amount_minor: 12345,
    currency: "USD",
    age_days: 3,
    reason: "no_counterpart",
    ...over,
  });
const file = (...lines: string[]) => Buffer.from(lines.map((l) => `${l}\n`).join(""));
const big = (n: string) => line({ amount_minor: "__BIG__" }).replace('"__BIG__"', n);

const RELATED = {
  record_id: "0190f3a2-0000-7000-8000-0000000000c1",
  record_revision: 1,
  record_kind: "provider_transaction",
  account_id: "0190f3a2-0000-7000-8000-0000000000aa",
  external_id: "ch_1",
};

describe("parseFindings", () => {
  it("reads recon's NDJSON and ignores fields it does not know", () => {
    const [f] = parseFindings(file(line({ extra: true })));
    expect(f).toMatchObject({ fingerprint: FP, kind: "unmatched_order", amountMinor: 12345n, currency: "USD", ageDays: 3, reason: "no_counterpart" });
  });

  it("an empty file is a run with no findings", () => {
    expect(parseFindings(Buffer.alloc(0))).toEqual([]);
  });

  it("reads amounts beyond 2^53 exactly from their source text", () => {
    expect(parseFindings(file(big("9223372036854775807")))[0]?.amountMinor).toBe(9223372036854775807n);
    expect(parseFindings(file(big("-9223372036854775808")))[0]?.amountMinor).toBe(-9223372036854775808n);
  });

  it.each([
    ["a truncated file", Buffer.from(line())],
    ["a non-object line", file("[1]")],
    ["invalid JSON", file("{")],
    ["an amount outside int64", file(big("9223372036854775808"))],
    ["a fractional amount", file(line({ amount_minor: 1.5 }))],
    ["an amount as a string", file(line({ amount_minor: "12" }))],
    ["an unknown currency", file(line({ currency: "XXZ" }))],
    ["a bad fingerprint", file(line({ fingerprint: "zz" }))],
    ["an upper-case record id", file(line({ record_id: "0190F3A2-0000-7000-8000-000000000001" }))],
    ["a free-text kind", file(line({ kind: "Unmatched Order" }))],
    ["a control character in an external id", file(line({ external_id: "a\u0007b" }))],
    ["a revision of zero", file(line({ record_revision: 0 }))],
    ["a related record without a revision", file(line({ related: [{ ...RELATED, record_revision: undefined }] }))],
    ["related records that are not a list", file(line({ related: RELATED }))],
    ["a negative age", file(line({ age_days: -1 }))],
  ])("refuses %s as poison", (_name, buf) => {
    expect(() => parseFindings(buf)).toThrow(FindingsError);
  });
});

describe("exceptionType", () => {
  it.each([
    ["unmatched_order", "unmatched_order"],
    ["unsettled_refund", "unsettled_refund"],
    ["unmatched_provider_transaction", "unmatched_capture"],
    ["unmatched_payout", "payout_without_deposit"],
    ["payout_awaiting_deposit", "payout_without_deposit"],
    ["payout_residual", "payout_residual"],
    ["unexplained_bank_line", "deposit_without_payout"],
    ["duplicate_record", "duplicate_record"],
    ["proposed_match", "proposed_match"],
    ["a_kind_from_a_newer_engine", "data_quality"],
  ])("%s → %s", (kind, type) => {
    expect(exceptionType(kind)).toBe(type);
  });
});

describe("severity", () => {
  it("bands the amount in whole units of its own currency", () => {
    expect(severity("unmatched_order", 9_999n, "USD", 0)).toBe("low");
    expect(severity("unmatched_order", 10_000n, "USD", 0)).toBe("medium");
    expect(severity("unmatched_order", -100_000n, "USD", 0)).toBe("high");
    expect(severity("unmatched_order", 1_000_000n, "USD", 0)).toBe("critical");
    expect(severity("unmatched_order", 100n, "JPY", 0)).toBe("medium"); // exponent 0
    expect(severity("unmatched_order", 99_999n, "KWD", 0)).toBe("low"); // exponent 3
  });

  it("age raises one level, capped at critical", () => {
    expect(severity("unmatched_order", 1n, "USD", 30)).toBe("medium");
    expect(severity("unmatched_order", 1_000_000n, "USD", 90)).toBe("critical");
  });

  it("money movement is at least medium", () => {
    expect(severity("payout_without_deposit", 1n, "USD", 0)).toBe("medium");
    expect(severity("duplicate_record", 1n, "USD", 0)).toBe("low");
  });
});

describe("stage", () => {
  it("one exception per fingerprint, with every record as a subject and the oldest age", () => {
    const staged = stage(
      parseFindings(
        file(
          line({ kind: "duplicate_record", record_id: "0190f3a2-0000-7000-8000-000000000001", age_days: 2 }),
          line({ kind: "duplicate_record", record_id: "0190f3a2-0000-7000-8000-000000000002", age_days: 40, amount_minor: 99 }),
          line({ kind: "duplicate_record", record_id: "0190f3a2-0000-7000-8000-000000000002", age_days: 1 }),
          line({ fingerprint: "b".repeat(64), group_id: "0190f3a2-0000-7000-8000-0000000000f0" }),
        ),
      ),
    );
    expect(staged).toHaveLength(2);
    const dup = staged.find((s) => s.fingerprint === FP);
    expect(dup?.subjects.map((s) => s.id)).toEqual(["0190f3a2-0000-7000-8000-000000000001", "0190f3a2-0000-7000-8000-000000000002"]);
    expect(dup?.amountMinor).toBe(12345n); // the first finding's amount
    expect(dup?.ageDays).toBe(40);
    expect(dup?.severity).toBe("high"); // 123.45 USD is medium, 40 days old raises it
    expect(dup?.subjects[0]).not.toHaveProperty("revision"); // an engine 1 file
    const other = staged.find((s) => s.fingerprint !== FP);
    expect(other?.subjects[0]?.group_id).toBe("0190f3a2-0000-7000-8000-0000000000f0");
  });

  it("carries the revision, and the records it was compared with as related subjects", () => {
    const own = "0190f3a2-0000-7000-8000-0000000000ff"; // sorts after the related one
    const [s] = stage(parseFindings(file(line({ record_id: own, record_kind: "order_tender", record_revision: 3, related: [RELATED] }))));
    expect(s?.subjects).toEqual([
      expect.objectContaining({ id: own, kind: "order_tender", revision: 3 }),
      { id: RELATED.record_id, kind: "provider_transaction", account_id: RELATED.account_id, external_id: "ch_1", revision: 1, related: true },
    ]);
    expect(s?.subjects[0]).not.toHaveProperty("related");
  });

  it("a record that has a finding of its own is a subject, not a related record", () => {
    const [s] = stage(parseFindings(file(line({ related: [{ ...RELATED }] }), line({ record_id: RELATED.record_id }))));
    expect(s?.subjects.find((x) => x.id === RELATED.record_id)).not.toHaveProperty("related");
  });
});
