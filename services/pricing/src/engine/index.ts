// The pricing engine (Part 05 §5.14.3, P-1): a pure, deterministic function from quote inputs to a
// quote. It does no I/O and reads no clock: the service resolves every version in force, the
// catalog facts and the code checks into the inputs (M9.2), and the engine follows M9.4 step by
// step, recording each in the explanation. Equal inputs give equal totals and an equal hash
// (INV-P-2), which is how a stored quote is re-priced later to prove it (claim D7).
//
// Stacking (M9.5) in one total order: priority descending, then promotion id. Walking that order,
//   exclusive  applies alone: only when nothing else was chosen before it, and then nothing after it;
//   stackable  is chosen;
//   best_of    joins a pool, and the pool member that leaves the shopper the lowest total applies.
// Chosen promotions are then applied in M9.4 order: line scope, order scope, shipping scope. A
// promotion that ends up taking nothing is reported as not applied, so it reserves no usage.
import { allocate, MAX_INT64, taxExclusive, taxInclusive, taxOrder, taxOrderInclusive, type TaxRounding } from "@commerceos/money";
import { digest, type Json } from "./canonical.js";
import { ConditionsSchema, eligible, type Cart, type Conditions } from "./conditions.js";

export const ENGINE_VERSION = "pricing-engine/1";

export type StackingClass = "exclusive" | "stackable" | "best_of";
export type Kind = "percent_off" | "amount_off" | "free_shipping" | "buy_x_get_y";
export type Scope = "line" | "order" | "shipping";
export type CodeStatus = "accepted" | "unknown" | "disabled" | "not_in_force" | "used_up" | "duplicate";

export interface LineInput {
  line_id: string;
  variant_id: string;
  quantity: number;
  tax_class: string;
  weight_grams: number | null;
  unit_price_minor: string;
}

export interface PromotionInput {
  promotion_id: string;
  version_id: string;
  name: string;
  stacking_class: StackingClass;
  priority: number;
  kind: Kind;
  scope: Scope;
  percent: string | null;
  amount_minor: string | null;
  currency: string | null;
  conditions: Json;
  /** The code that unlocked it; null for an automatic promotion. */
  code_id: string | null;
  code: string | null;
}

export interface CodeInput {
  code: string;
  status: CodeStatus;
  promotion_id: string | null;
}

export interface ShippingInput {
  rate_id: string;
  zone_id: string;
  name: string;
  amount_minor: string;
  free_over_minor: string | null;
}

export interface TaxInput {
  region_id: string;
  version_id: string;
  country: string;
  subdivision: string;
  rounding_level: "line" | "order";
  rounding_mode: TaxRounding;
  rates: { tax_class: string; rate: string; applies_to_shipping: boolean }[];
}

export interface QuoteInputs {
  engine_version: string;
  /** RFC 3339 UTC: the instant the versions were resolved at. */
  as_of: string;
  merchant_id: string;
  currency: string;
  customer_id: string | null;
  price_list: { price_list_id: string; version_id: string; prices_include_tax: boolean };
  lines: LineInput[];
  promotions: PromotionInput[];
  codes: CodeInput[];
  shipping: ShippingInput | null;
  /** Null when the merchant has no tax region for the destination: nothing is taxed, and the explanation says so. */
  tax: TaxInput | null;
}

export interface QuoteLine {
  line_no: number;
  line_id: string;
  variant_id: string;
  quantity: number;
  tax_class: string;
  unit_price_minor: bigint;
  subtotal_minor: bigint;
  line_discount_minor: bigint;
  allocated_discount_minor: bigint;
  tax_minor: bigint;
  total_minor: bigint;
}

export interface Applied {
  promotion_id: string;
  version_id: string;
  code_id: string | null;
  scope: Scope;
  /** What it took off, as a negative amount. */
  discount_minor: bigint;
}

export interface NotApplied {
  promotion_id: string | null;
  code: string | null;
  reason: string;
}

