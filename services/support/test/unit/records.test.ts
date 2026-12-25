import { create, toBinary, type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import * as O from "@commerceos/contracts/orders/v1/events";
import { describe, expect, it } from "vitest";
import { decodeOrder, PoisonError } from "../../src/records.js";

const T = "0190f3a2-0000-7000-8000-00000000000a";
const M = "0190f3a2-0000-7000-8000-0000000000a1";
const ID = "0190f3a2-0000-7000-8000-0000000000e1";
const ORDER = "0190f3a2-0000-7000-8000-0000000000b1";
const REF = "0190f3a2-0000-7000-8000-0000000000c1";
const ACTION = "0190f3a2-0000-7000-8000-0000000000d1";
const PLACED = new Date("2026-12-25T10:00:00Z");

function record<D extends DescMessage>(type: string, schema: D, data: MessageInitShape<D>, over: Record<string, string> = {}): Buffer {
  const env = { id: ID, type: `commerceos.orders.${type}.v1`, source: "orders", tenantId: T, merchantId: M, data: toBinary(schema, create(schema, data)), ...over };
  return Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, env)));
}
const order = { orderId: ORDER, merchantId: M, orderNumber: "A-1001", customerId: "", orderStatus: "placed", placedAt: timestampFromDate(PLACED), version: 3n, totalMinor: 230_000n };

describe("orders.v1", () => {
  it("keeps an order's number and status, and no amount", () => {
    const m = decodeOrder(record("order.placed", O.OrderPlacedSchema, { order }));
    expect(m).toEqual({
      id: ID,
      merchantID: M,
      trace: { tenantID: T, correlationID: ID, causationID: ID },
      data: { kind: "order", orderID: ORDER, orderNumber: "A-1001", customerID: null, status: "placed", placedAt: PLACED, version: 3n, cancelled: false },
    });
    expect(decodeOrder(record("order.cancelled", O.OrderCancelledSchema, { order }))?.data).toMatchObject({ cancelled: true });
  });

  it("knows its own refunds by the key orders gives a command's", () => {
    const refund = { refundId: REF, orderId: ORDER, idempotencyKey: `support:${ACTION}`, status: "pending_approval" };
    const read = (r: object) => decodeOrder(record("refund.requested", O.OrderRefundRequestedSchema, { refund: { ...refund, ...r } }))?.data;
    expect(read({})).toEqual({ kind: "refund", orderID: ORDER, refundID: REF, sourceID: ACTION, status: "pending_approval" });
    expect(read({ status: "approved" })).toMatchObject({ status: "processing" });
    expect(read({ idempotencyKey: `return:${ACTION}` })).toBeUndefined();
    expect(read({ idempotencyKey: "support:x" })).toBeUndefined();
    expect(decodeOrder(record("refund.completed", O.OrderRefundCompletedSchema, { refund }))?.data).toMatchObject({ status: "done" });
    expect(decodeOrder(record("refund.failed", O.OrderRefundFailedSchema, { refund }))?.data).toMatchObject({ status: "failed" });
  });

  it("knows a return by the command that caused it, and a refusal by the command it names", () => {
    const ret = { returnRequest: { returnId: REF, orderId: ORDER } };
    expect(decodeOrder(record("return.requested", O.ReturnRequestedSchema, ret, { causationId: ACTION }))?.data).toEqual({ kind: "return", orderID: ORDER, returnID: REF, commandID: ACTION });
    expect(decodeOrder(record("return.requested", O.ReturnRequestedSchema, ret))).toBeUndefined();
    const refused = { commandId: ACTION, orderId: ORDER, reasonCode: "<b>" };
    expect(decodeOrder(record("command.refused", O.CommandRefusedSchema, refused))?.data).toEqual({ kind: "refused", orderID: ORDER, commandID: ACTION, reasonCode: "unspecified" });
  });

  it("ignores what it does not use and refuses what it cannot trust", () => {
    expect(decodeOrder(record("something.new", O.OrderPlacedSchema, { order }))).toBeUndefined();
    const placed = (o: object, over: Record<string, string> = {}) => () => decodeOrder(record("order.placed", O.OrderPlacedSchema, { order: { ...order, ...o } }, over));
    for (const bad of [placed({}, { source: "payments" }), placed({}, { tenantId: "x" }), placed({ merchantId: REF }), placed({ version: 0n }), placed({ orderNumber: "" }), () => decodeOrder(undefined), () => decodeOrder(Buffer.from("zz"))]) {
      expect(bad).toThrow(PoisonError);
    }
  });
});
