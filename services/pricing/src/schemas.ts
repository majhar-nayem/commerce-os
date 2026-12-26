// Request bodies. Strict objects (unknown fields are refused), amounts as strings of minor units
// (M2.3), rates and percentages as exact decimal strings (M9.1), instants as RFC 3339 with offset.
import { z } from "zod";
import { ConditionsSchema, MINOR } from "./engine/conditions.js";
import { MAX_LINES, MAX_QUANTITY } from "./engine/index.js";

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be a lowercase UUID");
const CURRENCY = z.string().regex(/^[A-Z]{3}$/, "must be an ISO 4217 code");
const COUNTRY = z.string().regex(/^[A-Z]{2}$/, "must be an ISO 3166-1 alpha-2 code");
const SUBDIVISION = z.string().regex(/^([A-Z0-9]{1,3})?$/, "must be an ISO 3166-2 suffix, or empty for the whole country");
// Text Postgres can store: no NUL (22021) and no lone surrogates.
const NAME = z.string().trim().min(1).max(120).refine((v) => !v.includes("\u0000") && v.isWellFormed(), "must be text without NUL or broken characters");
const INSTANT = z.iso.datetime({ offset: true });
const POSITIVE = MINOR.refine((s) => s !== "0", "must be positive");
const TAX_CLASS = z.string().regex(/^[a-z_]{2,40}$/, "must be 2 to 40 lowercase letters or underscores");
const PRIORITY = z.int().min(-1000).max(1000);

const windowed = {
  /** Left out: from now, by the service's clock rather than the caller's. */
  valid_from: INSTANT.optional(),
  valid_until: INSTANT.nullable().optional(),
};

const distinct = <T>(rows: T[], key: (r: T) => string) => new Set(rows.map(key)).size === rows.length;

export const CreatePriceList = z.strictObject({
  name: NAME,
  currency: CURRENCY,
  prices_include_tax: z.boolean(),
  priority: PRIORITY.default(0),
});
export type CreatePriceList = z.infer<typeof CreatePriceList>;

export const PriceRow = z
  .strictObject({ variant_id: UUID, amount_minor: MINOR, compare_at_minor: MINOR.nullable().optional() })
  .refine((p) => p.compare_at_minor === undefined || p.compare_at_minor === null || BigInt(p.compare_at_minor) > BigInt(p.amount_minor), {
    message: "compare_at_minor must be above amount_minor",
    path: ["compare_at_minor"],
  });
export const MAX_PRICES = 5000;
const PRICES = z
  .array(PriceRow)
  .max(MAX_PRICES)
  .refine((ps) => distinct(ps, (p) => p.variant_id), "each variant at most once");

export const CreatePriceListVersion = z.strictObject({ ...windowed, prices: PRICES });
export type CreatePriceListVersion = z.infer<typeof CreatePriceListVersion>;
export const SetPrices = z.strictObject({ prices: PRICES });
export type SetPrices = z.infer<typeof SetPrices>;

/** A new price for some variants, or none (null); every other price stays as it is. */
export const ChangePrices = z.strictObject({
  /** The version in force that the caller saw; null when there was none. */
  base_version_id: UUID.nullable(),
  changes: z
    .array(
      z
        .strictObject({ variant_id: UUID, amount_minor: MINOR.nullable(), compare_at_minor: MINOR.nullable().optional() })
        .refine((p) => p.compare_at_minor === undefined || p.compare_at_minor === null || (p.amount_minor !== null && BigInt(p.compare_at_minor) > BigInt(p.amount_minor)), {
          message: "compare_at_minor must be above amount_minor",
          path: ["compare_at_minor"],
        }),
    )
    .min(1)
    .max(MAX_PRICES)
    .refine((ps) => distinct(ps, (p) => p.variant_id), "each variant at most once"),
});
export type ChangePrices = z.infer<typeof ChangePrices>;

