// The pricing engine against the normative vectors (TV-9.1 to TV-9.5), the stacking rules (M9.5),
// shipping and tax, determinism of the quote hash (INV-P-2), and invariants over generated carts:
// nothing negative (INV-P-3), header equals lines, allocations sum exactly.
import { describe, expect, it } from "vitest";
import { canonical } from "../../src/engine/canonical.js";
import { ENGINE_VERSION, EngineError, price, type LineInput, type PromotionInput, type QuoteInputs, type TaxInput } from "../../src/engine/index.js";

const M = "00000000-0000-7000-8000-0000000000a1";
const V = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

function inputs(over: Partial<QuoteInputs> = {}): QuoteInputs {
  return {
    engine_version: ENGINE_VERSION,
    as_of: "2027-01-10T00:00:00.000Z",
    merchant_id: M,
    currency: "BDT",
    customer_id: null,
    price_list: { price_list_id: V(900), version_id: V(901), prices_include_tax: false },
    lines: [],
    promotions: [],
    codes: [],
    shipping: null,
    tax: null,
    ...over,
  };
}

const line = (id: string, unit: number | bigint, quantity = 1, taxClass = "standard"): LineInput => ({
  line_id: id,
  variant_id: V(100 + Number(id.replace(/\D/g, "") || 0)),
  quantity,
  tax_class: taxClass,
  weight_grams: null,
  unit_price_minor: String(unit),
});

let seq = 0;
const promo = (over: Partial<PromotionInput>): PromotionInput => ({
  promotion_id: V(500 + ++seq),
  version_id: V(600 + seq),
  name: `promo ${seq}`,
  stacking_class: "stackable",
  priority: 0,
  kind: "amount_off",
  scope: "line",
  percent: null,
  amount_minor: null,
  currency: "BDT",
  conditions: {},
  code_id: null,
  code: null,
  ...over,
});

const tax = (level: "line" | "order", rate: string, over: Partial<TaxInput> = {}): TaxInput => ({
  region_id: V(700),
  version_id: V(701),
  country: "BD",
  subdivision: "",
  rounding_level: level,
  rounding_mode: "half_up",
  rates: [{ tax_class: "standard", rate, applies_to_shipping: false }],
  ...over,
});

describe("normative vectors (M9)", () => {
  it("TV-9.1 allocates an order discount by largest remainder, ties by line id", () => {
    const q = price(inputs({ lines: [line("1", 3333), line("2", 3333), line("3", 3334)], promotions: [promo({ scope: "order", amount_minor: "1000" })] }));
    expect(q.lines.map((l) => l.allocated_discount_minor)).toEqual([-333n, -333n, -334n]);
    expect(q.discount_minor).toBe(-1000n);
    expect(q.total_minor).toBe(9000n);
  });

  it("TV-9.2 extracts inclusive tax so net + tax = gross", () => {
    const q = price(inputs({ price_list: { price_list_id: V(900), version_id: V(901), prices_include_tax: true }, lines: [line("1", 1000)], tax: tax("line", "0.15") }));
    expect(q.lines[0]?.tax_minor).toBe(130n);
    expect(q.tax_minor).toBe(130n);
    expect(q.total_minor).toBe(1000n);
    expect(q.tax_inclusive).toBe(true);
  });

  it("TV-9.3 rounds exclusive tax per line", () => {
    const q = price(inputs({ lines: [line("1", 333), line("2", 333)], tax: tax("line", "0.075") }));
    expect(q.lines.map((l) => l.tax_minor)).toEqual([25n, 25n]);
    expect(q.tax_minor).toBe(50n);
    expect(q.total_minor).toBe(716n);
  });

  it("TV-9.4 rounds exclusive tax once per order and allocates it", () => {
    const q = price(inputs({ lines: [line("1", 333), line("2", 333)], tax: tax("order", "0.075") }));
    expect(q.tax_minor).toBe(50n);
    expect(q.lines.map((l) => l.tax_minor)).toEqual([25n, 25n]);
  });

  it("TV-9.5 caps stacked line discounts at the line and records what was not applied", () => {
    const q = price(inputs({ lines: [line("1", 500)], promotions: [promo({ amount_minor: "300" }), promo({ amount_minor: "400" })] }));
    expect(q.lines[0]?.line_discount_minor).toBe(-500n);
    expect(q.lines[0]?.total_minor).toBe(0n);
    expect(q.total_minor).toBe(0n);
    const steps = q.explanation.filter((s) => (s as { step: string }).step === "line_promotion") as { not_applied_minor: bigint }[];
    expect(steps.map((s) => s.not_applied_minor)).toEqual([0n, 200n]);
  });
});

