// Decodes orders.v1 into plain values, checking everything support will rely on. A record that can never be
// understood throws PoisonError; one of a type support does not use decodes to undefined.
import { fromBinary, type DescMessage, type MessageShape } from "@bufbuild/protobuf";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import { EnvelopeSchema, type Envelope } from "@commerceos/contracts/events/v1/envelope";
import * as O from "@commerceos/contracts/orders/v1/events";
import type { ActionStatus } from "./actions.js";
import type { Trace } from "./events.js";
import { UUID_RE } from "./model.js";

export const ORDERS_TOPIC = "orders.v1";
const MAX_BYTES = 4 << 20;

export class PoisonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoisonError";
  }
}

export type OrderFact =
  /** The order at a version. What support keeps of it holds no amount (SUP-1). */
  | {
      kind: "order";
      orderID: string;
      orderNumber: string;
      customerID: string | null;
      status: string;
      placedAt: Date;
      version: bigint;
      /** This event is the cancellation itself, whatever version it carries. */
      cancelled: boolean;
    }
  /** What happened to a refund a ticket asked for. */
  | { kind: "refund"; orderID: string; refundID: string; sourceID: string; status: ActionStatus }
  /** A return exists, made by the command `commandID`. */
  | { kind: "return"; orderID: string; returnID: string; commandID: string }
  /** The order's one cancellation, accepted before, will not happen. */
  | { kind: "cancellation_refused"; orderID: string; reasonCode: string }
  /** A command changed nothing and never will. */
  | { kind: "refused"; orderID: string; commandID: string; reasonCode: string };

export interface Decoded {
  /** The envelope's ID: the inbox key. */
  id: string;
  merchantID: string;
  trace: Trace;
  data: OrderFact;
}

const need = (ok: boolean, what: string): void => {
  if (!ok) {
    throw new PoisonError(what);
  }
};

function payload<D extends DescMessage>(schema: D, env: Envelope): MessageShape<D> {
  try {
    return fromBinary(schema, env.data);
  } catch {
    throw new PoisonError(`the payload is not a ${schema.typeName}`);
  }
}

function orderFact(o: O.Order | undefined, merchantID: string, cancelled: boolean): OrderFact {
  if (o === undefined) {
    throw new PoisonError("the event has no order");
  }
  need(UUID_RE.test(o.orderId) && o.merchantId === merchantID && o.version >= 1n, "the order's IDs or version are malformed");
  need(o.customerId === "" || UUID_RE.test(o.customerId), "customer_id is not a UUID");
  need(o.orderNumber.length >= 1 && o.orderNumber.length <= 100 && /^[a-z_]{1,40}$/.test(o.orderStatus) && o.placedAt !== undefined, "the order has no number, status or time");
  return {
    kind: "order",
    orderID: o.orderId,
    orderNumber: o.orderNumber,
    customerID: o.customerId === "" ? null : o.customerId,
    status: o.orderStatus,
    placedAt: timestampDate(o.placedAt as NonNullable<typeof o.placedAt>),
    version: o.version,
    cancelled,
  };
}

/** Orders keys a refund a ticket asked for by the command's source: support:<action id>. */
function refundFact(r: O.OrderRefund | undefined, status: ActionStatus): OrderFact | undefined {
  if (r === undefined) {
    throw new PoisonError("the event has no refund");
  }
  const sourceID = /^support:(.*)$/.exec(r.idempotencyKey)?.[1];
  if (sourceID === undefined || !UUID_RE.test(sourceID)) {
    return undefined; // the console's, a return's or an exception's
  }
  need(UUID_RE.test(r.refundId) && UUID_RE.test(r.orderId), "the refund's IDs are malformed");
  return { kind: "refund", orderID: r.orderId, refundID: r.refundId, sourceID, status };
}

export function decodeOrder(value: Buffer | undefined): Decoded | undefined {
  if (value === undefined || value.length === 0) {
    throw new PoisonError("the record is empty");
  }
  need(value.length <= MAX_BYTES, `the record is ${value.length} bytes, more than ${MAX_BYTES}`);
  let env: Envelope;
  try {
    env = fromBinary(EnvelopeSchema, value);
  } catch {
    throw new PoisonError("the record is not an envelope");
  }
  need(UUID_RE.test(env.id) && UUID_RE.test(env.tenantId) && UUID_RE.test(env.merchantId), "the envelope's IDs are malformed");
  need(env.source === "orders", "only orders may write to this topic");
  const data = factOf(env);
  return data === undefined
    ? undefined
    : {
        id: env.id,
        merchantID: env.merchantId,
        trace: { tenantID: env.tenantId, correlationID: UUID_RE.test(env.correlationId) ? env.correlationId : env.id, causationID: env.id },
        data,
      };
}

const codeOf = (s: string) => (/^[a-z][a-z0-9_.]{0,63}$/.test(s) ? s : "unspecified");

function factOf(env: Envelope): OrderFact | undefined {
  const m = env.merchantId;
  switch (env.type) {
    case "commerceos.orders.order.placed.v1":
      return orderFact(payload(O.OrderPlacedSchema, env).order, m, false);
    case "commerceos.orders.order.updated.v1":
      return orderFact(payload(O.OrderUpdatedSchema, env).order, m, false);
    case "commerceos.orders.order.completed.v1":
      return orderFact(payload(O.OrderCompletedSchema, env).order, m, false);
    case "commerceos.orders.order.cancelled.v1":
      return orderFact(payload(O.OrderCancelledSchema, env).order, m, true);
    case "commerceos.orders.refund.requested.v1": {
      const r = payload(O.OrderRefundRequestedSchema, env).refund;
      return refundFact(r, r?.status === "pending_approval" ? "pending_approval" : "processing");
    }
    case "commerceos.orders.refund.approved.v1":
      return refundFact(payload(O.OrderRefundApprovedSchema, env).refund, "processing");
    case "commerceos.orders.refund.rejected.v1":
      return refundFact(payload(O.OrderRefundRejectedSchema, env).refund, "rejected");
    case "commerceos.orders.refund.completed.v1":
      return refundFact(payload(O.OrderRefundCompletedSchema, env).refund, "done");
    case "commerceos.orders.refund.failed.v1":
      return refundFact(payload(O.OrderRefundFailedSchema, env).refund, "failed");
    case "commerceos.orders.return.requested.v1": {
      const r = payload(O.ReturnRequestedSchema, env).returnRequest;
      if (r === undefined) {
        throw new PoisonError("the event has no return");
      }
      need(UUID_RE.test(r.returnId) && UUID_RE.test(r.orderId), "the return's IDs are malformed");
      // The command that made it is the event's cause; a return from anywhere else matches no action.
      return UUID_RE.test(env.causationId) ? { kind: "return", orderID: r.orderId, returnID: r.returnId, commandID: env.causationId } : undefined;
    }
    case "commerceos.orders.cancellation.refused.v1": {
      const r = payload(O.CancellationRefusedSchema, env);
      need(UUID_RE.test(r.orderId), "the order's ID is malformed");
      return { kind: "cancellation_refused", orderID: r.orderId, reasonCode: codeOf(r.reasonCode) };
    }
    case "commerceos.orders.command.refused.v1": {
      const r = payload(O.CommandRefusedSchema, env);
      need(UUID_RE.test(r.commandId) && UUID_RE.test(r.orderId), "the refusal's IDs are malformed");
      return { kind: "refused", orderID: r.orderId, commandID: r.commandId, reasonCode: codeOf(r.reasonCode) };
    }
    default:
      return undefined;
  }
}