export const CurrentPrices = z.strictObject({
  product_id: UUID.optional(),
  /** Part of a SKU, in any letter case. */
  sku: z.string().trim().max(100).refine((v) => !v.includes("\u0000"), "must be text").optional(),
  /** Only variants without a price here, their product on sale or still a draft. */
  unpriced: z.literal("true").optional(),
  after: UUID.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type CurrentPrices = z.infer<typeof CurrentPrices>;

export const Publish = z.strictObject({ supersedes_version_id: UUID.optional() });
export type Publish = z.infer<typeof Publish>;

export const CreateTaxRegion = z.strictObject({
  country: COUNTRY,
  subdivision: SUBDIVISION.default(""),
  rounding_level: z.enum(["line", "order"]),
  rounding_mode: z.enum(["half_up", "half_even"]).default("half_up"),
});
export type CreateTaxRegion = z.infer<typeof CreateTaxRegion>;

export const SetRounding = z.strictObject({ rounding_level: z.enum(["line", "order"]), rounding_mode: z.enum(["half_up", "half_even"]) });
export type SetRounding = z.infer<typeof SetRounding>;

export const CreateTaxRuleVersion = z.strictObject({
  ...windowed,
  // Rates are merchant-supplied per jurisdiction [TO VERIFY]: the version records where they came from.
  source_note: z.string().trim().min(3).max(500),
  rates: z
    .array(
      z.strictObject({
        tax_class: TAX_CLASS,
        rate: z.string().regex(/^0(\.[0-9]{1,6})?$/, "must be an exact decimal in [0, 1) with at most 6 places"),
        applies_to_shipping: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(100)
    .refine((rs) => distinct(rs, (r) => r.tax_class), "each tax class at most once")
    .refine((rs) => rs.filter((r) => r.applies_to_shipping).length <= 1, "at most one rate applies to shipping"),
});
export type CreateTaxRuleVersion = z.infer<typeof CreateTaxRuleVersion>;

export const CreateShippingZone = z.strictObject({
  name: NAME,
  countries: z
    .array(COUNTRY)
    .min(1)
    .max(250)
    .refine((cs) => distinct(cs, (c) => c), "each country at most once"),
});
export type CreateShippingZone = z.infer<typeof CreateShippingZone>;

export const CreateShippingRate = z
  .strictObject({
    name: NAME,
    currency: CURRENCY,
    amount_minor: MINOR,
    min_weight_grams: z.int().min(0).max(10_000_000).default(0),
    max_weight_grams: z.int().min(1).max(10_000_000).nullable().optional(),
    free_over_minor: POSITIVE.nullable().optional(),
  })
  .refine((r) => r.max_weight_grams === undefined || r.max_weight_grams === null || r.max_weight_grams > r.min_weight_grams, {
    message: "max_weight_grams must be above min_weight_grams",
    path: ["max_weight_grams"],
  });
export type CreateShippingRate = z.infer<typeof CreateShippingRate>;

export const CreatePromotion = z.strictObject({
  name: NAME,
  stacking_class: z.enum(["exclusive", "stackable", "best_of"]),
  priority: PRIORITY.default(0),
  total_usage_limit: z.int().min(1).max(100_000_000).nullable().optional(),
  per_customer_limit: z.int().min(1).max(1_000_000).nullable().optional(),
});
export type CreatePromotion = z.infer<typeof CreatePromotion>;

export const CreatePromotionVersion = z
  .strictObject({
    ...windowed,
    kind: z.enum(["percent_off", "amount_off", "free_shipping", "buy_x_get_y"]),
    scope: z.enum(["line", "order", "shipping"]),
    percent: z
      .string()
      .regex(/^(0\.[0-9]{1,6}|1(\.0{1,6})?)$/, "must be an exact decimal in (0, 1] with at most 6 places")
      .refine((s) => /[1-9]/.test(s), "must be above zero")
      .nullable()
      .optional(),
    amount_minor: POSITIVE.nullable().optional(),
    currency: CURRENCY.nullable().optional(),
    conditions: ConditionsSchema.default({}),
  })
  .superRefine((v, ctx) => {
    const has = (x: unknown) => x !== undefined && x !== null;
    const bad = (message: string) => ctx.addIssue({ code: "custom", path: ["kind"], message });
    if (v.kind === "percent_off" && (!has(v.percent) || has(v.amount_minor))) bad("percent_off takes a percent and no amount");
    if (v.kind === "amount_off" && (!has(v.amount_minor) || !has(v.currency) || has(v.percent))) bad("amount_off takes amount_minor and currency, no percent");
    if ((v.kind === "free_shipping" || v.kind === "buy_x_get_y") && (has(v.percent) || has(v.amount_minor))) bad(`${v.kind} takes no percent or amount`);
    if (v.kind === "free_shipping" && v.scope !== "shipping") bad("free_shipping has scope shipping");
    if (v.kind === "buy_x_get_y" && (v.scope !== "line" || v.conditions.buy_quantity === undefined)) bad("buy_x_get_y has scope line and needs buy_quantity and get_quantity");
    if (v.kind !== "buy_x_get_y" && v.conditions.buy_quantity !== undefined) bad("buy_quantity and get_quantity belong to buy_x_get_y");
  });
export type CreatePromotionVersion = z.infer<typeof CreatePromotionVersion>;

export const CreateCode = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_-]{3,40}$/, "must be 3 to 40 letters, digits, - or _"),
  single_use: z.boolean().default(false),
});
export type CreateCode = z.infer<typeof CreateCode>;

export const CreateGiftCard = z.strictObject({
  currency: CURRENCY,
  amount_minor: POSITIVE,
  expires_at: INSTANT.nullable().optional(),
});
export type CreateGiftCard = z.infer<typeof CreateGiftCard>;

const LINES = z
  .array(
    z.strictObject({
      line_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be 1 to 64 letters, digits, - or _"),
      variant_id: UUID,
      quantity: z.int().min(1).max(MAX_QUANTITY),
    }),
  )
  .min(1)
  .max(MAX_LINES)
  .refine((ls) => distinct(ls, (l) => l.line_id), "line ids must be distinct");

const QUOTE_FIELDS = {
  merchant_id: UUID,
  currency: CURRENCY,
  customer_id: UUID.nullable().optional(),
  lines: LINES,
  codes: z.array(z.string().trim().min(1).max(64)).max(10).default([]),
  ship_to: z.strictObject({ country: COUNTRY, subdivision: SUBDIVISION.default("") }).nullable().optional(),
  shipping_rate_id: UUID.nullable().optional(),
};

/** A shopper's display quote: informational, not stored (INV-P-1). */
export const DisplayQuote = z.strictObject(QUOTE_FIELDS);
export type DisplayQuote = z.infer<typeof DisplayQuote>;

/** Checkout's binding quote: stored, frozen and cited by the order. */
export const BindingQuote = z.strictObject({ ...QUOTE_FIELDS, checkout_id: UUID });
export type BindingQuote = z.infer<typeof BindingQuote>;

export const Reserve = z.strictObject({
  quote_id: UUID,
  gift_cards: z
    .array(z.strictObject({ code: z.string().min(4).max(64), amount_minor: POSITIVE }))
    .max(5)
    .default([]),
});
export type Reserve = z.infer<typeof Reserve>;

export const Redeem = z.strictObject({ order_id: UUID });
export type Redeem = z.infer<typeof Redeem>;

export const IssueStoreCredit = z.strictObject({
  customer_id: UUID,
  currency: CURRENCY,
  amount_minor: POSITIVE,
  source_kind: z.enum(["order", "refund", "support"]),
  source_id: z.string().regex(/^[\x21-\x7e]{1,200}$/),
});
export type IssueStoreCredit = z.infer<typeof IssueStoreCredit>;

export const RefundCredit = z.strictObject({
  amount_minor: POSITIVE,
  refund_id: z.string().regex(/^[\x21-\x7e]{1,200}$/),
  order_id: UUID,
});
export type RefundCredit = z.infer<typeof RefundCredit>;

export const CodePage = z.strictObject({ after: z.string().min(1).max(64).optional() });
export type CodePage = z.infer<typeof CodePage>;

export const ShippingOptions = z.strictObject({
  country: COUNTRY,
  currency: CURRENCY,
  weight_grams: z.coerce.number().int().min(0).max(100_000_000).default(0),
});
export type ShippingOptions = z.infer<typeof ShippingOptions>;