describe("stacking (M9.5)", () => {
  it("applies the highest-priority exclusive promotion alone", () => {
    const ex = promo({ stacking_class: "exclusive", priority: 10, kind: "percent_off", percent: "0.2", amount_minor: null, scope: "order" });
    const st = promo({ priority: 1, amount_minor: "50" });
    const q = price(inputs({ lines: [line("1", 1000)], promotions: [st, ex] }));
    expect(q.applied.map((a) => a.promotion_id)).toEqual([ex.promotion_id]);
    expect(q.not_applied).toContainEqual({ promotion_id: st.promotion_id, code: null, reason: "exclusive_promotion_applied" });
    expect(q.total_minor).toBe(800n);
  });

  it("does not combine an exclusive promotion that comes after a chosen one", () => {
    const st = promo({ priority: 10, amount_minor: "50" });
    const ex = promo({ stacking_class: "exclusive", priority: 1, amount_minor: "500" });
    const q = price(inputs({ lines: [line("1", 1000)], promotions: [ex, st] }));
    expect(q.applied.map((a) => a.promotion_id)).toEqual([st.promotion_id]);
    expect(q.not_applied).toContainEqual({ promotion_id: ex.promotion_id, code: null, reason: "cannot_combine" });
  });

  it("skips an exclusive promotion that would take nothing", () => {
    const ex = promo({ stacking_class: "exclusive", priority: 10, amount_minor: "100", conditions: { applies_to: { variant_ids: [V(999)] } } });
    const st = promo({ priority: 1, amount_minor: "50" });
    const q = price(inputs({ lines: [line("1", 1000)], promotions: [ex, st] }));
    expect(q.applied.map((a) => a.promotion_id)).toEqual([st.promotion_id]);
    expect(q.not_applied).toContainEqual({ promotion_id: ex.promotion_id, code: null, reason: "no_discount" });
  });

  it("does not let a higher-priority promotion that takes nothing block an exclusive one", () => {
    const st = promo({ priority: 10, amount_minor: "50", conditions: { applies_to: { variant_ids: [V(999)] } } });
    const bo = promo({ stacking_class: "best_of", priority: 9, amount_minor: "50", conditions: { applies_to: { variant_ids: [V(999)] } } });
    const ex = promo({ stacking_class: "exclusive", priority: 1, kind: "percent_off", percent: "0.2", amount_minor: null, scope: "order" });
    const q = price(inputs({ lines: [line("1", 1000)], promotions: [st, bo, ex] }));
    expect(q.applied.map((a) => a.promotion_id)).toEqual([ex.promotion_id]);
    expect(q.not_applied).toContainEqual({ promotion_id: st.promotion_id, code: null, reason: "no_discount" });
    expect(q.not_applied).toContainEqual({ promotion_id: bo.promotion_id, code: null, reason: "no_discount" });
    expect(q.total_minor).toBe(800n);
  });

  it("gives the shopper the best of a best_of pool", () => {
    const pct = promo({ stacking_class: "best_of", priority: 5, kind: "percent_off", percent: "0.1", amount_minor: null, scope: "order" });
    const amt = promo({ stacking_class: "best_of", priority: 1, scope: "order", amount_minor: "150" });
    const q = price(inputs({ lines: [line("1", 1000)], promotions: [pct, amt] }));
    expect(q.applied.map((a) => a.promotion_id)).toEqual([amt.promotion_id]);
    expect(q.not_applied).toContainEqual({ promotion_id: pct.promotion_id, code: amt.code, reason: "better_offer_applied" });
    expect(q.total_minor).toBe(850n);
  });

  it("orders equal priorities by promotion id, whatever order they arrive in", () => {
    const a = promo({ kind: "percent_off", percent: "0.5", amount_minor: null });
    const b = promo({ amount_minor: "100" });
    const one = price(inputs({ lines: [line("1", 1000)], promotions: [a, b] }));
    const two = price(inputs({ lines: [line("1", 1000)], promotions: [b, a] }));
    expect(one.total_minor).toBe(400n); // 50% first (lower id), then 100
    expect(two.total_minor).toBe(one.total_minor);
  });

  it("judges eligibility and currency before stacking", () => {
    const big = promo({ amount_minor: "100", conditions: { eligibility: { min_subtotal_minor: "5000" } } });
    const usd = promo({ amount_minor: "100", currency: "USD" });
    const member = promo({ amount_minor: "10", conditions: { eligibility: { all: [{ signed_in: true }, { not: { variant_in: [V(999)] } }] } } });
    const q = price(inputs({ lines: [line("1", 1000)], promotions: [big, usd, member], customer_id: V(42) }));
    expect(q.applied.map((a) => a.promotion_id)).toEqual([member.promotion_id]);
    expect(q.not_applied).toContainEqual({ promotion_id: big.promotion_id, code: null, reason: "conditions_not_met" });
    expect(q.not_applied).toContainEqual({ promotion_id: usd.promotion_id, code: null, reason: "other_currency" });
  });
});

