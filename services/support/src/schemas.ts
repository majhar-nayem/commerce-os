// What callers may send. Unknown fields are refused, amounts are decimal strings of minor units (M2.3).
import { z } from "zod";
import { UUID_RE } from "./model.js";
import { holdsCardNumber } from "./redactor.js";

const UUID = z.string().regex(UUID_RE, "must be a lowercase UUID");
const AMOUNT = z
  .string()
  .regex(/^[1-9][0-9]{0,17}$/, "must be a positive decimal string of minor units")
  .transform((s) => BigInt(s));
const VERSION = z
  .string()
  .regex(/^[1-9][0-9]{0,17}$/, "must be the version you read, as a string")
  .transform((s) => BigInt(s));
/** Free text without control characters, whatever its script. */
const TEXT = (max: number, min = 1) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    // biome-ignore lint: control characters are what is being refused
    .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/, "must not hold control characters");
const EMAIL = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@<>"',;()]{1,64}@[^\s@<>"',;()]{1,180}\.[^\s@<>"',;().]{2,24}$/, "must be an email address");
const LOCALE = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, "must be a language such as bn or en-GB");
/** Tags and codes travel in events and the audit trail, so nobody may write a card number into one. */
const noCard = (s: string) => !holdsCardNumber(s);
const TAG = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "a tag is lower-case letters, digits, - and _").refine(noCard, "looks like a card number");
const TEAM = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "a team is lower-case letters, digits, - and _");
const PRIORITY = z.enum(["low", "normal", "high", "urgent"]);
const CHANNEL = z.enum(["email", "chat", "web_form", "phone", "api"]);
const STATUS = z.enum(["open", "pending", "on_hold", "solved"]);
const REASON_CODE = z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/, "must be a lower_case code of at most 64 characters").refine(noCard, "looks like a card number");
const LIMIT = z.coerce.number().int().min(1).max(100).default(50);
const NAME = TEXT(100);
/** The scope of a setting: one merchant, or null for every merchant of the tenant. */
const SCOPE = UUID.nullable();

const SUBJECT = TEXT(300);
const BODY = TEXT(50_000);

// ---------------------------------------------------------------------------- the storefront

export const ShopperTicket = z.strictObject({
  merchant_id: UUID,
  /** Needed from a guest. A signed-in customer gets answers by email only when they give one. */
  email: EMAIL.optional(),
  subject: SUBJECT,
  body: BODY,
  order_id: UUID.optional(),
  language: LOCALE.optional(),
});
export type ShopperTicket = z.infer<typeof ShopperTicket>;
export const ShopperMessage = z.strictObject({ body: BODY });
export type ShopperMessage = z.infer<typeof ShopperMessage>;
const CSAT = { score: z.int().min(1).max(5), comment: TEXT(2_000).optional() };
export const Csat = z.strictObject(CSAT);
export type Csat = z.infer<typeof Csat>;
export const CsatByToken = z.strictObject({ token: z.string().max(100), ...CSAT });
export type CsatByToken = z.infer<typeof CsatByToken>;
export const ArticleSearch = z.strictObject({ merchant_id: UUID, locale: LOCALE, q: TEXT(200).optional(), limit: LIMIT });
export type ArticleSearch = z.infer<typeof ArticleSearch>;
export const ArticleRead = z.strictObject({ merchant_id: UUID, locale: LOCALE });
export type ArticleRead = z.infer<typeof ArticleRead>;

// ---------------------------------------------------------------------------- tickets

export const Page = z.strictObject({ after: UUID.optional(), limit: LIMIT });
export type Page = z.infer<typeof Page>;

export const StaffTicket = z
  .strictObject({
    customer_id: UUID.optional(),
    email: EMAIL.optional(),
    subject: SUBJECT,
    body: BODY,
    priority: PRIORITY.default("normal"),
    tags: z.array(TAG).max(20).default([]),
    language: LOCALE.optional(),
    order_id: UUID.optional(),
  })
  .refine((b) => b.customer_id !== undefined || b.email !== undefined, "say who is asking: customer_id or email");
export type StaffTicket = z.infer<typeof StaffTicket>;

export const ListTickets = z.strictObject({
  after: UUID.optional(),
  limit: LIMIT,
  /** Or "unfinished": every one that still needs somebody. */
  status: z.enum(["unfinished", "new", "open", "pending", "on_hold", "solved", "closed", "merged"]).optional(),
  priority: PRIORITY.optional(),
  team: TEAM.optional(),
  tag: TAG.optional(),
  /** A user, or "none" for what nobody has taken. */
  assignee: UUID.or(z.literal("none")).optional(),
});
export type ListTickets = z.infer<typeof ListTickets>;

