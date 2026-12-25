// The services the evidence panel reads (SUP-1), each behind its internal API and naming the ticket's
// merchant, so another merchant's record is not there. Each shape below is a list of what support passes
// on: a field that is not named here, such as a contact, never reaches the panel.
import { z } from "zod";
import type { Config, Dependency } from "../config.js";
import { UUID_RE } from "../model.js";
import { Downstream, type CallContext, type Outcome } from "./http.js";

const UUID = z.string().regex(UUID_RE);
/** Minor units travel as decimal strings (M2.3), and stay strings here: support does no sums. */
const MINOR = z.string().regex(/^-?(0|[1-9][0-9]{0,17})$/);
const CURRENCY = z.string().regex(/^[A-Z]{3}$/);
const CODE = z.string().max(100);

/**
 * One tender's part of a refund. While nobody knows whether the money moved, orders keeps the last status and
 * sets outcome_unknown_at; that status alone could read as failed, so it says what is true instead.
 */
const Allocation = z
  .object({ id: UUID, tender_index: z.int(), amount_minor: MINOR, status: CODE, failure_code: CODE.nullable(), outcome_unknown_at: z.string().nullable() })
  .transform((a) => (a.outcome_unknown_at === null ? a : { ...a, status: "outcome_unknown", failure_code: null }));

const Order = z.object({
  id: UUID,
  merchant_id: UUID,
  order_number: z.string(),
  currency: CURRENCY,
  total_minor: MINOR,
  shipping_minor: MINOR,
  discount_minor: MINOR,
  tax_minor: MINOR,
  order_status: CODE,
  payment_status: CODE,
  fulfilment_status: CODE,
  placed_at: z.string(),
  lines: z.array(
    z.object({
      line_no: z.int(),
      sku: z.string(),
      title: z.string(),
      quantity: z.int(),
      unit_price_minor: MINOR,
      total_minor: MINOR,
      fulfilled_qty: z.int(),
      cancelled_qty: z.int(),
      returned_qty: z.int(),
    }),
  ),
  tenders: z.array(
    z.object({
      tender_index: z.int(),
      kind: CODE,
      payment_intent_id: UUID.nullable(),
      amount_minor: MINOR,
      authorised_minor: MINOR,
      captured_minor: MINOR,
      refunded_minor: MINOR,
      voided: z.boolean(),
    }),
  ),
  // A field that is not there is not known; an empty list, or a null cancellation, says there is none.
  refunds: z
    .array(
      z.object({
        id: UUID,
        source: CODE,
        return_id: UUID.nullable(),
        destination: CODE,
        amount_minor: MINOR,
        requires_approval: z.boolean(),
        status: CODE,
        created_at: z.string(),
        allocations: z.array(Allocation),
      }),
    )
    .optional(),
  returns: z
    .array(
      z.object({
        id: UUID,
        status: CODE,
        method: CODE,
        resolution: CODE.nullable(),
        requested_at: z.string(),
        closed_at: z.string().nullable(),
        lines: z.array(z.object({ line_no: z.int(), quantity: z.int(), received_qty: z.int() })),
      }),
    )
    .optional(),
  cancellation: z.object({ status: CODE, reason_code: CODE.nullable(), refusal_code: CODE.nullable(), requested_at: z.string(), finished_at: z.string().nullable() }).nullable().optional(),
});
export type Order = z.infer<typeof Order>;

const Intent = z.object({
  id: UUID,
  status: CODE,
  currency: CURRENCY,
  amount_minor: MINOR,
  authorised_minor: MINOR,
  captured_minor: MINOR,
  refunded_minor: MINOR,
  failure_code: CODE.nullable().optional(),
});
export type Intent = z.infer<typeof Intent>;

const Movement = z.object({ id: UUID, amount_minor: MINOR, currency: CURRENCY, status: CODE, failure_code: CODE.nullable() });
const Activity = z.object({ captures: z.array(Movement).nullable(), refunds: z.array(Movement).nullable() });
export type Activity = z.infer<typeof Activity>;

/** What fulfilment made of an order: its parcels, or its pickup. The collection code is never among them. */
const Shipments = z.object({
  fulfilment_orders: z.array(
    z.object({
      id: UUID,
      method: CODE,
      status: CODE,
      shipments: z
        .array(
          z.object({
            id: UUID,
            status: CODE,
            carrier: CODE,
            service: CODE,
            tracking_number: CODE.nullable(),
            shipped_at: z.string().nullable(),
            delivered_at: z.string().nullable(),
          }),
        )
        .nullable(),
      pickup: z.object({ id: UUID, status: CODE, ready_at: z.string().nullable(), collect_by: z.string().nullable(), collected_at: z.string().nullable() }).nullable(),
    }),
  ),
});
export type Shipments = z.infer<typeof Shipments>;

const Exception = z.object({
  id: UUID,
  merchant_id: UUID,
  type: CODE,
  severity: CODE,
  status: CODE,
  amount: z.object({ amount_minor: MINOR, currency: CURRENCY }),
  opened_at: z.string(),
  closed_at: z.string().nullable(),
});
export type Exception = z.infer<typeof Exception>;