export interface Quote {
  tax_inclusive: boolean;
  lines: QuoteLine[];
  subtotal_minor: bigint;
  /** Line and order discounts (≤ 0); a shipping discount lowers shipping_minor instead. */
  discount_minor: bigint;
  shipping_minor: bigint;
  shipping_discount_minor: bigint;
  shipping_tax_minor: bigint;
  /** Line tax plus shipping tax; inside the prices when tax_inclusive. */
  tax_minor: bigint;
  total_minor: bigint;
  applied: Applied[];
  not_applied: NotApplied[];
  explanation: Json[];
  quote_hash: Buffer;
}

export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "EngineError";
  }
}

const MINOR_RE = /^(0|[1-9][0-9]{0,18})$/;
const DECIMAL_RE = /^(0|[1-9][0-9]{0,2})(\.[0-9]{1,6})?$/;
const LINE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHIPPING_ID = "~shipping"; // sorts after every line id, so shipping loses allocation ties
export const MAX_LINES = 250;
export const MAX_QUANTITY = 10_000;

function minor(field: string, s: string): bigint {
  if (!MINOR_RE.test(s)) {
    throw new EngineError("invalid_input", `${field} must be a non-negative integer of minor units`);
  }
  return checked(field, BigInt(s));
}

function checked(field: string, v: bigint): bigint {
  if (v > MAX_INT64 || v < -MAX_INT64) {
    throw new EngineError("overflow", `${field} is outside the int64 range (M1.7)`);
  }
  return v;
}

