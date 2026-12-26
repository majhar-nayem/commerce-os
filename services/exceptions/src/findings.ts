// Recon's findings file (claim check, D6): one JSON object per line, written by the engine
// (libs/go/recon Finding) and hashed by it. This module reads it strictly, maps engine finding
// kinds to exception types (Part 05 §5.7.2) and computes severity. Nothing here touches the database.
import { exponent, MAX_INT64, MIN_INT64 } from "@commerceos/money";
import type { ExceptionType, Severity } from "./model.js";
import { UUID_RE } from "./model.js";

/** One line of the findings file. */
export interface Finding {
  fingerprint: string;
  kind: string;
  recordID: string;
  /** Null in files written before engine version 2. */
  revision: number | null;
  recordKind: string;
  accountID: string;
  externalID: string;
  /** Records the subject was compared with: evidence, and what a decision about it may name. */
  related: RelatedRecord[];
  amountMinor: bigint;
  currency: string;
  ageDays: number;
  groupID: string | null;
  reason: string | null;
}

export interface RelatedRecord {
  recordID: string;
  revision: number;
  recordKind: string;
  accountID: string;
  externalID: string;
}

/** A finding the file itself got wrong: retrying cannot fix it. */
export class FindingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FindingsError";
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const CODE = /^[a-z_]{1,64}$/;
const CANONICAL_INT = /^(0|-?[1-9][0-9]*)$/;
// Printable, no control characters; external ids are provider ids, never free text.
const EXTERNAL_ID = /^[^\u0000-\u001f\u007f]{1,256}$/u;

/** A JSON value plus, for numbers, the exact source text (JSON.parse source access, ES2025). */
type Reviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;

/**
 * Parses the findings file. Integers are read from their source text, so an amount beyond 2^53 is
 * exact; every field is validated, unknown fields are ignored (the engine may add some within v1).
 */
export function parseFindings(buf: Buffer): Finding[] {
  if (buf.length === 0) {
    return [];
  }
  const text = buf.toString("utf8");
  if (!text.endsWith("\n")) {
    throw new FindingsError("the findings file does not end with a newline: truncated?");
  }
  const lines = text.slice(0, -1).split("\n");
  return lines.map((line, i) => parseLine(line, i + 1));
}

