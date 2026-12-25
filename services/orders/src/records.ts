// Decodes what orders consumes into plain values, checking everything it will rely on. A record that can
// never be understood throws PoisonError; one of a type orders does not use decodes to undefined.
import { fromBinary, type DescMessage, type MessageShape } from "@bufbuild/protobuf";
import * as C from "@commerceos/contracts/catalog/v1/events";
import { EnvelopeSchema, type Envelope } from "@commerceos/contracts/events/v1/envelope";
import * as O from "@commerceos/contracts/orders/v1/commands";
import * as P from "@commerceos/contracts/payments/v1/events";
import type { Trace } from "./events.js";
import { UUID_RE } from "./model.js";
import { CreateReturn } from "./schemas.js";

export const PAYMENTS_TOPIC = "payments.v1";
export const CATALOG_TOPIC = "catalog.products.v1";
export const COMMANDS_TOPIC = "orders.commands.v1";

export class PoisonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoisonError";
  }
}

export interface Decoded<T> {
  /** The envelope's ID: the inbox key. */
  id: string;
  type: string;
  source: string;
  merchantID: string;
  trace: Trace;
  data: T;
}

const need = (ok: boolean, what: string): void => {
  if (!ok) {
    throw new PoisonError(what);
  }
};

function envelopeOf(value: Buffer | undefined, maxBytes: number, sources: readonly string[]): Envelope {
  if (value === undefined || value.length === 0) {
    throw new PoisonError("the record is empty");
  }
  need(value.length <= maxBytes, `the record is ${value.length} bytes, more than ${maxBytes}`);
  let env: Envelope;
  try {
    env = fromBinary(EnvelopeSchema, value);
  } catch {
    throw new PoisonError("the record is not an envelope");
  }
  need(UUID_RE.test(env.id) && UUID_RE.test(env.tenantId) && UUID_RE.test(env.merchantId), "the envelope's IDs are malformed");
  need(sources.includes(env.source), `${env.source.slice(0, 40)} may not write to this topic`);
  return env;
}

function payload<D extends DescMessage>(schema: D, env: Envelope): MessageShape<D> {
  try {
    return fromBinary(schema, env.data);
  } catch {
    throw new PoisonError(`the payload is not a ${schema.typeName}`);
  }
}

function decoded<T>(env: Envelope, data: T): Decoded<T> {
  return {
    id: env.id,
    type: env.type,
    source: env.source,
    merchantID: env.merchantId,
    trace: { tenantID: env.tenantId, correlationID: UUID_RE.test(env.correlationId) ? env.correlationId : env.id, causationID: env.id },
    data,
  };
}

// ---------------------------------------------------------------------------- payments.v1

export interface PaymentFact {
  intentID: string;
  authorised: bigint;
  captured: bigint;
  refunded: bigint;
  /** Nothing more will be captured. */
  ended: boolean;
  /** What happened to one part of an order refund. */
  refund?: { allocationID: string; attempt: number; outcome: "succeeded" | "failed" | "unknown"; code: string; paymentRefundID: string };
  /** What happened to a shipment's capture. A success names no attempt. */
  capture?: { shipmentID: string; attempt: number | undefined; outcome: "succeeded" | "failed" | "unknown"; code: string };
}

/** A code from another service, safe to store and show. */
const code = (s: string): string => (/^[A-Za-z0-9_.-]{1,100}$/.test(s) ? s : "unspecified");

function refundPart(r: P.Refund | undefined, outcome: "succeeded" | "failed" | "unknown", failure = ""): Pick<PaymentFact, "refund"> {
  // Refunds other services asked for (exceptions, orphaned payments) only move the totals.
  if (r === undefined || r.requester !== "orders" || !UUID_RE.test(r.sourceId)) {
    return {};
  }
  return { refund: { allocationID: r.sourceId, attempt: r.attempt, outcome, code: code(failure), paymentRefundID: UUID_RE.test(r.refundId) ? r.refundId : "" } };
}

