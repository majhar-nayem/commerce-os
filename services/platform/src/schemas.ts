// Request bodies. Strict: unknown fields are errors and nothing is coerced. Minor-unit amounts are
// JSON integers within the safe range or decimal strings, so a large amount never passes through a
// float.
import { z } from "zod";

const uuid = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/).transform((s) => s.toLowerCase());
const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const minor = z
  .union([z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), z.string().regex(/^(0|[1-9][0-9]{0,17})$/)])
  .transform((v) => BigInt(v));
const text = (max: number) => z.string().trim().min(1).max(max);
const currency = z.string().regex(/^[A-Z]{3}$/);
/** ASCII letters only: full Unicode lower-casing maps look-alikes (U+212A KELVIN SIGN) onto "k". */
export const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const email = z.string().trim().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).transform(asciiLower);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
const shopURL = z
  .string()
  .max(100)
  .regex(/^(https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?|http:\/\/localhost)(:[0-9]{1,5})?$/, "must be an https origin, like https://shop.example.com");
const role = z.string().regex(/^[a-z_]{3,40}$/);

export const CreateTenant = z.strictObject({
  slug,
  name: text(200),
  admin_email: email,
  admin_display_name: text(200).optional(),
});
export type CreateTenant = z.infer<typeof CreateTenant>;

export const UpdateTenant = z.strictObject({
  version,
  tolerance_ceiling_abs_minor: minor.optional(),
  tolerance_ceiling_bps: z.number().int().min(0).max(10_000).optional(),
  require_rule_approval: z.boolean().optional(),
  financial_retention_years: z.number().int().min(1).max(100).optional(),
});
export type UpdateTenant = z.infer<typeof UpdateTenant>;

export const CreateMerchant = z.strictObject({
  name: text(200),
  timezone: z.string().max(64),
  reporting_currency: currency,
  approval_threshold_minor: minor.default(0n),
  review_variance_threshold_minor: minor.default(0n),
  shop_handle: slug.optional(),
  shop_url: shopURL.optional(),
});
export type CreateMerchant = z.infer<typeof CreateMerchant>;

export const UpdateMerchant = z.strictObject({
  version,
  name: text(200).optional(),
  timezone: z.string().max(64).optional(),
  approval_threshold_minor: minor.optional(),
  review_variance_threshold_minor: minor.optional(),
  status: z.enum(["active", "suspended", "archived"]).optional(),
  /** The merchant's public shop, by name; null closes it. */
  shop_handle: slug.nullable().optional(),
  /** Where that shop is on the web, as an origin: emailed links go there. Null: no letters are sent. */
  shop_url: shopURL.nullable().optional(),
});
export type UpdateMerchant = z.infer<typeof UpdateMerchant>;

export const CreateAccount = z.strictObject({
  provider: z.string().regex(/^[a-z0-9_]{2,40}$/),
  account_kind: z.enum(["psp", "wallet", "bank", "order_source"]),
  external_account_id: text(200),
  display_name: text(200),
  currency: currency.optional(),
  settlement_tz: z.string().max(64).optional(),
});
export type CreateAccount = z.infer<typeof CreateAccount>;

export const VersionOnly = z.strictObject({ version });
export type VersionOnly = z.infer<typeof VersionOnly>;

export const InviteUser = z.strictObject({ email, display_name: text(200) });
export type InviteUser = z.infer<typeof InviteUser>;

export const Grant = z.strictObject({
  principal_type: z.enum(["user", "api_key"]),
  principal_id: uuid,
  role,
  merchant_id: uuid.optional(),
});
export type Grant = z.infer<typeof Grant>;

export const CreateApiKey = z.strictObject({
  name: text(100),
  roles: z.array(z.strictObject({ role, merchant_id: uuid.optional() })).min(1).max(10),
  /** At most a year ahead; none means it never expires (an explicit choice, shown in the console). */
  expires_at: z.iso.datetime({ offset: true }).optional(),
});
export type CreateApiKey = z.infer<typeof CreateApiKey>;

export const AcceptInvitation = z.strictObject({ token: z.string().regex(/^inv_[A-Za-z0-9_-]{43}$/) });
export type AcceptInvitation = z.infer<typeof AcceptInvitation>;
