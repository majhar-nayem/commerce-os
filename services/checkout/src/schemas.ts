// Request bodies, validated before anything happens. Strict: an unknown field is a mistake, not
// something to ignore, so a client that thinks it set something learns that it did not.
import { z } from "zod";
import { MAX_LINES, MAX_QTY } from "./carts/port.js";

export const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a lowercase UUID");
const CURRENCY = z.string().regex(/^[A-Z]{3}$/, "must be an ISO 4217 code");
const COUNTRY = z.string().regex(/^[A-Z]{2}$/, "must be an ISO 3166-1 alpha-2 code");
const SUBDIVISION = z.string().regex(/^[A-Z0-9]{1,3}$/, "must be the ISO 3166-2 suffix, e.g. NSW");
/** Positive minor units as a decimal string (M2.3), at most 18 digits. */
const POSITIVE = z
  .string()
  .regex(/^[1-9][0-9]{0,17}$/, "must be a positive whole number of minor units, as a string")
  .transform((s) => BigInt(s));
const TEXT = (max: number) => z.string().trim().min(1).max(max);

export const CreateCart = z.strictObject({ merchant_id: UUID, currency: CURRENCY });
export type CreateCart = z.infer<typeof CreateCart>;

export const ChangeLine = z.strictObject({
  variant_id: UUID,
  delta: z
    .int()
    .min(-MAX_QTY)
    .max(MAX_QTY)
    .refine((d) => d !== 0, "must not be 0"),
  expected_version: z.int().min(0).optional(),
});
export type ChangeLine = z.infer<typeof ChangeLine>;

const Address = z.strictObject({
  line1: TEXT(200),
  line2: z.string().trim().max(200).default(""),
  city: TEXT(100),
  region: z.string().trim().max(100).default(""),
  postal_code: z.string().trim().max(20).default(""),
  country: COUNTRY,
});

export const Contact = z.strictObject({
  email: z.email().max(254),
  name: TEXT(200),
  phone: z
    .string()
    .regex(/^\+?[0-9 ()-]{6,24}$/)
    .optional(),
  address: Address.optional(),
});
export type Contact = z.infer<typeof Contact>;

export const StartCheckout = z
  .strictObject({
    cart_id: UUID,
    cart_version: z.int().min(1),
    contact: Contact,
    ship_to: z.strictObject({ country: COUNTRY, subdivision: SUBDIVISION.or(z.literal("")).default("") }).optional(),
    shipping_rate_id: UUID.optional(),
    /** Delivery or collection. Without it, ship_to means delivery, and no ship_to leaves it unsaid. */
    fulfilment_method: z.enum(["ship", "pickup"]).optional(),
    codes: z.array(z.string().trim().min(1).max(64)).max(10).default([]),
    gift_cards: z
      .array(z.strictObject({ code: z.string().min(4).max(64), amount_minor: POSITIVE }))
      .max(5)
      .default([]),
  })
  .refine((b) => b.fulfilment_method === undefined || (b.fulfilment_method === "ship") === (b.ship_to !== undefined), "ship needs ship_to, and pickup must not have it")
  .refine((b) => b.shipping_rate_id === undefined || b.ship_to !== undefined, "shipping_rate_id needs ship_to")
  .refine((b) => b.ship_to === undefined || b.contact.address !== undefined, "shipping needs contact.address")
  .refine((b) => new Set(b.gift_cards.map((g) => g.code)).size === b.gift_cards.length, "each gift card at most once");
export type StartCheckout = z.infer<typeof StartCheckout>;

/** The shopper accepts this quote (WF-14 A4): paying for any other is refused. */
export const Pay = z.strictObject({ quote_id: UUID });
export type Pay = z.infer<typeof Pay>;

export const LIMITS = { maxLines: MAX_LINES, maxQty: MAX_QTY };
