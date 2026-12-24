// checkout.v1 outbox rows (contracts/proto/commerceos/checkout/v1/events.proto), keyed by checkout id.
// Every event is written in the transaction of the change it announces; the relay publishes it after
// commit. None carries personal data.
import { type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  CheckoutAbandonedSchema,
  CheckoutCompletedSchema,
  CheckoutExpiredSchema,
  CheckoutFailedSchema,
  CheckoutStartedSchema,
  CheckoutStepCompletedSchema,
} from "@commerceos/contracts/checkout/v1/events";
import { envelope, type Meta, type OutboxRow, type Producer } from "@commerceos/runtime";

export const TOPIC = "checkout.v1";
export const PRODUCER: Producer = { source: "checkout", topic: TOPIC };

export const TYPES = {
  started: "commerceos.checkout.started.v1",
  stepCompleted: "commerceos.checkout.step_completed.v1",
  completed: "commerceos.checkout.completed.v1",
  abandoned: "commerceos.checkout.abandoned.v1",
  failed: "commerceos.checkout.failed.v1",
  expired: "commerceos.checkout.expired.v1",
} as const;

function row<D extends DescMessage>(meta: Meta, checkoutID: string, type: string, schema: D, data: MessageInitShape<D>): OutboxRow {
  return envelope(PRODUCER, meta, checkoutID, type, schema, data);
}

export const ts = (d: Date) => timestampFromDate(d);

export const started = (meta: Meta, d: MessageInitShape<typeof CheckoutStartedSchema> & { checkoutId: string }) => row(meta, d.checkoutId, TYPES.started, CheckoutStartedSchema, d);
export const stepCompleted = (meta: Meta, d: MessageInitShape<typeof CheckoutStepCompletedSchema> & { checkoutId: string }) =>
  row(meta, d.checkoutId, TYPES.stepCompleted, CheckoutStepCompletedSchema, d);
export const completed = (meta: Meta, d: MessageInitShape<typeof CheckoutCompletedSchema> & { checkoutId: string }) => row(meta, d.checkoutId, TYPES.completed, CheckoutCompletedSchema, d);
export const abandoned = (meta: Meta, d: MessageInitShape<typeof CheckoutAbandonedSchema> & { checkoutId: string }) => row(meta, d.checkoutId, TYPES.abandoned, CheckoutAbandonedSchema, d);
export const failed = (meta: Meta, d: MessageInitShape<typeof CheckoutFailedSchema> & { checkoutId: string }) => row(meta, d.checkoutId, TYPES.failed, CheckoutFailedSchema, d);
export const expired = (meta: Meta, d: MessageInitShape<typeof CheckoutExpiredSchema> & { checkoutId: string }) => row(meta, d.checkoutId, TYPES.expired, CheckoutExpiredSchema, d);