/** A text of ai's: `text` is what a person reads, `template` the same with {{c1}} where a recorded value goes. */
const TEXT = z.object({ text: z.string().max(20_000), template: z.string().max(20_000) });
/** Where a figure in a text comes from. The agent needs it to check the figure, so it is passed on. */
const CITATIONS = z
  .array(z.object({ claim_id: z.string().max(20), tool_call: z.int(), kind: z.string().max(100), record_id: z.string().max(100), field: z.string().max(100), shown: z.string().max(1_000) }))
  .max(100);
const RUN = {
  id: UUID,
  drafted_by: z.string().regex(/^ai:[0-9a-f-]{36}$/),
  /** What ai could not read. It means "not read", never "there is none", and the agent must see it. */
  missing_evidence: z.array(z.unknown()).max(100),
  /** The thread was too long: ai did not read its oldest messages. */
  older_messages_left_out: z.boolean(),
  evidence_summary: z.array(z.unknown()).max(200).optional(),
};
const assistance = <T extends z.ZodType>(result: T) =>
  z.discriminatedUnion("status", [
    z.object({ ...RUN, status: z.literal("completed"), result }),
    z.object({ ...RUN, status: z.enum(["refused", "failed"]), failure_code: CODE.nullable().optional() }),
  ]);
const ASSISTANCE = {
  classify: assistance(z.object({ category: CODE, priority: z.enum(["low", "normal", "high", "urgent"]), reason: TEXT, citations: CITATIONS })),
  summarise: assistance(z.object({ summary: TEXT, open_questions: z.array(TEXT).max(20), citations: CITATIONS })),
  draft: assistance(z.object({ body: TEXT, check_before_sending: z.array(TEXT).max(20), citations: CITATIONS })),
};
export type AssistTask = keyof typeof ASSISTANCE;
export type Assistance = z.infer<(typeof ASSISTANCE)[AssistTask]>;

export class Orders {
  constructor(private readonly d: Downstream) {}
  get(ctx: CallContext, id: string): Promise<Outcome<Order>> {
    return this.d.get(ctx, `/internal/v1/orders/${id}`, Order);
  }
}

export class Payments {
  constructor(private readonly d: Downstream) {}
  get(ctx: CallContext, id: string): Promise<Outcome<Intent>> {
    return this.d.get(ctx, `/internal/v1/payment-intents/${id}`, Intent);
  }
  activity(ctx: CallContext, id: string): Promise<Outcome<Activity>> {
    return this.d.get(ctx, `/internal/v1/payment-intents/${id}/activity`, Activity);
  }
}

export class Fulfilment {
  constructor(private readonly d: Downstream) {}
  shipments(ctx: CallContext, orderID: string): Promise<Outcome<Shipments>> {
    return this.d.get(ctx, `/internal/v1/orders/${orderID}/shipments`, Shipments);
  }
}

/** Read as the person who looks (SUP-1). They may work for several merchants, so the ticket's is checked here. */
export class Exceptions {
  constructor(private readonly d: Downstream) {}
  async get(ctx: CallContext, id: string): Promise<Outcome<Exception>> {
    const out = await this.d.get(ctx, `/v1/exceptions/${id}/summary`, Exception);
    return out.kind === "ok" && out.body.merchant_id !== ctx.merchantID ? { kind: "missing" } : out;
  }
}

/** Help with words (S8): ai reads the thread as the same person, and stores none of the text. */
export class Ai {
  constructor(private readonly d: Downstream) {}
  assist(ctx: CallContext, ticketID: string, task: AssistTask): Promise<Outcome<Assistance>> {
    return this.d.call(ctx, `/internal/v1/tickets/${ticketID}/assist`, ASSISTANCE[task] as z.ZodType<Assistance>, { task });
  }
}

export interface Services {
  orders: Orders;
  payments: Payments;
  fulfilment: Fulfilment | undefined;
  exceptions: Exceptions | undefined;
  ai: Ai | undefined;
}

export function services(cfg: Pick<Config, "orders" | "payments" | "fulfilment" | "exceptions" | "ai" | "callTimeoutMs" | "aiTimeoutMs">): Services {
  const d = (name: string, dep: Dependency) => new Downstream(name, dep, cfg.callTimeoutMs);
  return {
    orders: new Orders(d("orders", cfg.orders)),
    payments: new Payments(d("payments", cfg.payments)),
    fulfilment: cfg.fulfilment === undefined ? undefined : new Fulfilment(d("fulfilment", cfg.fulfilment)),
    exceptions: cfg.exceptions === undefined ? undefined : new Exceptions(new Downstream("exceptions", cfg.exceptions, cfg.callTimeoutMs, "person")),
    ai: cfg.ai === undefined ? undefined : new Ai(new Downstream("ai", cfg.ai, cfg.aiTimeoutMs)),
  };
}
