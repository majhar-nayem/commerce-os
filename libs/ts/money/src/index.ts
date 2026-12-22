// CommerceOS money rules for TypeScript (docs/spec/money-and-rounding.md).
//
// An amount is an integer number of minor units plus an ISO 4217 code (M1.1). There is no `number`
// arithmetic on money anywhere in this module (M2.1): every value is a bigint held inside the int64
// range (M1.7), so results match the Go and Python libraries bit for bit. The same golden vectors
// (contracts/money/vectors.json) run against all three (M2.5).
import table from "./iso4217.json" with { type: "json" };

export type Code = string;

/** A signed number of minor units in one currency (M1.1, M1.3). */
export interface Amount {
  readonly minor: bigint;
  readonly currency: Code;
}

/** The error codes shared by every implementation (vectors.json "errors"). */
export type ErrorCode =
  | "invalid_decimal"
  | "excess_precision"
  | "unknown_currency"
  | "overflow"
  | "currency_mismatch"
  | "zero_weights"
  | "invalid_weight"
  | "duplicate_id"
  | "invalid_rate"
  | "same_currency"
  | "exceeds_refundable"
  | "invalid_amount"
  | "invalid_amount_encoding";

export class MoneyError extends Error {
  constructor(
    readonly code: ErrorCode,
    detail = "",
  ) {
    super(detail === "" ? `money: ${code}` : `money: ${code}: ${detail}`);
    this.name = "MoneyError";
  }
}

export const MIN_INT64 = -(1n << 63n);
export const MAX_INT64 = (1n << 63n) - 1n;

const TAX_RATE_SCALE = 6; // NUMERIC(9,6), M9.1
const FX_RATE_SCALE = 18; // NUMERIC(38,18), M5.2
/** The longest decimal string parse reads; int64 minor units need at most 20 digits. */
export const MAX_DECIMAL_LEN = 64;

const currencies: ReadonlyMap<string, number> = loadTable(table);

function loadTable(t: { version: string; currencies: Record<string, number> }): ReadonlyMap<string, number> {
  const m = new Map<string, number>();
  for (const [code, exp] of Object.entries(t.currencies)) {
    if (!/^[A-Z]{3}$/.test(code) || !Number.isInteger(exp) || exp < 0 || exp > 4) {
      throw new Error(`money: embedded currency table: bad entry ${code}=${exp}`);
    }
    m.set(code, exp);
  }
  return m;
}

/** The version of the currency table in use; records store it with their amounts. */
export function tableVersion(): string {
  return table.version;
}

/** The minor-unit exponent of a currency (M1.2). Codes are case-sensitive: "usd" is not a currency. */
export function exponent(currency: Code): number {
  const exp = currencies.get(currency);
  if (exp === undefined) {
    throw new MoneyError("unknown_currency", JSON.stringify(currency));
  }
  return exp;
}

function checkInt64(v: bigint): bigint {
  if (v < MIN_INT64 || v > MAX_INT64) {
    throw new MoneyError("overflow", `${v} does not fit in int64`);
  }
  return v;
}

/** An amount after checking the currency against the table and the value against int64. */
export function amount(minor: bigint, currency: Code): Amount {
  exponent(currency);
  return { minor: checkInt64(minor), currency };
}

/** a + b. Different currencies are an error (M2.2); so is leaving int64 (M1.7). */
export function add(a: Amount, b: Amount): Amount {
  if (a.currency !== b.currency) {
    throw new MoneyError("currency_mismatch", `${a.currency} + ${b.currency}`);
  }
  const sum = a.minor + b.minor;
  if (sum < MIN_INT64 || sum > MAX_INT64) {
    throw new MoneyError("overflow", `${a.minor} + ${b.minor}`);
  }
  return { minor: sum, currency: a.currency };
}

/** -a. The negation of the smallest int64 does not fit and is an overflow. */
export function neg(a: Amount): Amount {
  if (a.minor === MIN_INT64) {
    throw new MoneyError("overflow", `-(${a.minor})`);
  }
  return { minor: -a.minor, currency: a.currency };
}

/** a - b with the same checks as add. */
export function sub(a: Amount, b: Amount): Amount {
  return add(a, neg(b));
}

/** Adds amounts of one currency. An empty list has no currency, so one is given. */
export function sum(currency: Code, ...amounts: Amount[]): Amount {
  let total: Amount = { minor: 0n, currency };
  for (const a of amounts) {
    total = add(total, a);
  }
  return total;
}

