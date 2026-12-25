// The arithmetic of refunds, captures and returns: exact, never more than was paid, and free of drift.
import { describe, expect, it } from "vitest";
import { orderNumber } from "../../src/placement.js";
import { allocate, refundable } from "../../src/refunds.js";
import { unitsValue } from "../../src/returns.js";
import { captureDue, shippedValue } from "../../src/shipments.js";
import type { Allocation, Line, Refund, Tender } from "../../src/store.js";

const tender = (i: number, kind: Tender["kind"], amount: bigint, over: Partial<Tender> = {}): Tender => ({
  tender_index: i,
  kind,
  payment_intent_id: kind === "provider" ? "p" : null,
  stored_value_account_id: kind === "provider" ? null : `gc${i}`,
  amount_minor: amount,
  authorised_minor: amount,
  captured_minor: amount,
  refunded_minor: 0n,
  voided: false,
  ...over,
});

const refund = (parts: [number, bigint, Allocation["status"]][], over: Partial<Refund> = {}): Refund =>
  ({
    status: "processing",
    destination: "tender",
    allocations: parts.map(([tender_index, amount_minor, status]) => ({ tender_index, amount_minor, status })),
    ...over,
  }) as Refund;

const line = (total: bigint, quantity: number, fulfilled = 0): Line => ({ total_minor: total, quantity, fulfilled_qty: fulfilled, cancelled_qty: 0, returned_qty: 0 }) as Line;

describe("refunds over tenders (M9.9)", () => {
  const card = tender(1, "provider", 6000n);
  const gift2 = tender(2, "stored_value", 3000n);
  const gift3 = tender(3, "stored_value", 1000n);
  const all = [card, gift2, gift3];

  it("goes to the card first, then the last gift card used", () => {
    expect(allocate(all, refundable(all, []), 9500n)).toEqual([
      { tender_index: 1, amount: 6000n },
      { tender_index: 3, amount: 1000n },
      { tender_index: 2, amount: 2500n },
    ]);
    expect(allocate(all, refundable(all, []), 10_001n)).toBeUndefined();
  });

  it("counts what is in flight, not what failed or was rejected", () => {
    const left = refundable(all, [refund([[1, 1000n, "requested"]]), refund([[1, 500n, "failed"]]), refund([[1, 4000n, "pending"]], { status: "rejected" })]);
    expect(left.get(1)).toBe(5000n);
  });

  it("counts money returned outside CommerceOS, once", () => {
    const partly = tender(1, "provider", 6000n, { refunded_minor: 2500n });
    // 1000 of the 2500 is this refund; the other 1500 was made at the provider.
    expect(refundable([partly], [refund([[1, 1000n, "succeeded"]])]).get(1)).toBe(3500n);
  });

  it("store credit uses up the tender without appearing in its refunded total", () => {
    expect(refundable([card], [refund([[1, 1000n, "succeeded"]], { destination: "store_credit" })]).get(1)).toBe(5000n);
  });
});

describe("captures per parcel (S7)", () => {
  // Two lines of 1000 for three units each, 500 shipping: 2500, of which 700 on a gift card.
  const order = (a: number, b: number) => ({
    total_minor: 2500n,
    lines: [line(1000n, 3, a), line(1000n, 3, b)],
    tenders: [tender(1, "provider", 1800n, { captured_minor: 0n }), tender(2, "stored_value", 700n)],
  });

  it("values what shipped, with shipping on the first parcel", () => {
    expect(shippedValue(order(0, 0))).toBe(0n);
    expect(shippedValue(order(1, 0))).toBe(833n);
    expect(shippedValue(order(3, 3))).toBe(2500n);
  });

  it("adds up to exactly the card's share, whatever the parcels", () => {
    for (const steps of [[[1, 0], [1, 1], [3, 1], [3, 3]], [[3, 3]], [[0, 1], [0, 2], [0, 3], [1, 3], [2, 3], [3, 3]]] as [number, number][][]) {
      const captures: { amount_minor: bigint; status: "requested" }[] = [];
      for (const [a, b] of steps) {
        const due = captureDue(order(a, b), captures);
        if (due > 0n) {
          captures.push({ amount_minor: due, status: "requested" });
        }
      }
      expect(captures.reduce((s, c) => s + c.amount_minor, 0n)).toBe(1800n);
    }
  });

  it("asks nothing when the money was already captured, or no card paid", () => {
    const paid = order(3, 3);
    paid.tenders[0] = tender(1, "provider", 1800n);
    expect(captureDue(paid, [])).toBe(0n);
    expect(captureDue({ ...order(3, 3), tenders: [tender(1, "stored_value", 2500n)] }, [])).toBe(0n);
  });
});

describe("returned units", () => {
  it("a line returned in pieces gives back exactly what it cost", () => {
    for (const [total, qty] of [[1000n, 3], [4n, 3], [999n, 7], [0n, 2]] as [bigint, number][]) {
      let got = 0n;
      for (let i = 0; i < qty; i++) {
        got += unitsValue(line(total, qty), i, 1);
      }
      expect(got).toBe(total);
    }
  });
});

describe("order numbers", () => {
  it("fit the column and avoid look-alike letters", () => {
    for (let i = 0; i < 200; i++) {
      expect(orderNumber()).toMatch(/^CO-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    }
  });
});
