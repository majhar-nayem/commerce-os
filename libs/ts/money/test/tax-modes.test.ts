// Tax rounding modes (M9.6) and order-level rounding of tax-inclusive prices. The shared golden
// vectors (vectors.test.ts) cover the default half-up mode; these cases pin the half-even mode and
// the inclusive order-level split, which only the TypeScript pricing engine uses so far.
import { describe, expect, it } from "vitest";
import { MoneyError, taxExclusive, taxInclusive, taxOrder, taxOrderInclusive } from "../src/index.js";

describe("tax rounding modes", () => {
  it("rounds an exact half away from zero by default and to even on request", () => {
    expect(taxExclusive(100n, "0.125")).toBe(13n); // 12.5
    expect(taxExclusive(100n, "0.125", "half_even")).toBe(12n);
    expect(taxExclusive(300n, "0.125", "half_even")).toBe(38n); // 37.5 -> 38 (even)
    expect(taxExclusive(333n, "0.075", "half_even")).toBe(25n); // 24.975 is not a tie
  });

  it("extracts inclusive tax with the region's mode, keeping net + tax = gross", () => {
    expect(taxInclusive(15n, "0.2")).toEqual({ net: 13n, tax: 2n }); // net 12.5
    expect(taxInclusive(15n, "0.2", "half_even")).toEqual({ net: 12n, tax: 3n });
    expect(taxInclusive(9n, "0.2", "half_even")).toEqual({ net: 8n, tax: 1n }); // 7.5 -> 8 (even)
  });

  it("rounds an order's exclusive tax once with the mode", () => {
    // 100 * 0.125 + 100 * 0.125 = 25 exactly; 100 * 0.125 + 4 * 0.125 = 13 exactly
    expect(taxOrder([{ id: "a", net: 100n, rate: "0.125" }, { id: "b", net: 20n, rate: "0.125" }], "half_even").total).toBe(15n);
    expect(taxOrder([{ id: "a", net: 4n, rate: "0.125" }], "half_even").total).toBe(0n); // 0.5 -> 0
    expect(taxOrder([{ id: "a", net: 4n, rate: "0.125" }]).total).toBe(1n);
  });

  it("refuses an unknown mode", () => {
    expect(() => taxExclusive(1n, "0.1", "up" as never)).toThrow(MoneyError);
  });
});

describe("order-level inclusive tax", () => {
  it("equals line-level extraction for a single line", () => {
    expect(taxOrderInclusive([{ id: "1", gross: 1000n, rate: "0.15" }])).toEqual({ total: 130n, perLine: [130n] }); // TV-9.2
  });

  it("rounds the exact sum once, so it can differ from rounding each line", () => {
    const lines = [
      { id: "a", gross: 1000n, rate: "0.15" }, // 130.434...
      { id: "b", gross: 1000n, rate: "0.15" },
    ];
    expect(taxInclusive(1000n, "0.15").tax * 2n).toBe(260n); // line level
    expect(taxOrderInclusive(lines)).toEqual({ total: 261n, perLine: [131n, 130n] }); // tie -> lowest id
  });

  it("sums lines taxed at different rates over a common denominator", () => {
    const got = taxOrderInclusive([
      { id: "1", gross: 1150n, rate: "0.15" }, // 150 exactly
      { id: "2", gross: 1075n, rate: "0.075" }, // 75 exactly
      { id: "3", gross: 500n, rate: "0" },
    ]);
    expect(got).toEqual({ total: 225n, perLine: [150n, 75n, 0n] });
  });

  it("gives zero for untaxed or empty amounts and refuses mixed signs", () => {
    expect(taxOrderInclusive([{ id: "1", gross: 0n, rate: "0.2" }])).toEqual({ total: 0n, perLine: [0n] });
    expect(() =>
      taxOrderInclusive([
        { id: "1", gross: 100n, rate: "0.2" },
        { id: "2", gross: -100n, rate: "0.2" },
      ]),
    ).toThrow(MoneyError);
  });

  it("uses the mode for the single rounding", () => {
    // 9 * 0.2 / 1.2 = 1.5 exactly
    expect(taxOrderInclusive([{ id: "1", gross: 9n, rate: "0.2" }]).total).toBe(2n);
    expect(taxOrderInclusive([{ id: "1", gross: 9n, rate: "0.2" }], "half_even").total).toBe(2n);
    // 15 * 0.2 / 1.2 = 2.5 exactly
    expect(taxOrderInclusive([{ id: "1", gross: 15n, rate: "0.2" }], "half_even").total).toBe(2n);
  });
});