/** What to do with more decimals than the currency has (M3.2). */
export type ExcessPrecision = "reject" | "round_half_even" | "truncate";

/** Declared per CSV profile (M3.2, M3.4); the defaults are the strict ones. */
export interface ParseOptions {
  /** "." when omitted. */
  readonly decimalMark?: string;
  /** "reject" when omitted. */
  readonly excessPrecision?: ExcessPrecision;
}

/**
 * Reads a decimal string as minor units of the currency (M3.1). Accepted form: an optional "-",
 * one or more digits, then optionally the decimal mark and one or more digits. Anything else
 * (signs, exponents, spaces, group separators) is invalid_decimal: a profile normalises those first.
 */
export function parse(s: string, currency: Code, opts: ParseOptions = {}): Amount {
  if (s.length > MAX_DECIMAL_LEN) {
    throw new MoneyError("invalid_decimal", `longer than ${MAX_DECIMAL_LEN} characters`);
  }
  const exp = exponent(currency);
  const mark = opts.decimalMark ?? ".";
  if (mark.length !== 1) {
    throw new MoneyError("invalid_decimal", `decimal mark ${JSON.stringify(mark)}`);
  }
  const parts = splitDecimal(s, mark);
  if (parts === undefined) {
    throw new MoneyError("invalid_decimal", JSON.stringify(s));
  }
  let digits = BigInt(parts.intPart + parts.fracPart);
  if (parts.negative) {
    digits = -digits;
  }
  const scale = parts.fracPart.length;
  let minor: bigint;
  if (scale <= exp) {
    minor = digits * pow10(exp - scale);
  } else {
    switch (opts.excessPrecision ?? "reject") {
      case "reject":
        throw new MoneyError("excess_precision", `${JSON.stringify(s)} has ${scale} decimals, ${currency} has ${exp}`);
      case "round_half_even":
        minor = divRound(digits, pow10(scale - exp), "half_even");
        break;
      case "truncate":
        minor = divRound(digits, pow10(scale - exp), "toward_zero");
        break;
      default:
        throw new MoneyError("invalid_decimal", `unknown excess-precision mode ${JSON.stringify(opts.excessPrecision)}`);
    }
  }
  return { minor: checkInt64(minor), currency };
}

/**
 * Formats an amount as a plain decimal string ("-1250.50"). This is for files and logs; display
 * formatting belongs to the UI (M2.4).
 */
export function format(a: Amount): string {
  const exp = currencies.get(a.currency);
  if (exp === undefined) {
    return `${a.minor} ${a.currency}`;
  }
  return formatMinor(a.minor, exp);
}

function formatMinor(v: bigint, exp: number): string {
  const sign = v < 0n ? "-" : "";
  let s = (v < 0n ? -v : v).toString();
  if (exp === 0) {
    return sign + s;
  }
  if (s.length <= exp) {
    s = "0".repeat(exp - s.length + 1) + s;
  }
  return `${sign}${s.slice(0, s.length - exp)}.${s.slice(s.length - exp)}`;
}

interface DecimalParts {
  negative: boolean;
  intPart: string;
  fracPart: string;
}

function splitDecimal(s: string, mark: string): DecimalParts | undefined {
  let negative = false;
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  }
  const at = s.indexOf(mark);
  const intPart = at < 0 ? s : s.slice(0, at);
  const fracPart = at < 0 ? "" : s.slice(at + 1);
  if (!allDigits(intPart) || (at >= 0 && !allDigits(fracPart))) {
    return undefined;
  }
  return { negative, intPart, fracPart };
}

function allDigits(s: string): boolean {
  return /^[0-9]+$/.test(s);
}

/** An exact non-negative decimal: num / 10^scale. */
interface Rate {
  num: bigint;
  scale: number;
}

/** A tax or FX rate: digits with an optional "." fraction, never negative, no exponents (M9.1, M5.2). */
function parseRate(s: string, maxScale: number): Rate {
  const parts = s.length > MAX_DECIMAL_LEN ? undefined : splitDecimal(s, ".");
  if (parts === undefined || parts.negative || parts.fracPart.length > maxScale) {
    throw new MoneyError("invalid_rate", JSON.stringify(s));
  }
  return { num: BigInt(parts.intPart + parts.fracPart), scale: parts.fracPart.length };
}