/** By POST, since an address in a URL ends up in access logs. */
export const FindTickets = z
  .strictObject({
    email: EMAIL.optional(),
    number: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    customer_id: UUID.optional(),
    order_number: TEXT(100).optional(),
  })
  .refine((b) => Object.values(b).filter((v) => v !== undefined).length === 1, "search by exactly one of email, number, customer_id and order_number");
export type FindTickets = z.infer<typeof FindTickets>;

export const Triage = z.strictObject({
  version: VERSION.optional(),
  priority: PRIORITY.optional(),
  add_tags: z.array(TAG).max(20).optional(),
  remove_tags: z.array(TAG).max(20).optional(),
  language: LOCALE.nullable().optional(),
});
export type Triage = z.infer<typeof Triage>;

/** What ai is asked to do with a ticket (S8). */
export const Assist = z.strictObject({ task: z.enum(["classify", "summarise", "draft"]) });
export type Assist = z.infer<typeof Assist>;

export const SetStatus = z.strictObject({ version: VERSION.optional(), status: STATUS });
export type SetStatus = z.infer<typeof SetStatus>;

export const Assign = z
  .strictObject({ version: VERSION.optional(), user_id: UUID.nullable().optional(), team: TEAM.optional() })
  .refine((b) => (b.user_id === undefined) !== (b.team === undefined), "give user_id (or null for nobody) or team");
export type Assign = z.infer<typeof Assign>;

const DRAFTED_BY = z.string().regex(/^(ai|user):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "must be ai:<uuid> or user:<uuid>");
export const StaffMessage = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply"), body: BODY, drafted_by: DRAFTED_BY.optional(), status: STATUS.optional() }),
  z.strictObject({ kind: z.literal("note"), body: BODY, drafted_by: DRAFTED_BY.optional(), supersedes_id: UUID.optional() }),
]);
export type StaffMessage = z.infer<typeof StaffMessage>;

export const LinkRef = z.strictObject({ kind: z.enum(["order", "payment_intent", "order_refund", "return", "shipment", "exception"]), ref_id: UUID });
export type LinkRef = z.infer<typeof LinkRef>;

export const Merge = z.strictObject({ version: VERSION.optional(), into: UUID });
export type Merge = z.infer<typeof Merge>;

const LINE = z.strictObject({ line_no: z.int().min(1).max(1000), quantity: z.int().min(1).max(999) });
export const ActionRequest = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("refund"),
    order_id: UUID,
    amount_minor: AMOUNT,
    currency: z.string().regex(/^[A-Z]{3}$/, "must be an ISO 4217 code"),
    goodwill: z.boolean().default(false),
    reason_code: REASON_CODE,
  }),
  z.strictObject({
    kind: z.literal("return"),
    order_id: UUID,
    lines: z
      .array(LINE)
      .min(1)
      .max(200)
      .refine((ls) => new Set(ls.map((l) => l.line_no)).size === ls.length, "each line at most once"),
    method: z.enum(["ship_back", "drop_off"]),
    reason_code: REASON_CODE,
  }),
  z.strictObject({ kind: z.literal("cancel"), order_id: UUID, reason_code: REASON_CODE.default("customer_request") }),
]);
export type ActionRequest = z.infer<typeof ActionRequest>;

// ---------------------------------------------------------------------------- settings

export const ForMerchant = z.strictObject({ merchant_id: UUID });
export type ForMerchant = z.infer<typeof ForMerchant>;

const DATE = z.string().refine((s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s), "must be a date, YYYY-MM-DD");
const CLOCK = z.string().regex(/^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/, "must be a time, HH:MM up to 24:00");
export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const BusinessHours = z.strictObject({
  merchant_id: SCOPE,
  name: NAME,
  /** An IANA time zone, such as Asia/Dhaka. */
  timezone: z.string().max(64),
  /** Opening times in that zone; a shift past midnight is two entries. */
  week: z
    .array(z.strictObject({ day: z.enum(DAYS), from: CLOCK, to: CLOCK }).refine((s) => s.from < s.to, "from must be before to"))
    .min(1)
    .max(50),
  holidays: z.array(DATE).max(400).default([]),
});
export type BusinessHours = z.infer<typeof BusinessHours>;

