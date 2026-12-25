import { create, toBinary, type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import { ProductUpdatedSchema } from "@commerceos/contracts/catalog/v1/events";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { CancelOrderSchema, CreateReturnSchema, RequestOrderRefundSchema } from "@commerceos/contracts/orders/v1/commands";
import { PaymentCapturedSchema, PaymentIntentCreatedSchema, RefundFailedSchema } from "@commerceos/contracts/payments/v1/events";
import { describe, expect, it } from "vitest";
import { decodeCommand, decodePayment, decodeProduct, PoisonError } from "../../src/records.js";

const T = "0190f3a2-0000-7000-8000-00000000000a";
const M = "0190f3a2-0000-7000-8000-0000000000a1";
const ID = "0190f3a2-0000-7000-8000-0000000000e1";
const O = "0190f3a2-0000-7000-8000-0000000000b1";
const P = "0190f3a2-0000-7000-8000-0000000000c1";
const U = "0190f3a2-0000-7000-8000-0000000000d1";

function record<D extends DescMessage>(type: string, source: string, schema: D, data: MessageInitShape<D>, over: Record<string, string> = {}): Buffer {
  return Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, { id: ID, type, source, tenantId: T, merchantId: M, data: toBinary(schema, create(schema, data)), ...over })));
}

const payment = { paymentIntentId: P, authorisedMinor: 1000n, capturedMinor: 400n, status: "partially_captured" };

describe("payments.v1", () => {
  it("reads totals and the capture they answer", () => {
    const m = decodePayment(record("commerceos.payments.capture.succeeded.v1", "payments", PaymentCapturedSchema, { payment, sourceId: O, amountMinor: 400n }));
    expect(m?.data).toEqual({ intentID: P, authorised: 1000n, captured: 400n, refunded: 0n, ended: false, capture: { shipmentID: O, attempt: undefined, outcome: "succeeded", code: "" } });
    expect(m?.trace).toEqual({ tenantID: T, correlationID: ID, causationID: ID });
  });

  it("takes only orders' own refunds as answers, and cleans the code", () => {
    const refund = { requester: "orders", sourceId: O, attempt: 2 };
    const read = (r: object, failureCode: string) => decodePayment(record("commerceos.payments.refund.failed.v1", "payments", RefundFailedSchema, { payment, refund: r, failureCode }))?.data.refund;
    expect(read(refund, "card_expired")).toEqual({ allocationID: O, attempt: 2, outcome: "failed", code: "card_expired", paymentRefundID: "" });
    expect(read(refund, "<script>")?.code).toBe("unspecified");
    expect(read({ ...refund, requester: "exceptions" }, "x")).toBeUndefined();
  });

  it("ignores what it does not use and refuses what it cannot trust", () => {
    expect(decodePayment(record("commerceos.payments.intent.created.v1", "payments", PaymentIntentCreatedSchema, { payment }))).toBeUndefined();
    const captured = (over: Record<string, string>, source = "payments", p: object = payment) => () =>
      decodePayment(record("commerceos.payments.capture.succeeded.v1", source, PaymentCapturedSchema, { payment: p }, over));
    expect(captured({}, "catalog")).toThrow(PoisonError);
    expect(captured({ tenantId: "x" })).toThrow(PoisonError);
    expect(captured({}, "payments", { ...payment, capturedMinor: -1n })).toThrow(PoisonError);
    expect(() => decodePayment(Buffer.from("not protobuf"))).toThrow(PoisonError);
    expect(() => decodePayment(undefined)).toThrow(PoisonError);
  });
});

describe("catalog.products.v1", () => {
  it("keeps names within what a line can hold", () => {
    const product = { productId: O, merchantId: M, version: 3n, title: "x".repeat(2000), variants: [{ variantId: P, sku: "TEE-S" }] };
    const m = decodeProduct(record("commerceos.catalog.product.updated.v1", "catalog", ProductUpdatedSchema, { product }));
    expect(m?.data.title).toHaveLength(1000);
    expect(m?.data.variants).toEqual([{ id: P, sku: "TEE-S" }]);
    expect(() => decodeProduct(record("commerceos.catalog.product.updated.v1", "catalog", ProductUpdatedSchema, { product: { ...product, merchantId: T } }))).toThrow(PoisonError);
  });
});

describe("orders.commands.v1", () => {
  const refund = { orderId: O, requestedBy: U, sourceId: P, amountMinor: 500n, currency: "BDT", reason: "damaged in transit" };
  const read = (over: object, source = "support") => decodeCommand(record("commerceos.orders.command.request_order_refund.v1", source, RequestOrderRefundSchema, { ...refund, ...over }));

  it("reads each command", () => {
    expect(read({})?.data).toMatchObject({ kind: "refund", amount: 500n, orderID: O, sourceID: P, goodwill: false });
    expect(decodeCommand(record("commerceos.orders.command.cancel_order.v1", "support", CancelOrderSchema, { orderId: O, requestedBy: U, reasonCode: "customer_request" }))?.data).toMatchObject({ kind: "cancel" });
    expect(
      decodeCommand(record("commerceos.orders.command.create_return.v1", "support", CreateReturnSchema, { orderId: O, requestedBy: U, lines: [{ lineNo: 1, quantity: 1 }], method: "drop_off", reason: "too small" }))?.data,
    ).toMatchObject({ kind: "return", body: { lines: [{ line_no: 1, quantity: 1 }] } });
  });

  it("answers a malformed command instead of dropping it, when it knows whom to answer", () => {
    for (const bad of [{ requestedBy: "agent" }, { amountMinor: 0n }, { amountMinor: -5n }, { currency: "bdt" }, { reason: "" }, { reason: "a\u0000bcd" }]) {
      expect(read(bad)?.data.kind).toBe("invalid");
    }
    expect(() => read({ orderId: "nope" })).toThrow(PoisonError);
    expect(() => read({ sourceId: "nope" })).toThrow(PoisonError);
    expect(() => read({}, "ai")).toThrow(PoisonError);
    expect(() => read({ reason: "x".repeat(70_000) })).toThrow(PoisonError);
  });
});