type Rounding = "half_up" | "half_even" | "toward_zero";

/** num/den rounded with the mode; den must be positive. bigint division truncates toward zero. */
function divRound(num: bigint, den: bigint, mode: Rounding): bigint {
  let q = num / den;
  const r = num % den;
  if (r === 0n || mode === "toward_zero") {
    return q;
  }
  const twice = (r < 0n ? -r : r) * 2n;
  const awayFromZero = twice > den || (twice === den && (mode === "half_up" || q % 2n !== 0n));
  if (awayFromZero) {
    q += num < 0n ? -1n : 1n;
  }
  return q;
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/** Orders ids by their UTF-8 bytes, as the Go implementation does, so ties break identically. */
function compareIDs(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Splits total across members in proportion to their weights with the largest-remainder method;
 * ties go to the lowest id (M4, TV-9.1). The shares always sum to total exactly. Weights must be
 * non-negative int64 values and not all zero; ids must be distinct, because they decide ties.
 */
export function allocate(total: bigint, weights: readonly bigint[], ids: readonly string[]): bigint[] {
  checkInt64(total);
  for (const [i, w] of weights.entries()) {
    if (w > MAX_INT64) {
      throw new MoneyError("invalid_weight", `weight ${w} for ${JSON.stringify(ids[i])}`);
    }
  }
  return allocateBig(total, weights, ids);
}

function allocateBig(total: bigint, weights: readonly bigint[], ids: readonly string[]): bigint[] {
  if (weights.length !== ids.length || weights.length === 0) {
    throw new MoneyError("invalid_weight", `${weights.length} weights for ${ids.length} ids`);
  }
  const seen = new Set<string>();
  let sumW = 0n;
  for (const [i, w] of weights.entries()) {
    const id = ids[i] as string;
    if (w < 0n) {
      throw new MoneyError("invalid_weight", `weight ${w} for ${JSON.stringify(id)}`);
    }
    if (seen.has(id)) {
      throw new MoneyError("duplicate_id", JSON.stringify(id));
    }
    seen.add(id);
    sumW += w;
  }
  if (sumW === 0n) {
    throw new MoneyError("zero_weights");
  }
  // Work on the magnitude, then give the shares the total's sign: rounding is symmetric.
  const mag = total < 0n ? -total : total;
  const shares = weights.map((w) => (mag * w) / sumW);
  const rems = weights.map((w) => (mag * w) % sumW);
  let left = mag - shares.reduce((a, b) => a + b, 0n); // fewer than weights.length units remain
  const order = weights.map((_, i) => i);
  order.sort((a, b) => {
    const ra = rems[a] as bigint;
    const rb = rems[b] as bigint;
    if (ra !== rb) {
      return ra > rb ? -1 : 1;
    }
    return compareIDs(ids[a] as string, ids[b] as string);
  });
  for (const i of order) {
    if (left === 0n) {
      break;
    }
    shares[i] = (shares[i] as bigint) + 1n;
    left -= 1n;
  }
  return total < 0n ? shares.map((s) => -s) : shares;
}

/** A match tolerance (M6.1). With neither field set only exact equality is within tolerance. */
export interface Tolerance {
  readonly absoluteMinor?: bigint;
  readonly relativeBps?: bigint;
}

/**
 * Whether a is within the tolerance of b, using integer arithmetic only (M6.2):
 * |a - b| <= absolute and |a - b| * 10000 <= relative_bps * |b|. Both must hold when both are set.
 */
export function within(t: Tolerance, a: bigint, b: bigint): boolean {
  const diff = a > b ? a - b : b - a;
  if (t.absoluteMinor === undefined && t.relativeBps === undefined) {
    return diff === 0n;
  }
  if (t.absoluteMinor !== undefined && diff > t.absoluteMinor) {
    return false;
  }
  if (t.relativeBps !== undefined && diff * 10000n > t.relativeBps * (b < 0n ? -b : b)) {
    return false;
  }
  return true;
}

/**
 * How a tax region rounds (M9.6): half away from zero unless the region's rule says half-even. Every
 * tax function takes it last and defaults to half_up, the mode the shared golden vectors use.
 */
export type TaxRounding = "half_up" | "half_even";

function taxMode(mode: TaxRounding): Rounding {
  if (mode !== "half_up" && mode !== "half_even") {
    throw new MoneyError("invalid_rate", `rounding mode ${JSON.stringify(mode)}`);
  }
  return mode;
}

/** The tax on a net amount: round(net * rate) (M9.6, M9.7). */
export function taxExclusive(net: bigint, taxRate: string, mode: TaxRounding = "half_up"): bigint {
  const r = parseRate(taxRate, TAX_RATE_SCALE);
  return checkInt64(divRound(checkInt64(net) * r.num, pow10(r.scale), taxMode(mode)));
}

/**
 * Splits a tax-inclusive gross amount: net = round(gross / (1 + rate)) as an exact rational,
 * tax = gross - net, so net + tax = gross exactly (M9.7, TV-9.2).
 */
export function taxInclusive(gross: bigint, taxRate: string, mode: TaxRounding = "half_up"): { net: bigint; tax: bigint } {
  const r = parseRate(taxRate, TAX_RATE_SCALE);
  const net = checkInt64(divRound(checkInt64(gross) * pow10(r.scale), pow10(r.scale) + r.num, taxMode(mode)));
  return { net, tax: gross - net }; // |net| <= |gross|, so the difference cannot overflow
}

export interface TaxLine {
  readonly id: string;
  readonly net: bigint;
  readonly rate: string;
}

/**
 * Rounds tax once per order: the exact line taxes are summed, rounded half away from zero, and the
 * total is allocated to the lines by largest remainder in proportion to their exact tax (M9.6,
 * TV-9.4). Lines must not mix positive and negative amounts.
 */
export function taxOrder(lines: readonly TaxLine[], mode: TaxRounding = "half_up"): { total: bigint; perLine: bigint[] } {
  const weights: bigint[] = [];
  let exact = 0n; // sum of line taxes, scaled by 10^TAX_RATE_SCALE
  let pos = false;
  let negative = false;
  for (const l of lines) {
    const r = parseRate(l.rate, TAX_RATE_SCALE);
    const w = checkInt64(l.net) * r.num * pow10(TAX_RATE_SCALE - r.scale);
    exact += w;
    pos ||= w > 0n;
    negative ||= w < 0n;
    weights.push(w < 0n ? -w : w);
  }
  if (pos && negative) {
    throw new MoneyError("invalid_weight", "order-level tax over lines of both signs");
  }
  const rounded = checkInt64(divRound(exact, pow10(TAX_RATE_SCALE), taxMode(mode)));
  if (!pos && !negative) {
    return { total: 0n, perLine: lines.map(() => 0n) };
  }
  return { total: rounded, perLine: allocateBig(rounded, weights, lines.map((l) => l.id)) };
}

export interface GrossLine {
  readonly id: string;
  readonly gross: bigint;
  readonly rate: string;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a;
}

/**
 * Order-level rounding for tax-inclusive prices (M9.6 with M9.7): each line's exact tax is
 * gross * rate / (1 + rate), a rational; the exact taxes are summed over a common denominator,
 * rounded once and allocated to the lines by largest remainder in proportion to their exact tax.
 * Each line's net is its gross less its allocated tax, so net + tax = gross line by line.
 * Lines must not mix positive and negative amounts.
 */
export function taxOrderInclusive(lines: readonly GrossLine[], mode: TaxRounding = "half_up"): { total: bigint; perLine: bigint[] } {
  const scale = pow10(TAX_RATE_SCALE);
  const parts = lines.map((l) => {
    const r = parseRate(l.rate, TAX_RATE_SCALE);
    const n = r.num * pow10(TAX_RATE_SCALE - r.scale); // the rate scaled to 10^6
    return { num: checkInt64(l.gross) * n, den: scale + n };
  });
  let common = 1n;
  for (const p of parts) {
    common = (common / gcd(common, p.den)) * p.den;
  }
  let exact = 0n;
  let pos = false;
  let negative = false;
  const weights = parts.map((p) => {
    const w = p.num * (common / p.den);
    exact += w;
    pos ||= w > 0n;
    negative ||= w < 0n;
    return w < 0n ? -w : w;
  });
  if (pos && negative) {
    throw new MoneyError("invalid_weight", "order-level tax over lines of both signs");
  }
  if (!pos && !negative) {
    return { total: 0n, perLine: lines.map(() => 0n) };
  }
  const rounded = checkInt64(divRound(exact, common, taxMode(mode)));
  return { total: rounded, perLine: allocateBig(rounded, weights, lines.map((l) => l.id)) };
}

/**
 * Prices an amount in another currency at an exact rate (units of `to` per unit of the amount's
 * currency), rounding half-even to the target exponent (M9.10). Converting into the same currency
 * is refused, and the rate must be positive.
 */
export function convert(a: Amount, fxRate: string, to: Code): Amount {
  if (a.currency === to) {
    throw new MoneyError("same_currency", to);
  }
  const fromExp = exponent(a.currency);
  const toExp = exponent(to);
  const r = parseRate(fxRate, FX_RATE_SCALE);
  if (r.num === 0n) {
    throw new MoneyError("invalid_rate", `rate ${JSON.stringify(fxRate)} is zero`);
  }
  const num = checkInt64(a.minor) * r.num * pow10(toExp);
  const den = pow10(r.scale) * pow10(fromExp);
  return { minor: checkInt64(divRound(num, den, "half_even")), currency: to };
}

/** One way an order was paid, in capture order, with what it has captured and refunded. */
export interface Tender {
  readonly id: string;
  readonly captured: bigint;
  readonly refunded: bigint;
}

/** Part of a refund taken from one tender; the amount is negative (money leaves the merchant). */
export interface Share {
  readonly id: string;
  readonly amount: bigint;
}

/**
 * Takes a refund from tenders in reverse capture order, the last tender paid first (M9.9, TV-9.6),
 * never refunding more than a tender captured (INV-O-3).
 */
export function allocateRefund(tenders: readonly Tender[], refund: bigint): Share[] {
  checkInt64(refund);
  if (refund < 0n) {
    throw new MoneyError("invalid_amount", `refund ${refund}`);
  }
  let left = refund;
  const out: Share[] = [];
  for (let i = tenders.length - 1; i >= 0 && left > 0n; i--) {
    const t = tenders[i] as Tender;
    if (t.refunded < 0n || t.refunded > t.captured) {
      throw new MoneyError("invalid_amount", `tender ${JSON.stringify(t.id)} refunded ${t.refunded} of ${t.captured}`);
    }
    const open = t.captured - t.refunded;
    const take = open < left ? open : left;
    if (take > 0n) {
      out.push({ id: t.id, amount: -take });
      left -= take;
    }
  }
  if (left > 0n) {
    throw new MoneyError("exceeds_refundable", `${left} more than the tenders can return`);
  }
  return out;
}

/** The only accepted form of amount_minor in JSON: no sign but "-", no leading zeros, no "-0" (M2.3). */
const CANONICAL_INT = /^(0|-?[1-9][0-9]*)$/;

/** The wire form of an amount (M2.3): the integer is a string, so JavaScript never loses precision. */
export interface AmountJSON {
  amount_minor: string;
  currency: string;
}

export function toJSON(a: Amount): AmountJSON {
  return { amount_minor: a.minor.toString(), currency: a.currency };
}

/** Encodes {"amount_minor":"-125050","currency":"BDT"}. */
export function stringify(a: Amount): string {
  return JSON.stringify(toJSON(a));
}

/**
 * Accepts only the canonical encoding: a numeric amount_minor is invalid_amount_encoding (M2.3), an
 * unknown currency unknown_currency (M3.6), a value beyond int64 overflow (M1.7).
 */
export function fromJSON(value: unknown): Amount {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MoneyError("invalid_amount_encoding", "an amount is a JSON object");
  }
  const { amount_minor: minor, currency } = value as Record<string, unknown>;
  if (typeof minor !== "string" || typeof currency !== "string") {
    throw new MoneyError("invalid_amount_encoding", "amount_minor must be a string and currency is required");
  }
  if (!CANONICAL_INT.test(minor)) {
    throw new MoneyError("invalid_amount_encoding", `amount_minor ${JSON.stringify(minor)}`);
  }
  const v = BigInt(minor);
  if (v < MIN_INT64 || v > MAX_INT64) {
    throw new MoneyError("overflow", `amount_minor ${JSON.stringify(minor)}`);
  }
  return amount(v, currency);
}

/** Parses JSON text with fromJSON; malformed JSON is invalid_amount_encoding. */
export function parseJSON(text: string): Amount {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new MoneyError("invalid_amount_encoding", err instanceof Error ? err.message : String(err));
  }
  return fromJSON(value);
}