describe("benefits", () => {
  it("buy 2 get 1 frees the cheapest unit", () => {
    const q = price(inputs({ lines: [line("1", 100, 2), line("2", 50)], promotions: [promo({ kind: "buy_x_get_y", amount_minor: null, conditions: { buy_quantity: 2, get_quantity: 1 } })] }));
    expect(q.lines.map((l) => l.line_discount_minor)).toEqual([0n, -50n]);
    expect(q.total_minor).toBe(200n);
  });

  it("limits a line promotion to the variants it applies to", () => {
    const q = price(inputs({ lines: [line("1", 1000), line("2", 1000)], promotions: [promo({ kind: "percent_off", percent: "0.25", amount_minor: null, conditions: { applies_to: { variant_ids: [V(102)] } } })] }));
    expect(q.lines.map((l) => l.line_discount_minor)).toEqual([0n, -250n]);
  });

  it("never takes an order below zero", () => {
    const q = price(inputs({ lines: [line("1", 300), line("2", 200)], promotions: [promo({ scope: "order", amount_minor: "10000" })] }));
    expect(q.discount_minor).toBe(-500n);
    expect(q.total_minor).toBe(0n);
  });

  it("frees shipping over a threshold and with a free-shipping promotion, and taxes shipping where the rule says so", () => {
    const shipping = { rate_id: V(800), zone_id: V(801), name: "Standard", amount_minor: "120", free_over_minor: "2000" };
    const t = tax("line", "0.1", { rates: [{ tax_class: "standard", rate: "0.1", applies_to_shipping: true }] });
    const paid = price(inputs({ lines: [line("1", 1000)], shipping, tax: t }));
    expect([paid.shipping_minor, paid.shipping_tax_minor, paid.tax_minor, paid.total_minor]).toEqual([120n, 12n, 112n, 1232n]);
    const over = price(inputs({ lines: [line("1", 2000)], shipping, tax: t }));
    expect([over.shipping_minor, over.shipping_tax_minor]).toEqual([0n, 0n]);
    const fs = promo({ kind: "free_shipping", scope: "shipping", amount_minor: null });
    const free = price(inputs({ lines: [line("1", 1000)], shipping, promotions: [fs], tax: t }));
    expect([free.shipping_minor, free.shipping_discount_minor, free.total_minor]).toEqual([0n, -120n, 1100n]);
    expect(free.applied[0]?.discount_minor).toBe(-120n);
  });

  it("reports a free-shipping promotion with nothing to free as not applied", () => {
    const q = price(inputs({ lines: [line("1", 1000)], promotions: [promo({ kind: "free_shipping", scope: "shipping", amount_minor: null })] }));
    expect(q.applied).toEqual([]);
    expect(q.not_applied[0]?.reason).toBe("no_discount");
  });
});

describe("tax", () => {
  it("taxes nothing without a tax region, and says so", () => {
    const q = price(inputs({ lines: [line("1", 1000)] }));
    expect(q.tax_minor).toBe(0n);
    expect(JSON.stringify(q.explanation, (_, v) => (typeof v === "bigint" ? v.toString() : v))).toContain("nothing is taxed");
  });

  it("refuses a line whose tax class the rule has no rate for", () => {
    expect(() => price(inputs({ lines: [line("1", 1000, 1, "luxury")], tax: tax("line", "0.1") }))).toThrow(EngineError);
  });

  it("rounds half-even where the region says so", () => {
    const q = price(inputs({ lines: [line("1", 100)], tax: tax("line", "0.125", { rounding_mode: "half_even" }) }));
    expect(q.tax_minor).toBe(12n);
  });

  it("taxes the post-discount amount", () => {
    const q = price(inputs({ lines: [line("1", 1000)], promotions: [promo({ amount_minor: "200" })], tax: tax("line", "0.1") }));
    expect(q.tax_minor).toBe(80n);
    expect(q.total_minor).toBe(880n);
  });
});

describe("codes", () => {
  it("lists codes that cannot be used as not applied", () => {
    const q = price(inputs({ lines: [line("1", 1000)], codes: [{ code: "NOPE", status: "unknown", promotion_id: null }, { code: "GONE", status: "used_up", promotion_id: V(5) }] }));
    expect(q.not_applied).toEqual([
      { promotion_id: null, code: "NOPE", reason: "code_unknown" },
      { promotion_id: V(5), code: "GONE", reason: "code_used_up" },
    ]);
  });
});