/** round(amount * d) half away from zero, for a non-negative amount and an exact decimal d (M9.1). */
function mulDecimal(amount: bigint, d: string): bigint {
  const m = DECIMAL_RE.exec(d);
  if (m === null) {
    throw new EngineError("invalid_input", `not an exact decimal: ${JSON.stringify(d)}`);
  }
  const frac = (m[2] ?? "").slice(1);
  const num = BigInt((m[1] as string) + frac);
  const den = 10n ** BigInt(frac.length);
  return (amount * num * 2n + den) / (2n * den);
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

interface Parsed {
  input: PromotionInput;
  conditions: Conditions;
  order: number; // position in the total order
}

interface LineState {
  input: LineInput;
  unit: bigint;
  subtotal: bigint;
  lineDisc: bigint;
  alloc: bigint;
}

const rem = (l: LineState): bigint => l.subtotal + l.lineDisc + l.alloc;

interface Run {
  lines: LineState[];
  amounts: Map<string, bigint>; // promotion id -> discount taken (positive)
  steps: Json[];
  shipping: bigint;
  shippingDisc: bigint;
  lineTax: bigint[];
  shippingTax: bigint;
  total: bigint;
}

const SCOPE_RANK: Record<Scope, number> = { line: 0, order: 1, shipping: 2 };

function targets(lines: LineState[], c: Conditions): LineState[] {
  const ids = c.applies_to?.variant_ids;
  if (ids === undefined) {
    return lines;
  }
  const set = new Set(ids);
  return lines.filter((l) => set.has(l.input.variant_id));
}

function applyLine(p: Parsed, lines: LineState[], steps: Json[]): bigint {
  const { input, conditions } = p;
  const per: Json[] = [];
  let taken = 0n;
  let unused = 0n;
  const take = (l: LineState, want: bigint) => {
    const d = min(want, rem(l));
    l.lineDisc -= d;
    taken += d;
    unused += want - d;
    if (want > 0n) {
      per.push({ line_id: l.input.line_id, discount_minor: -d });
    }
  };
  const ts = targets(lines, conditions);
  if (input.kind === "percent_off") {
    for (const l of ts) {
      take(l, mulDecimal(rem(l), input.percent as string));
    }
  } else if (input.kind === "amount_off") {
    const amount = minor("amount_minor", input.amount_minor as string);
    for (const l of ts) {
      take(l, amount * BigInt(l.input.quantity));
    }
  } else {
    // buy_x_get_y: for every buy+get units across the target lines, the cheapest get units are free.
    const x = BigInt(conditions.buy_quantity as number);
    const y = BigInt(conditions.get_quantity as number);
    const units = ts.reduce((a, l) => a + BigInt(l.input.quantity), 0n);
    let free = (units / (x + y)) * y;
    const cheapest = [...ts].sort((a, b) => (a.unit !== b.unit ? (a.unit < b.unit ? -1 : 1) : a.input.line_id < b.input.line_id ? -1 : 1));
    for (const l of cheapest) {
      if (free === 0n) {
        break;
      }
      const n = min(free, BigInt(l.input.quantity));
      free -= n;
      take(l, n * l.unit);
    }
  }
  steps.push({ step: "line_promotion", promotion_id: input.promotion_id, version_id: input.version_id, kind: input.kind, lines: per, discount_minor: -taken, not_applied_minor: unused });
  return taken;
}

function applyOrder(p: Parsed, lines: LineState[], steps: Json[]): bigint {
  const { input, conditions } = p;
  const ts = targets(lines, conditions);
  const base = ts.reduce((a, l) => a + rem(l), 0n);
  const want = input.kind === "percent_off" ? mulDecimal(base, input.percent as string) : minor("amount_minor", input.amount_minor as string);
  const d = min(want, base);
  const per: Json[] = [];
  if (d > 0n) {
    // M9.4 step 3: allocated by largest remainder, weighted by what each line still costs, ties by line id.
    const shares = allocate(-d, ts.map(rem), ts.map((l) => l.input.line_id));
    ts.forEach((l, i) => {
      l.alloc += shares[i] as bigint;
      per.push({ line_id: l.input.line_id, allocated_minor: shares[i] as bigint });
    });
  }
  steps.push({ step: "order_promotion", promotion_id: input.promotion_id, version_id: input.version_id, kind: input.kind, base_minor: base, discount_minor: -d, allocation: per, not_applied_minor: want - d });
  return d;
}

function run(inp: QuoteInputs, base: readonly LineState[], chosen: readonly Parsed[]): Run {
  const lines = base.map((l) => ({ ...l, lineDisc: 0n, alloc: 0n }));
  const steps: Json[] = [];
  const amounts = new Map<string, bigint>();
  steps.push({
    step: "lines",
    price_list_version_id: inp.price_list.version_id,
    prices_include_tax: inp.price_list.prices_include_tax,
    lines: lines.map((l) => ({ line_id: l.input.line_id, unit_price_minor: l.unit, quantity: l.input.quantity, subtotal_minor: l.subtotal })),
  });
  const ordered = [...chosen].sort((a, b) => SCOPE_RANK[a.input.scope] - SCOPE_RANK[b.input.scope] || a.order - b.order);
  for (const p of ordered) {
    if (p.input.scope === "line") {
      amounts.set(p.input.promotion_id, applyLine(p, lines, steps));
    } else if (p.input.scope === "order") {
      amounts.set(p.input.promotion_id, applyOrder(p, lines, steps));
    }
  }

  // M9.4 step 4: shipping, then any shipping-scope promotion.
  let shipping = 0n;
  let shippingDisc = 0n;
  if (inp.shipping === null) {
    steps.push({ step: "shipping", rate_id: null, shipping_minor: 0n });
  } else {
    const s = inp.shipping;
    shipping = minor("shipping.amount_minor", s.amount_minor);
    const merchandise = lines.reduce((a, l) => a + rem(l), 0n);
    const freeOver = s.free_over_minor === null ? null : minor("shipping.free_over_minor", s.free_over_minor);
    const freeByThreshold = freeOver !== null && merchandise >= freeOver;
    if (freeByThreshold) {
      shipping = 0n;
    }
    steps.push({ step: "shipping", rate_id: s.rate_id, rate_minor: minor("shipping.amount_minor", s.amount_minor), free_over_minor: freeOver, merchandise_minor: merchandise, free_by_threshold: freeByThreshold, shipping_minor: shipping });
    for (const p of ordered.filter((x) => x.input.scope === "shipping")) {
      const left = shipping - shippingDisc;
      const want =
        p.input.kind === "free_shipping" ? left : p.input.kind === "percent_off" ? mulDecimal(left, p.input.percent as string) : minor("amount_minor", p.input.amount_minor as string);
      const d = min(want, left);
      shippingDisc += d;
      amounts.set(p.input.promotion_id, d);
      steps.push({ step: "shipping_promotion", promotion_id: p.input.promotion_id, version_id: p.input.version_id, kind: p.input.kind, discount_minor: -d, not_applied_minor: want - d });
    }
  }
  const shippingFinal = shipping - shippingDisc;

  // M9.4 step 5: tax on each line's post-discount amount, and on shipping where the rule says so.
  const inclusive = inp.price_list.prices_include_tax;
  let lineTax = lines.map(() => 0n);
  let shippingTax = 0n;
  if (inp.tax === null) {
    steps.push({ step: "tax", region_id: null, note: "the merchant has no tax region for this destination: nothing is taxed" });
  } else {
    const t = inp.tax;
    const rateOf = (cls: string): string => {
      const r = t.rates.find((x) => x.tax_class === cls);
      if (r === undefined) {
        throw new EngineError("tax_rate_missing", `tax rule version ${t.version_id} has no rate for tax class ${JSON.stringify(cls)}`);
      }
      return r.rate;
    };
    const shipRate = t.rates.find((r) => r.applies_to_shipping)?.rate;
    const items = lines.map((l) => ({ id: l.input.line_id, amount: rem(l), rate: rateOf(l.input.tax_class) }));
    if (shipRate !== undefined && shippingFinal > 0n) {
      items.push({ id: SHIPPING_ID, amount: shippingFinal, rate: shipRate });
    }
    let taxes: bigint[];
    if (t.rounding_level === "line") {
      taxes = items.map((i) => (inclusive ? taxInclusive(i.amount, i.rate, t.rounding_mode).tax : taxExclusive(i.amount, i.rate, t.rounding_mode)));
    } else {
      taxes = inclusive
        ? taxOrderInclusive(items.map((i) => ({ id: i.id, gross: i.amount, rate: i.rate })), t.rounding_mode).perLine
        : taxOrder(items.map((i) => ({ id: i.id, net: i.amount, rate: i.rate })), t.rounding_mode).perLine;
    }
    lineTax = lines.map((_, i) => taxes[i] as bigint);
    shippingTax = items.length > lines.length ? (taxes[lines.length] as bigint) : 0n;
    steps.push({
      step: "tax",
      region_id: t.region_id,
      version_id: t.version_id,
      rounding_level: t.rounding_level,
      rounding_mode: t.rounding_mode,
      prices_include_tax: inclusive,
      lines: items.map((i, n) => ({ id: i.id, base_minor: i.amount, rate: i.rate, tax_minor: taxes[n] as bigint })),
    });
  }
  const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
  const merchandise = sum(lines.map(rem));
  const tax = sum(lineTax) + shippingTax;
  const total = merchandise + shippingFinal + (inclusive ? 0n : tax);
  return { lines, amounts, steps, shipping: shippingFinal, shippingDisc, lineTax, shippingTax, total };
}

function validate(inp: QuoteInputs): void {
  if (inp.engine_version !== ENGINE_VERSION) {
    throw new EngineError("engine_version", `inputs were made for ${JSON.stringify(inp.engine_version)}, this is ${ENGINE_VERSION}`);
  }
  if (!/^[A-Z]{3}$/.test(inp.currency)) {
    throw new EngineError("invalid_input", "currency must be an ISO 4217 code");
  }
  if (inp.lines.length < 1 || inp.lines.length > MAX_LINES) {
    throw new EngineError("invalid_input", `a quote has 1 to ${MAX_LINES} lines`);
  }
  const ids = new Set<string>();
  for (const l of inp.lines) {
    if (!LINE_ID_RE.test(l.line_id) || ids.has(l.line_id)) {
      throw new EngineError("invalid_input", `line ids must be distinct and match ${LINE_ID_RE.source}`);
    }
    ids.add(l.line_id);
    if (!Number.isSafeInteger(l.quantity) || l.quantity < 1 || l.quantity > MAX_QUANTITY) {
      throw new EngineError("invalid_input", `a line's quantity is 1 to ${MAX_QUANTITY}`);
    }
  }
}

function parsePromotion(p: PromotionInput, order: number): Parsed {
  const r = ConditionsSchema.safeParse(p.conditions);
  if (!r.success) {
    throw new EngineError("invalid_input", `promotion ${p.promotion_id} has malformed conditions`);
  }
  const ok =
    (p.kind === "percent_off" && p.percent !== null && p.amount_minor === null && p.scope !== undefined) ||
    (p.kind === "amount_off" && p.amount_minor !== null && p.percent === null) ||
    (p.kind === "free_shipping" && p.scope === "shipping") ||
    (p.kind === "buy_x_get_y" && p.scope === "line" && r.data.buy_quantity !== undefined);
  if (!ok) {
    throw new EngineError("invalid_input", `promotion ${p.promotion_id}: ${p.kind} with scope ${p.scope} is not a valid benefit`);
  }
  return { input: p, conditions: r.data, order };
}

/** Prices the inputs. Throws EngineError for inputs the engine cannot price. */
export function price(inp: QuoteInputs): Quote {
  validate(inp);
  const base: LineState[] = inp.lines.map((l) => {
    const unit = minor(`line ${l.line_id} unit price`, l.unit_price_minor);
    return { input: l, unit, subtotal: checked(`line ${l.line_id} subtotal`, unit * BigInt(l.quantity)), lineDisc: 0n, alloc: 0n };
  });
  const cart: Cart = {
    lines: base.map((l) => ({ variantID: l.input.variant_id, quantity: l.input.quantity, subtotal: l.subtotal })),
    signedIn: inp.customer_id !== null,
  };
  const notApplied: NotApplied[] = inp.codes
    .filter((c) => c.status !== "accepted")
    .map((c) => ({ promotion_id: c.promotion_id, code: c.code, reason: `code_${c.status}` }));

  const sorted = [...inp.promotions].sort((a, b) => b.priority - a.priority || (a.promotion_id < b.promotion_id ? -1 : a.promotion_id > b.promotion_id ? 1 : 0));
  const candidates: Parsed[] = [];
  const seen = new Set<string>();
  sorted.forEach((p, i) => {
    if (seen.has(p.promotion_id)) {
      throw new EngineError("invalid_input", `promotion ${p.promotion_id} appears twice`);
    }
    seen.add(p.promotion_id);
    const parsed = parsePromotion(p, i);
    if (p.kind === "amount_off" && p.currency !== inp.currency) {
      notApplied.push({ promotion_id: p.promotion_id, code: p.code, reason: "other_currency" });
    } else if (!eligible(parsed.conditions.eligibility, cart)) {
      notApplied.push({ promotion_id: p.promotion_id, code: p.code, reason: "conditions_not_met" });
    } else {
      candidates.push(parsed);
    }
  });

  // Selection (M9.5). Only a promotion that discounts something on its own joins: conditions are
  // judged before any discount, so combining can only lower a take, never raise it from zero. One
  // that takes nothing must not block a lower-priority exclusive by being "chosen".
  let chosen: Parsed[] = [];
  const pool: Parsed[] = [];
  let exclusive: Parsed | undefined;
  const takes = (c: Parsed) => (run(inp, base, [c]).amounts.get(c.input.promotion_id) ?? 0n) > 0n;
  for (const c of candidates) {
    if (exclusive !== undefined) {
      notApplied.push({ promotion_id: c.input.promotion_id, code: c.input.code, reason: "exclusive_promotion_applied" });
    } else if (c.input.stacking_class === "exclusive") {
      if (chosen.length > 0 || pool.length > 0) {
        notApplied.push({ promotion_id: c.input.promotion_id, code: c.input.code, reason: "cannot_combine" });
      } else if (takes(c)) {
        exclusive = c;
        chosen = [c];
      } else {
        notApplied.push({ promotion_id: c.input.promotion_id, code: c.input.code, reason: "no_discount" });
      }
    } else if (!takes(c)) {
      notApplied.push({ promotion_id: c.input.promotion_id, code: c.input.code, reason: "no_discount" });
    } else if (c.input.stacking_class === "stackable") {
      chosen.push(c);
    } else {
      pool.push(c);
    }
  }
  if (exclusive === undefined && pool.length > 0) {
    let best: Parsed | undefined;
    let bestTotal = 0n;
    for (const b of pool) {
      const t = run(inp, base, [...chosen, b]).total;
      if (best === undefined || t < bestTotal) {
        best = b;
        bestTotal = t;
      }
    }
    for (const b of pool) {
      if (b !== best) {
        notApplied.push({ promotion_id: b.input.promotion_id, code: b.input.code, reason: "better_offer_applied" });
      }
    }
    chosen.push(best as Parsed);
  }

  const r = run(inp, base, chosen);
  const applied: Applied[] = [];
  for (const c of [...chosen].sort((a, b) => a.order - b.order)) {
    const d = r.amounts.get(c.input.promotion_id) ?? 0n;
    if (d > 0n) {
      applied.push({ promotion_id: c.input.promotion_id, version_id: c.input.version_id, code_id: c.input.code_id, scope: c.input.scope, discount_minor: -d });
    } else {
      notApplied.push({ promotion_id: c.input.promotion_id, code: c.input.code, reason: "no_discount" });
    }
  }

  const inclusive = inp.price_list.prices_include_tax;
  const lines: QuoteLine[] = r.lines.map((l, i) => ({
    line_no: i + 1,
    line_id: l.input.line_id,
    variant_id: l.input.variant_id,
    quantity: l.input.quantity,
    tax_class: l.input.tax_class,
    unit_price_minor: l.unit,
    subtotal_minor: l.subtotal,
    line_discount_minor: l.lineDisc,
    allocated_discount_minor: l.alloc,
    tax_minor: r.lineTax[i] as bigint,
    total_minor: rem(l) + (inclusive ? 0n : (r.lineTax[i] as bigint)),
  }));
  const subtotal = lines.reduce((a, l) => a + l.subtotal_minor, 0n);
  const discount = lines.reduce((a, l) => a + l.line_discount_minor + l.allocated_discount_minor, 0n);
  const tax = lines.reduce((a, l) => a + l.tax_minor, 0n) + r.shippingTax;
  const totals = {
    subtotal_minor: checked("subtotal", subtotal),
    discount_minor: checked("discount", discount),
    shipping_minor: r.shipping,
    shipping_discount_minor: -r.shippingDisc,
    shipping_tax_minor: r.shippingTax,
    tax_minor: checked("tax", tax),
    total_minor: checked("total", r.total),
  };
  const explanation: Json[] = [
    ...r.steps,
    { step: "totals", ...totals, tax_inclusive: inclusive },
    ...(applied.length + notApplied.length > 0
      ? [{ step: "promotions", applied: applied as unknown as Json[], not_applied: notApplied as unknown as Json[] }]
      : []),
  ];
  const quoteHash = digest({ engine_version: ENGINE_VERSION, inputs: inp as unknown as Json, lines: lines as unknown as Json[], explanation });
  return { tax_inclusive: inclusive, lines, ...totals, applied, not_applied: notApplied, explanation, quote_hash: quoteHash };
}