export function decodePayment(value: Buffer | undefined): Decoded<PaymentFact> | undefined {
  const env = envelopeOf(value, 1 << 20, ["payments"]);
  let p: P.Payment | undefined;
  let extra: Pick<PaymentFact, "refund" | "capture"> = {};
  switch (env.type) {
    case "commerceos.payments.intent.authorised.v1":
      p = payload(P.PaymentAuthorisedSchema, env).payment;
      break;
    case "commerceos.payments.intent.failed.v1":
      p = payload(P.PaymentFailedSchema, env).payment;
      break;
    case "commerceos.payments.intent.voided.v1":
      p = payload(P.PaymentVoidedSchema, env).payment;
      break;
    case "commerceos.payments.capture.succeeded.v1": {
      const m = payload(P.PaymentCapturedSchema, env);
      p = m.payment;
      if (UUID_RE.test(m.sourceId)) {
        extra = { capture: { shipmentID: m.sourceId, attempt: undefined, outcome: "succeeded", code: "" } };
      }
      break;
    }
    case "commerceos.payments.capture.failed.v1": {
      const m = payload(P.CaptureFailedSchema, env);
      p = m.payment;
      if (UUID_RE.test(m.sourceId)) {
        extra = { capture: { shipmentID: m.sourceId, attempt: m.attempt, outcome: "failed", code: code(m.reasonCode) } };
      }
      break;
    }
    case "commerceos.payments.capture.outcome_unknown.v1": {
      const m = payload(P.CaptureOutcomeUnknownSchema, env);
      p = m.payment;
      if (UUID_RE.test(m.sourceId)) {
        extra = { capture: { shipmentID: m.sourceId, attempt: m.attempt, outcome: "unknown", code: "" } };
      }
      break;
    }
    case "commerceos.payments.refund.succeeded.v1": {
      const m = payload(P.RefundSucceededSchema, env);
      p = m.payment;
      extra = refundPart(m.refund, "succeeded");
      break;
    }
    case "commerceos.payments.refund.failed.v1": {
      const m = payload(P.RefundFailedSchema, env);
      p = m.payment;
      extra = refundPart(m.refund, "failed", m.failureCode === "" ? (m.refund?.reasonCode ?? "") : m.failureCode);
      break;
    }
    case "commerceos.payments.refund.outcome_unknown.v1": {
      const m = payload(P.RefundOutcomeUnknownSchema, env);
      p = m.payment;
      extra = refundPart(m.refund, "unknown");
      break;
    }
    default:
      return undefined; // created, action_required and orphaned say nothing orders acts on
  }
  if (p === undefined) {
    throw new PoisonError("the event has no payment");
  }
  need(UUID_RE.test(p.paymentIntentId), "payment_intent_id is not a UUID");
  need(p.authorisedMinor >= 0n && p.capturedMinor >= 0n && p.refundedMinor >= 0n, "the payment's totals are negative");
  return decoded(env, {
    intentID: p.paymentIntentId,
    authorised: p.authorisedMinor,
    captured: p.capturedMinor,
    refunded: p.refundedMinor,
    ended: p.status === "voided" || p.status === "failed" || p.status === "closed",
    ...extra,
  });
}

// ---------------------------------------------------------------------------- catalog.products.v1

export interface ProductFact {
  productID: string;
  title: string;
  version: bigint;
  variants: { id: string; sku: string }[];
}

const CATALOG = {
  "commerceos.catalog.product.updated.v1": C.ProductUpdatedSchema,
  "commerceos.catalog.product.published.v1": C.ProductPublishedSchema,
  "commerceos.catalog.product.archived.v1": C.ProductArchivedSchema,
  "commerceos.catalog.variant.created.v1": C.VariantCreatedSchema,
  "commerceos.catalog.variant.archived.v1": C.VariantArchivedSchema,
} as const;