const MINUTES = z.int().min(1).max(525_600);
export const SlaPolicy = z.strictObject({
  merchant_id: SCOPE,
  name: NAME,
  /** Null: the clocks never stop. */
  business_hours_id: UUID.nullable(),
  reopen_window_hours: z.int().min(0).max(2160).default(168),
  auto_solve_pending_days: z.int().min(1).max(90).default(7),
  pause_on_pending: z.boolean().default(true),
  pause_on_hold: z.boolean().default(true),
  warn_percent: z.int().min(1).max(99).default(80),
  active: z.boolean().default(true),
  targets: z
    .array(
      z
        .strictObject({ priority: PRIORITY, channel: CHANNEL, first_response_minutes: MINUTES, next_response_minutes: MINUTES, resolution_minutes: MINUTES })
        .refine((t) => t.first_response_minutes <= t.resolution_minutes && t.next_response_minutes <= t.resolution_minutes, "a response target cannot exceed the resolution target"),
    )
    .min(1)
    .max(20)
    .refine((ts) => new Set(ts.map((t) => `${t.priority}/${t.channel}`)).size === ts.length, "one target per priority and channel"),
});
export type SlaPolicy = z.infer<typeof SlaPolicy>;

const some = <T extends z.ZodType>(v: T) => z.array(v).min(1).max(20).optional();
export const RoutingRule = z
  .strictObject({
    merchant_id: SCOPE,
    position: z.int().min(1).max(10_000),
    name: NAME,
    conditions: z.strictObject({ channel: some(CHANNEL), tags: some(TAG), language: some(LOCALE), priority: some(PRIORITY) }).default({}),
    strategy: z.enum(["direct", "round_robin", "least_loaded"]),
    target_team: TEAM.nullable().default(null),
    target_user_id: UUID.nullable().default(null),
    active: z.boolean().default(true),
  })
  .refine((r) => (r.strategy === "direct" ? r.target_user_id !== null && r.target_team === null : r.target_team !== null && r.target_user_id === null), "direct needs target_user_id; the other strategies need target_team");
export type RoutingRule = z.infer<typeof RoutingRule>;

export const TeamMember = z.strictObject({ merchant_id: UUID, team: TEAM, user_id: UUID, active: z.boolean().default(true) });
export type TeamMember = z.infer<typeof TeamMember>;

/** What a macro does to the ticket. Money and goods are not here (SUP-2). */
export const MacroAction = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("set_status"), status: STATUS }),
  z.strictObject({ type: z.literal("set_priority"), priority: PRIORITY }),
  z.strictObject({ type: z.literal("add_tag"), tag: TAG }),
  z.strictObject({ type: z.literal("remove_tag"), tag: TAG }),
  z.strictObject({ type: z.literal("assign"), user_id: UUID.or(z.literal("me")) }),
]);
export type MacroAction = z.infer<typeof MacroAction>;
export const MACRO_VARIABLES = ["ticket.number", "order.number"] as const;
export const Macro = z.strictObject({
  merchant_id: SCOPE,
  name: NAME,
  /** May hold {{ticket.number}} and {{order.number}}. */
  body_template: TEXT(20_000).refine((s) => [...s.matchAll(/\{\{([^}]*)\}\}/g)].every((m) => (MACRO_VARIABLES as readonly string[]).includes((m[1] ?? "").trim())), `may only use ${MACRO_VARIABLES.join(" and ")}`),
  actions: z.array(MacroAction).max(20).default([]),
  active: z.boolean().default(true),
});
export type Macro = z.infer<typeof Macro>;

export const Mailbox = z.strictObject({
  merchant_id: UUID,
  name: NAME,
  /** The start of the address; support adds the random part. */
  label: z.string().regex(/^[a-z0-9]{2,8}$/, "must be 2 to 8 lower-case letters or digits"),
});
export type Mailbox = z.infer<typeof Mailbox>;
export const Active = z.strictObject({ active: z.boolean() });
export type Active = z.infer<typeof Active>;

const ARTICLE_TEXT = { title: TEXT(300), body: TEXT(100_000) };
export const ArticleText = z.strictObject(ARTICLE_TEXT);
export type ArticleText = z.infer<typeof ArticleText>;
export const NewArticle = z.strictObject({
  merchant_id: SCOPE,
  locale: LOCALE,
  slug: z.string().max(200).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "must be lower-case words joined by -"),
  category: NAME,
  ...ARTICLE_TEXT,
});
export type NewArticle = z.infer<typeof NewArticle>;
export const Publish = z.strictObject({ version: z.int().min(1).max(1_000_000) });
export type Publish = z.infer<typeof Publish>;
