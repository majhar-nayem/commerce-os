// The golden vectors shared with the Go and Python implementations (M2.5): every case must pass.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  add,
  allocate,
  allocateRefund,
  convert,
  format,
  MoneyError,
  parse,
  parseJSON,
  stringify,
  taxExclusive,
  taxInclusive,
  taxOrder,
  within,
  type ExcessPrecision,
  type Tolerance,
} from "../src/index.js";

const contract = (name: string) => fileURLToPath(new URL(`../../../../contracts/money/${name}`, import.meta.url));

interface AmountVector {
  minor: string;
  currency: string;
}

interface Vectors {
  parse: { case: string; input: string; currency: string; minor?: string; error?: string; decimal_mark?: string; excess_precision?: string }[];
  format: { minor: string; currency: string; output: string }[];
  add: { case: string; a: AmountVector; b: AmountVector; sum?: string; error?: string }[];
  allocate: { case: string; total: string; weights: string[]; ids: string[]; shares?: string[]; error?: string }[];
  tolerance: { case: string; a: string; b: string; absolute_minor?: string; relative_bps?: string; within: boolean }[];
  tax_exclusive: { case: string; net: string; rate: string; tax?: string; error?: string }[];
  tax_inclusive: { case: string; gross: string; rate: string; net: string; tax: string }[];
  tax_order: { case: string; lines: { id: string; net: string; rate: string }[]; total: string; allocated: string[] }[];
  convert: { case: string; amount: AmountVector; rate: string; to: string; minor?: string; error?: string }[];
  refund_allocation: {
    case: string;
    tenders: { id: string; captured: string; refunded: string }[];
    refund: string;
    allocation?: { id: string; amount: string }[];
    error?: string;
  }[];
  json: { case: string; json: string; minor?: string; currency?: string; error?: string }[];
  json_encode: { minor: string; currency: string; json: string }[];
}

const v = JSON.parse(readFileSync(contract("vectors.json"), "utf8")) as Vectors;

/** Runs fn and returns the money error code it throws, failing on any other outcome. */
function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof MoneyError) {
      return err.code;
    }
    throw err;
  }
  return "";
}

const amt = (a: AmountVector) => ({ minor: BigInt(a.minor), currency: a.currency });

describe("currency table", () => {
  it("is a copy of the contract", () => {
    const embedded = readFileSync(fileURLToPath(new URL("../src/iso4217.json", import.meta.url)));
    expect(embedded.equals(readFileSync(contract("iso4217.json")))).toBe(true);
  });
});

describe("parse", () => {
  for (const c of v.parse) {
    it(c.case, () => {
      const opts = {
        ...(c.decimal_mark === undefined ? {} : { decimalMark: c.decimal_mark }),
        ...(c.excess_precision === undefined ? {} : { excessPrecision: c.excess_precision as ExcessPrecision }),
      };
      if (c.error !== undefined) {
        expect(errorCode(() => parse(c.input, c.currency, opts))).toBe(c.error);
        return;
      }
      expect(parse(c.input, c.currency, opts).minor).toBe(BigInt(c.minor as string));
    });
  }
});

describe("format", () => {
  for (const c of v.format) {
    it(`${c.minor} ${c.currency}`, () => {
      expect(format({ minor: BigInt(c.minor), currency: c.currency })).toBe(c.output);
    });
  }
});

describe("add", () => {
  for (const c of v.add) {
    it(c.case, () => {
      if (c.error !== undefined) {
        expect(errorCode(() => add(amt(c.a), amt(c.b)))).toBe(c.error);
        return;
      }
      expect(add(amt(c.a), amt(c.b)).minor).toBe(BigInt(c.sum as string));
    });
  }
});

describe("allocate", () => {
  for (const c of v.allocate) {
    it(c.case, () => {
      const run = () => allocate(BigInt(c.total), c.weights.map(BigInt), c.ids);
      if (c.error !== undefined) {
        expect(errorCode(run)).toBe(c.error);
        return;
      }
      expect(run()).toEqual((c.shares as string[]).map(BigInt));
    });
  }
});

describe("tolerance", () => {
  for (const c of v.tolerance) {
    it(c.case, () => {
      const t: Tolerance = {
        ...(c.absolute_minor === undefined ? {} : { absoluteMinor: BigInt(c.absolute_minor) }),
        ...(c.relative_bps === undefined ? {} : { relativeBps: BigInt(c.relative_bps) }),
      };
      expect(within(t, BigInt(c.a), BigInt(c.b))).toBe(c.within);
    });
  }
});

describe("tax", () => {
  for (const c of v.tax_exclusive) {
    it(`exclusive: ${c.case}`, () => {
      if (c.error !== undefined) {
        expect(errorCode(() => taxExclusive(BigInt(c.net), c.rate))).toBe(c.error);
        return;
      }
      expect(taxExclusive(BigInt(c.net), c.rate)).toBe(BigInt(c.tax as string));
    });
  }
  for (const c of v.tax_inclusive) {
    it(`inclusive: ${c.case}`, () => {
      expect(taxInclusive(BigInt(c.gross), c.rate)).toEqual({ net: BigInt(c.net), tax: BigInt(c.tax) });
    });
  }
  for (const c of v.tax_order) {
    it(`order: ${c.case}`, () => {
      const got = taxOrder(c.lines.map((l) => ({ id: l.id, net: BigInt(l.net), rate: l.rate })));
      expect(got).toEqual({ total: BigInt(c.total), perLine: c.allocated.map(BigInt) });
    });
  }
});

describe("convert", () => {
  for (const c of v.convert) {
    it(c.case, () => {
      if (c.error !== undefined) {
        expect(errorCode(() => convert(amt(c.amount), c.rate, c.to))).toBe(c.error);
        return;
      }
      expect(convert(amt(c.amount), c.rate, c.to)).toEqual({ minor: BigInt(c.minor as string), currency: c.to });
    });
  }
});

describe("refund allocation", () => {
  for (const c of v.refund_allocation) {
    it(c.case, () => {
      const tenders = c.tenders.map((t) => ({ id: t.id, captured: BigInt(t.captured), refunded: BigInt(t.refunded) }));
      if (c.error !== undefined) {
        expect(errorCode(() => allocateRefund(tenders, BigInt(c.refund)))).toBe(c.error);
        return;
      }
      const want = (c.allocation ?? []).map((a) => ({ id: a.id, amount: BigInt(a.amount) }));
      expect(allocateRefund(tenders, BigInt(c.refund))).toEqual(want);
    });
  }
});

describe("json", () => {
  for (const c of v.json) {
    it(c.case, () => {
      if (c.error !== undefined) {
        expect(errorCode(() => parseJSON(c.json))).toBe(c.error);
        return;
      }
      expect(parseJSON(c.json)).toEqual({ minor: BigInt(c.minor as string), currency: c.currency });
    });
  }
  for (const c of v.json_encode) {
    it(`encode ${c.minor} ${c.currency}`, () => {
      expect(stringify({ minor: BigInt(c.minor), currency: c.currency })).toBe(c.json);
    });
  }
});