export function decodeProduct(value: Buffer | undefined): Decoded<ProductFact> | undefined {
  const env = envelopeOf(value, 8 << 20, ["catalog"]);
  const schema = CATALOG[env.type as keyof typeof CATALOG];
  if (schema === undefined) {
    return undefined;
  }
  const p = (payload(schema, env) as { product?: C.Product }).product;
  if (p === undefined) {
    throw new PoisonError("the event has no product");
  }
  need(UUID_RE.test(p.productId) && p.merchantId === env.merchantId && p.version >= 1n, "the product's IDs or version are malformed");
  // A name too long for a line is cut, not refused: an order must not wait for a shorter one.
  const title = p.title.trim().slice(0, 1000);
  const variants = p.variants.map((v) => ({ id: v.variantId, sku: v.sku.trim().slice(0, 200) }));
  need(title !== "" && variants.every((v) => UUID_RE.test(v.id) && v.sku !== ""), "the product has no title, or a variant no ID or SKU");
  return decoded(env, { productID: p.productId, title, version: p.version, variants });
}

// ---------------------------------------------------------------------------- orders.commands.v1

export type Command = { orderID: string; requestedBy: string; sourceID: string } & (
  | { kind: "cancel"; reasonCode: string }
  | { kind: "return"; body: CreateReturn }
  | { kind: "refund"; amount: bigint; currency: string; goodwill: boolean; reason: string }
  /** Understood well enough to answer, not to carry out. */
  | { kind: "invalid"; why: string }
);

/** Free text without control characters, or undefined. */
const text = (s: string): string | undefined => {
  const v = s.trim();
  // biome-ignore lint: control characters are what is being refused
  return v.length >= 3 && v.length <= 500 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v) ? v : undefined;
};

export function decodeCommand(value: Buffer | undefined): Decoded<Command> | undefined {
  const env = envelopeOf(value, 64 << 10, ["support", "exceptions"]);
  const base = (orderID: string, requestedBy: string, sourceID = "") => {
    need(UUID_RE.test(orderID), "order_id is not a UUID"); // nobody to answer
    return { orderID, requestedBy, sourceID };
  };
  const invalid = (b: ReturnType<typeof base>, why: string) => decoded<Command>(env, { ...b, kind: "invalid", why });
  switch (env.type) {
    case "commerceos.orders.command.cancel_order.v1": {
      const m = payload(O.CancelOrderSchema, env);
      const b = base(m.orderId, m.requestedBy);
      return UUID_RE.test(b.requestedBy) && /^[a-z][a-z0-9_.]{0,63}$/.test(m.reasonCode) ? decoded<Command>(env, { ...b, kind: "cancel", reasonCode: m.reasonCode }) : invalid(b, "invalid_command");
    }
    case "commerceos.orders.command.create_return.v1": {
      const m = payload(O.CreateReturnSchema, env);
      const b = base(m.orderId, m.requestedBy);
      const body = CreateReturn.safeParse({ lines: m.lines.map((l) => ({ line_no: l.lineNo, quantity: l.quantity })), method: m.method, reason: m.reason });
      return UUID_RE.test(b.requestedBy) && body.success ? decoded<Command>(env, { ...b, kind: "return", body: body.data }) : invalid(b, "invalid_command");
    }
    case "commerceos.orders.command.request_order_refund.v1": {
      const m = payload(O.RequestOrderRefundSchema, env);
      need(UUID_RE.test(m.sourceId), "source_id is not a UUID");
      const b = base(m.orderId, m.requestedBy, m.sourceId);
      const reason = text(m.reason);
      if (!UUID_RE.test(b.requestedBy) || reason === undefined || m.amountMinor <= 0n || !/^[A-Z]{3}$/.test(m.currency)) {
        return invalid(b, "invalid_command");
      }
      return decoded<Command>(env, { ...b, kind: "refund", amount: m.amountMinor, currency: m.currency, goodwill: m.goodwill, reason });
    }
    default:
      return undefined;
  }
}
