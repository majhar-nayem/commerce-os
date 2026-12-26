// What callers may send. Unknown fields are refused, amounts are decimal strings of minor units (M2.3).
import { z } from "zod";
import { toJSON, UUID_RE } from "./model.js";

const UUID = z.string().regex(UUID_RE, "must be a lowercase UUID");
const CURRENCY = z.string().regex(/^[A-Z]{3}$/, "must be an ISO 4217 code");
const AMOUNT = z
  .string()
  .regex(/^[1-9][0-9]{0,17}$/, "must be a positive decimal string of minor units")
  .transform((s) => BigInt(s));
/** Free text without control characters. */
const TEXT = (max: number) =>
  z
    .string()
    .trim()
    .min(3)
    .max(max)
    // biome-ignore lint: control characters are what is being refused
    .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/, "must not hold control characters");
const REASON_CODE = z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/, "must be a lower_case code of at most 64 characters");
const LINE_NO = z.int().min(1).max(1000);
const QTY = z.int().min(1).max(999);
const eachOnce = (ls: { line_no: number }[]) => new Set(ls.map((l) => l.line_no)).size === ls.length;

const MAX_CONTACT = 8_192;

/** PlaceOrder, from checkout. A provider tender comes from one payment; gift cards are stored value. */
export const PlaceOrder = z
  .strictObject({
    checkout_id: UUID,
    merchant_id: UUID,
    customer_id: UUID.nullable(),
    currency: CURRENCY,
    quote_id: UUID,
    quote_hash: z.string().regex(/^[0-9a-f]{64}$/),
    quote_total_minor: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,17})$/)
      .transform((s) => BigInt(s)),
    tenders: z
      .array(
        z.discriminatedUnion("kind", [
          z.strictObject({ kind: z.literal("provider"), payment_intent_id: UUID, amount_minor: AMOUNT }),
          z.strictObject({ kind: z.literal("stored_value"), account_id: UUID, amount_minor: AMOUNT }),
        ]),
      )
      .max(11),
    reservation_id: UUID,
    fulfilment_method: z.enum(["ship", "pickup"]).optional(),
    // Checkout validated it; orders seals it whole and hands it on, so it only checks what it relies on.
    contact: z.looseObject({ email: z.string().min(3).max(254), name: z.string().min(1).max(200) }).refine((c) => toJSON(c).length <= MAX_CONTACT, "too large"),
  })
  .refine((b) => b.tenders.filter((t) => t.kind === "provider").length <= 1, "at most one provider tender")
  .refine((b) => {
    const accounts = b.tenders.flatMap((t) => (t.kind === "stored_value" ? [t.account_id] : []));
    return new Set(accounts).size === accounts.length;
  }, "each stored-value account at most once")
  .refine((b) => b.tenders.reduce((a, t) => a + t.amount_minor, 0n) === b.quote_total_minor, "the tenders must add up to the quote's total (INV-O-1)");
export type PlaceOrder = z.infer<typeof PlaceOrder>;

export const Shipment = z
  .strictObject({
    shipment_id: UUID,
    lines: z.array(z.strictObject({ line_no: LINE_NO, quantity: QTY })).min(1).max(200),
  })
  .refine((b) => eachOnce(b.lines), "each line at most once");
export type Shipment = z.infer<typeof Shipment>;

export const Cancel = z.strictObject({ reason_code: REASON_CODE.default("customer_request") });
export type Cancel = z.infer<typeof Cancel>;

export const CreateReturn = z
  .strictObject({
    lines: z.array(z.strictObject({ line_no: LINE_NO, quantity: QTY })).min(1).max(200),
    method: z.enum(["ship_back", "drop_off"]),
    reason: TEXT(500),
  })
  .refine((b) => eachOnce(b.lines), "each line at most once");
export type CreateReturn = z.infer<typeof CreateReturn>;

export const Reject = z.strictObject({ reason: TEXT(500) });
export type Reject = z.infer<typeof Reject>;

export const Receive = z
  .strictObject({ lines: z.array(z.strictObject({ line_no: LINE_NO, quantity: z.int().min(0).max(999) })).min(1).max(200) })
  .refine((b) => eachOnce(b.lines), "each line at most once")
  .refine((b) => b.lines.some((l) => l.quantity > 0), "at least one unit must have arrived");
export type Receive = z.infer<typeof Receive>;

export const Inspect = z
  .strictObject({ lines: z.array(z.strictObject({ line_no: LINE_NO, restock: z.boolean() })).min(1).max(200) })
  .refine((b) => eachOnce(b.lines), "each line at most once");
export type Inspect = z.infer<typeof Inspect>;

export const Settle = z.strictObject({
  resolution: z.enum(["refund", "store_credit", "exchange"]),
  /** Less than what the returned units cost, down to 0, when a person decides so; the full amount by default. */
  amount_minor: AMOUNT.or(z.literal("0").transform(() => 0n)).optional(),
});
export type Settle = z.infer<typeof Settle>;

export const RequestRefund = z.strictObject({
  amount_minor: AMOUNT,
  currency: CURRENCY,
  goodwill: z.boolean().default(false),
  reason: TEXT(500),
});
export type RequestRefund = z.infer<typeof RequestRefund>;

export const Page = z.strictObject({
  after: UUID.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type Page = z.infer<typeof Page>;

export const ListOrders = z.strictObject({
  after: UUID.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  status: z.enum(["placed", "cancellation_pending", "cancelled", "completed"]).optional(),
});
export type ListOrders = z.infer<typeof ListOrders>;

/** Staff also look one up by the number the shopper reads out. */
export const FindOrders = ListOrders.extend({ order_number: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{4,32}$/, "must be an order number").optional() });
export type FindOrders = z.infer<typeof FindOrders>;