function parseLine(line: string, n: number): Finding {
  const sources = new Map<string, string>();
  const reviver: Reviver = function (key, value, context) {
    if (typeof value === "number" && context?.source !== undefined) {
      sources.set(key, context.source);
    }
    return value;
  };
  let raw: unknown;
  try {
    raw = JSON.parse(line, reviver as Parameters<typeof JSON.parse>[1]);
  } catch (err) {
    throw new FindingsError(`line ${n}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new FindingsError(`line ${n}: not a JSON object`);
  }
  const o = raw as Record<string, unknown>;
  const text = (from: Record<string, unknown>, k: string, re: RegExp): string => {
    const v = from[k];
    if (typeof v !== "string" || !re.test(v)) {
      throw new FindingsError(`line ${n}: invalid ${k}`);
    }
    return v;
  };
  const str = (k: string, re: RegExp): string => text(o, k, re);
  const rev = (v: unknown): number => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) {
      throw new FindingsError(`line ${n}: invalid record_revision`);
    }
    return v;
  };
  const related = o.related ?? [];
  if (!Array.isArray(related) || related.length > 49) {
    throw new FindingsError(`line ${n}: invalid related`);
  }
  const amountSrc = sources.get("amount_minor");
  if (typeof o.amount_minor !== "number" || amountSrc === undefined || !CANONICAL_INT.test(amountSrc)) {
    throw new FindingsError(`line ${n}: amount_minor must be an integer`);
  }
  const amountMinor = BigInt(amountSrc);
  if (amountMinor < MIN_INT64 || amountMinor > MAX_INT64) {
    throw new FindingsError(`line ${n}: amount_minor is outside int64`);
  }
  const currency = str("currency", /^[A-Z]{3}$/);
  try {
    exponent(currency);
  } catch {
    throw new FindingsError(`line ${n}: unknown currency ${currency}`);
  }
  const age = o.age_days;
  if (typeof age !== "number" || !Number.isInteger(age) || age < 0 || age > 100_000) {
    throw new FindingsError(`line ${n}: invalid age_days`);
  }
  const group = o.group_id;
  if (group !== undefined && group !== "" && (typeof group !== "string" || !UUID_RE.test(group))) {
    throw new FindingsError(`line ${n}: invalid group_id`);
  }
  const reason = o.reason;
  if (reason !== undefined && reason !== "" && (typeof reason !== "string" || !CODE.test(reason))) {
    throw new FindingsError(`line ${n}: invalid reason`);
  }
  return {
    fingerprint: str("fingerprint", HEX64),
    kind: str("kind", CODE),
    recordID: str("record_id", UUID_RE),
    revision: o.record_revision === undefined ? null : rev(o.record_revision),
    related: related.map((x: unknown) => {
      if (typeof x !== "object" || x === null) {
        throw new FindingsError(`line ${n}: invalid related`);
      }
      const r = x as Record<string, unknown>;
      return {
        recordID: text(r, "record_id", UUID_RE),
        revision: rev(r.record_revision),
        recordKind: text(r, "record_kind", CODE),
        accountID: text(r, "account_id", UUID_RE),
        externalID: text(r, "external_id", EXTERNAL_ID),
      };
    }),
    recordKind: str("record_kind", CODE),
    accountID: str("account_id", UUID_RE),
    externalID: str("external_id", EXTERNAL_ID),
    amountMinor,
    currency,
    ageDays: age,
    groupID: typeof group === "string" && group !== "" ? group : null,
    reason: typeof reason === "string" && reason !== "" ? reason : null,
  };
}

/**
 * The exception type of an engine finding kind. Kinds the engine adds later than this service are
 * kept as data_quality with the engine's kind recorded, never dropped: a new kind of problem is still
 * a problem someone must see.
 */
export function exceptionType(kind: string): ExceptionType {
  switch (kind) {
    case "unmatched_order":
      return "unmatched_order";
    case "unmatched_provider_transaction":
      return "unmatched_capture";
    case "unmatched_payout":
    case "payout_awaiting_deposit":
      return "payout_without_deposit";
    case "payout_residual":
      return "payout_residual";
    case "unexplained_bank_line":
      return "deposit_without_payout";
    case "unsettled_refund":
      return "unsettled_refund";
    case "duplicate_record":
      return "duplicate_record";
    case "proposed_match":
      return "proposed_match";
    default:
      return "data_quality";
  }
}

const SEVERITIES: readonly Severity[] = ["low", "medium", "high", "critical"];

/** Types that explain money in or out of the bank account: never below medium. */
const MONEY_MOVEMENT: ReadonlySet<ExceptionType> = new Set([
  "payout_residual",
  "payout_without_deposit",
  "deposit_without_payout",
  "fx_unexplained",
  "unsettled_refund",
]);

/**
 * Severity = f(amount, age, type) (Part 05 §5.7.2). The amount is compared in whole units of its own
 * currency against fixed bands (≥ 100 medium, ≥ 1,000 high, ≥ 10,000 critical); 30 days of age raise
 * it one level; money-movement types are at least medium. Severity orders the work queue only: it is
 * never a money fact, so it needs no FX rate [OPEN: per-merchant bands in the reporting currency].
 */
export function severity(type: ExceptionType, amountMinor: bigint, currency: string, ageDays: number): Severity {
  const units = (amountMinor < 0n ? -amountMinor : amountMinor) / 10n ** BigInt(exponent(currency));
  let level = units >= 10_000n ? 3 : units >= 1_000n ? 2 : units >= 100n ? 1 : 0;
  if (ageDays >= 30) {
    level += 1;
  }
  if (MONEY_MOVEMENT.has(type)) {
    level = Math.max(level, 1);
  }
  return SEVERITIES[Math.min(level, 3)] as Severity;
}

/** A subject record of an exception, as stored in subject_refs and shown in the evidence panel. */
export interface SubjectRef {
  kind: string;
  id: string;
  account_id: string;
  external_id: string;
  group_id?: string;
  /** The revision the engine looked at. A decision about an order's payment holds for this one only. */
  revision?: number;
  /** Not the problem itself: a record it was compared with. */
  related?: true;
}

/** One exception candidate of a run: findings with the same fingerprint are one problem (INV-E-1). */
export interface Staged {
  fingerprint: string;
  type: ExceptionType;
  findingKind: string;
  findingReason: string | null;
  severity: Severity;
  amountMinor: bigint;
  currency: string;
  ageDays: number;
  subjects: SubjectRef[];
}

function addRelated(subjects: SubjectRef[], related: readonly RelatedRecord[]): SubjectRef[] {
  for (const r of related) {
    if (!subjects.some((s) => s.id === r.recordID)) {
      subjects.push({
        kind: r.recordKind,
        id: r.recordID,
        account_id: r.accountID,
        external_id: r.externalID,
        revision: r.revision,
        related: true,
      });
    }
  }
  return subjects;
}

/**
 * Groups findings by fingerprint. The file is sorted by (kind, record id), so the first finding of a
 * fingerprint is stable and supplies the amount; every record joins the subjects (duplicates of one
 * natural key share a fingerprint).
 */
export function stage(findings: readonly Finding[]): Staged[] {
  const byFP = new Map<string, Staged>();
  for (const f of findings) {
    const subject: SubjectRef = { kind: f.recordKind, id: f.recordID, account_id: f.accountID, external_id: f.externalID };
    if (f.groupID !== null) {
      subject.group_id = f.groupID;
    }
    if (f.revision !== null) {
      subject.revision = f.revision;
    }
    const seen = byFP.get(f.fingerprint);
    if (seen !== undefined) {
      seen.subjects = [...seen.subjects.filter((s) => s.id !== f.recordID), subject];
      addRelated(seen.subjects, f.related);
      seen.ageDays = Math.max(seen.ageDays, f.ageDays);
      continue;
    }
    const type = exceptionType(f.kind);
    byFP.set(f.fingerprint, {
      fingerprint: f.fingerprint,
      type,
      findingKind: f.kind,
      findingReason: f.reason,
      severity: "low",
      amountMinor: f.amountMinor,
      currency: f.currency,
      ageDays: f.ageDays,
      subjects: addRelated([subject], f.related),
    });
  }
  const out = [...byFP.values()];
  for (const s of out) {
    // The problem itself first: a reader that takes only some of the subjects must not miss it.
    s.subjects.sort((a, b) => Number(a.related ?? false) - Number(b.related ?? false) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    s.severity = severity(s.type, s.amountMinor, s.currency, s.ageDays);
  }
  return out;
}