describe("determinism (INV-P-2)", () => {
  const inp = () =>
    inputs({
      lines: [line("1", 3333), line("2", 3333), line("3", 3334)],
      promotions: [promo({ scope: "order", kind: "percent_off", percent: "0.15", amount_minor: null })],
      tax: tax("order", "0.075"),
      shipping: { rate_id: V(800), zone_id: V(801), name: "Standard", amount_minor: "120", free_over_minor: null },
    });

  it("gives the same hash for the same inputs, including after a jsonb-style round trip", () => {
    const a = inp();
    const first = price(a);
    const roundTrip = JSON.parse(canonical(JSON.parse(JSON.stringify(a)) as never)) as QuoteInputs;
    // jsonb reorders keys: rebuild every object with its keys reversed
    const reorder = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(reorder) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)])) : v;
    expect(price(roundTrip).quote_hash.equals(first.quote_hash)).toBe(true);
    expect(price(reorder(a) as QuoteInputs).quote_hash.equals(first.quote_hash)).toBe(true);
  });

  it("gives a different hash when anything priced changes", () => {
    const a = inp();
    const b = inp();
    (b.lines[0] as LineInput).unit_price_minor = "3332";
    expect(price(a).quote_hash.equals(price(b).quote_hash)).toBe(false);
  });

  it("refuses inputs made for another engine version", () => {
    expect(() => price(inputs({ engine_version: "pricing-engine/0", lines: [line("1", 1)] }))).toThrow(/engine/);
  });
});

describe("invariants over generated carts", () => {
  // A fixed linear congruential generator: the same carts on every run.
  let state = 0x2545f491n;
  const next = (n: bigint): bigint => {
    state = (state * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
    return (state >> 33n) % n;
  };

  it("never goes negative, and the header always equals its lines", () => {
    for (let i = 0; i < 300; i++) {
      const lines = Array.from({ length: Number(next(6n)) + 1 }, (_, n) => line(String(n + 1), next(100_000n), Number(next(5n)) + 1, next(2n) === 0n ? "standard" : "reduced"));
      const promotions: PromotionInput[] = [];
      if (next(2n) === 0n) promotions.push(promo({ scope: "order", amount_minor: String(next(200_000n) + 1n) }));
      if (next(2n) === 0n) promotions.push(promo({ kind: "percent_off", amount_minor: null, percent: `0.${String(next(99n) + 1n).padStart(2, "0")}` }));
      if (next(3n) === 0n) promotions.push(promo({ stacking_class: "best_of", scope: "order", amount_minor: String(next(5000n) + 1n) }));
      const level = next(2n) === 0n ? "line" : "order";
      const inclusive = next(2n) === 0n;
      const q = price(
        inputs({
          price_list: { price_list_id: V(900), version_id: V(901), prices_include_tax: inclusive },
          lines,
          promotions,
          tax: tax(level, "0.15", { rates: [{ tax_class: "standard", rate: "0.15", applies_to_shipping: true }, { tax_class: "reduced", rate: "0.05", applies_to_shipping: false }] }),
          shipping: { rate_id: V(800), zone_id: V(801), name: "Standard", amount_minor: String(next(500n)), free_over_minor: null },
        }),
      );
      const sum = (f: (l: (typeof q.lines)[number]) => bigint) => q.lines.reduce((a, l) => a + f(l), 0n);
      for (const l of q.lines) {
        expect(l.subtotal_minor + l.line_discount_minor + l.allocated_discount_minor).toBeGreaterThanOrEqual(0n);
        expect(l.tax_minor).toBeGreaterThanOrEqual(0n);
        expect(l.total_minor).toBe(l.subtotal_minor + l.line_discount_minor + l.allocated_discount_minor + (inclusive ? 0n : l.tax_minor));
      }
      expect(q.subtotal_minor).toBe(sum((l) => l.subtotal_minor));
      expect(q.discount_minor).toBe(sum((l) => l.line_discount_minor + l.allocated_discount_minor));
      expect(q.tax_minor).toBe(sum((l) => l.tax_minor) + q.shipping_tax_minor);
      expect(q.total_minor).toBe(q.subtotal_minor + q.discount_minor + q.shipping_minor + (inclusive ? 0n : q.tax_minor));
      expect(q.total_minor).toBeGreaterThanOrEqual(0n);
      expect(q.applied.reduce((a, x) => a + x.discount_minor, 0n)).toBe(q.discount_minor + q.shipping_discount_minor);
    }
  });
});
