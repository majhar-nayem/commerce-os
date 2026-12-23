// Quotes (M9.2–M9.4). The service resolves every rule in force at one instant (price list version,
// promotions, codes, tax rule version, shipping rate) into the engine's inputs, prices them, and,
// for checkout, stores the quote with its inputs, explanation and hash. A stored quote is never
// updated (INV-P-1): checkout re-quotes instead, and the order cites the quote it was placed on.
// Re-pricing the stored inputs reproduces the hash (INV-P-2), which is how reserve and verify know
// the stored numbers are the engine's.
import { type Tx } from "@commerceos/runtime";
import { EngineError, ENGINE_VERSION, price, type CodeInput, type PromotionInput, type Quote, type QuoteInputs, type ShippingInput, type TaxInput } from "./engine/index.js";
import type { Json } from "./engine/canonical.js";
import { ApiError, conflict, notFound, toJSON, unprocessable } from "./model.js";
import { trimRate } from "./rules.js";
import type * as S from "./schemas.js";

export interface QuoteRequest extends S.DisplayQuote {
  checkout_id?: string;
}

async function checkMerchant(tx: Tx, merchantID: string): Promise<void> {
  const res = await tx.query<{ status: string }>(`SELECT status FROM replica_merchants WHERE id = $1::uuid`, [merchantID]);
  const status = res.rows[0]?.status;
  if (status === undefined) {
    throw notFound("merchant");
  }
  if (status !== "active") {
    throw new ApiError(409, "merchant_inactive", `the merchant is ${status} and is not selling`);
  }
}

interface VariantRow {
  id: string;
  tax_class: string;
  weight_grams: number | null;
}

/** Variants on sale: active, of a published product, of this merchant (catalog replica). */
async function variants(tx: Tx, merchantID: string, ids: string[]): Promise<Map<string, VariantRow>> {
  const res = await tx.query<VariantRow>(
    `SELECT v.id::text, v.tax_class, v.weight_grams FROM catalog_variants v
       JOIN catalog_products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
      WHERE v.id = ANY ($1::uuid[]) AND v.merchant_id = $2::uuid AND v.status = 'active' AND p.status = 'published'`,
    [ids, merchantID],
  );
  const found = new Map(res.rows.map((r) => [r.id, r]));
  const missing = [...new Set(ids)].filter((i) => !found.has(i));
  if (missing.length > 0) {
    throw unprocessable("variant_unavailable", "these variants are not on sale", { variant_ids: missing });
  }
  return found;
}

/** The highest-priority list for everyone in the currency with a published version in force. */
async function priceList(tx: Tx, merchantID: string, currency: string, asOf: Date) {
  const res = await tx.query<{ price_list_id: string; version_id: string; prices_include_tax: boolean }>(
    `SELECT l.id::text AS price_list_id, v.id::text AS version_id, l.prices_include_tax
       FROM price_lists l JOIN price_list_versions v ON v.tenant_id = l.tenant_id AND v.price_list_id = l.id
      WHERE l.merchant_id = $1::uuid AND l.currency = $2 AND l.customer_group_id IS NULL
        AND v.status = 'published' AND v.valid_during @> $3::timestamptz
      ORDER BY l.priority DESC, l.id LIMIT 1`,
    [merchantID, currency, asOf],
  );
  if (res.rows[0] === undefined) {
    throw unprocessable("no_price_list", `the merchant has no price list in ${currency} in force`);
  }
  return res.rows[0];
}

async function prices(tx: Tx, versionID: string, ids: string[]): Promise<Map<string, bigint>> {
  const res = await tx.query<{ variant_id: string; amount_minor: bigint }>(
    `SELECT variant_id::text, amount_minor FROM prices WHERE version_id = $1::uuid AND variant_id = ANY ($2::uuid[])`,
    [versionID, ids],
  );
  const found = new Map(res.rows.map((r) => [r.variant_id, r.amount_minor]));
  const missing = [...new Set(ids)].filter((i) => !found.has(i));
  if (missing.length > 0) {
    throw unprocessable("variant_not_priced", "the price list in force has no price for these variants", { variant_ids: missing });
  }
  return found;
}

interface PromotionRow {
  promotion_id: string;
  version_id: string;
  name: string;
  stacking_class: PromotionInput["stacking_class"];
  priority: number;
  kind: PromotionInput["kind"];
  scope: PromotionInput["scope"];
  percent: string | null;
  amount_minor: bigint | null;
  currency: string | null;
  conditions: Json;
  /** Live uses that are not this checkout's own reservation, and the limits they count against. */
  others: number;
  customer_uses: number;
  total_usage_limit: number | null;
  per_customer_limit: number | null;
}

// Uses by this checkout do not count against it: re-quoting a checkout that already holds a
// promotion must still offer it.
const IN_FORCE = `
  SELECT p.id::text AS promotion_id, v.id::text AS version_id, p.name, p.stacking_class, p.priority,
         v.kind, v.scope, v.percent::text AS percent, v.amount_minor, v.currency, v.conditions,
         p.used_count - (SELECT count(*) FROM promotion_redemptions r
                          WHERE r.promotion_id = p.id AND r.checkout_id = $3::uuid AND r.status IN ('reserved', 'redeemed'))::int AS others,
         CASE WHEN $4::uuid IS NULL OR p.per_customer_limit IS NULL THEN 0
              ELSE (SELECT count(*) FROM promotion_redemptions r
                     WHERE r.promotion_id = p.id AND r.customer_id = $4::uuid AND r.checkout_id <> $3::uuid
                       AND r.status IN ('reserved', 'redeemed'))::int END AS customer_uses,
         p.total_usage_limit, p.per_customer_limit
    FROM promotions p JOIN promotion_versions v ON v.tenant_id = p.tenant_id AND v.promotion_id = p.id
   WHERE p.merchant_id = $1::uuid AND v.status = 'published' AND v.valid_during @> $2::timestamptz`;

const usedUp = (r: PromotionRow) =>
  (r.total_usage_limit !== null && r.others >= r.total_usage_limit) || (r.per_customer_limit !== null && r.customer_uses >= r.per_customer_limit);

function promotionInput(r: PromotionRow, code: { id: string; code: string } | null): PromotionInput {
  return {
    promotion_id: r.promotion_id,
    version_id: r.version_id,
    name: r.name,
    stacking_class: r.stacking_class,
    priority: r.priority,
    kind: r.kind,
    scope: r.scope,
    percent: r.percent === null ? null : trimRate(r.percent),
    amount_minor: r.amount_minor?.toString() ?? null,
    currency: r.currency,
    conditions: r.conditions,
    code_id: code?.id ?? null,
    code: code?.code ?? null,
  };
}

// A placeholder checkout id for display quotes, which belong to no checkout.
const NO_CHECKOUT = "00000000-0000-0000-0000-000000000000";

async function promotions(tx: Tx, req: QuoteRequest, asOf: Date): Promise<{ promotions: PromotionInput[]; codes: CodeInput[] }> {
  const checkout = req.checkout_id ?? NO_CHECKOUT;
  const customer = req.customer_id ?? null;
  // Automatic promotions: no codes at all. One at its limit is left out, as if it had ended.
  const auto = await tx.query<PromotionRow>(
    `${IN_FORCE} AND NOT EXISTS (SELECT 1 FROM promotion_codes c WHERE c.promotion_id = p.id) ORDER BY p.id`,
    [req.merchant_id, asOf, checkout, customer],
  );
  const out = auto.rows.filter((r) => !usedUp(r)).map((r) => promotionInput(r, null));
  const codes: CodeInput[] = [];
  const seenKeys = new Set<string>();
  const seenPromotions = new Set<string>();
  for (const entered of req.codes) {
    const key = entered.toLowerCase();
    if (seenKeys.has(key)) {
      codes.push({ code: entered, status: "duplicate", promotion_id: null });
      continue;
    }
    seenKeys.add(key);
    const c = await tx.query<{ id: string; code: string; status: string; single_use: boolean; promotion_id: string }>(
      `SELECT id::text, code::text, status, single_use, promotion_id::text FROM promotion_codes WHERE merchant_id = $1::uuid AND code_key = $2`,
      [req.merchant_id, key],
    );
    const code = c.rows[0];
    if (code === undefined) {
      codes.push({ code: entered, status: "unknown", promotion_id: null });
      continue;
    }
    const at = (status: CodeInput["status"]) => codes.push({ code: code.code, status, promotion_id: code.promotion_id });
    if (code.status !== "active") {
      at("disabled");
      continue;
    }
    if (seenPromotions.has(code.promotion_id)) {
      at("duplicate");
      continue;
    }
    const v = await tx.query<PromotionRow>(`${IN_FORCE} AND p.id = $5::uuid`, [req.merchant_id, asOf, checkout, customer, code.promotion_id]);
    const row = v.rows[0];
    if (row === undefined) {
      at("not_in_force");
      continue;
    }
    const held =
      code.single_use &&
      (
        await tx.query(
          // single_use in the predicate lets the planner use the partial index single_use_code_once.
          `SELECT 1 FROM promotion_redemptions WHERE single_use AND code_id = $1::uuid AND checkout_id <> $2::uuid AND status IN ('reserved', 'redeemed')`,
          [code.id, checkout],
        )
      ).rowCount !== 0;
    if (held || usedUp(row)) {
      at("used_up");
      continue;
    }
    seenPromotions.add(code.promotion_id);
    at("accepted");
    out.push(promotionInput(row, { id: code.id, code: code.code }));
  }
  return { promotions: out, codes };
}

/** The tax rules for the destination: the subdivision's region, else the whole country's. */
async function tax(tx: Tx, merchantID: string, shipTo: { country: string; subdivision: string }, asOf: Date): Promise<TaxInput | null> {
  const r = await tx.query<{ id: string; country: string; subdivision: string; rounding_level: "line" | "order"; rounding_mode: "half_up" | "half_even" }>(
    `SELECT id::text, country, subdivision, rounding_level, rounding_mode FROM tax_regions
      WHERE merchant_id = $1::uuid AND country = $2 AND subdivision IN ($3, '') ORDER BY subdivision DESC LIMIT 1`,
    [merchantID, shipTo.country, shipTo.subdivision],
  );
  const region = r.rows[0];
  if (region === undefined) {
    return null;
  }
  const v = await tx.query<{ id: string }>(
    `SELECT id::text FROM tax_rule_versions WHERE tax_region_id = $1::uuid AND status = 'published' AND valid_during @> $2::timestamptz`,
    [region.id, asOf],
  );
  if (v.rows[0] === undefined) {
    // The merchant set the region up but no rules are in force: quoting zero tax would invent a fact.
    throw unprocessable("no_tax_rules_in_force", `the tax region ${region.country}${region.subdivision === "" ? "" : "-" + region.subdivision} has no rules in force`);
  }
  const rates = await tx.query<{ tax_class: string; rate: string; applies_to_shipping: boolean }>(
    `SELECT tax_class, rate::text AS rate, applies_to_shipping FROM tax_rates WHERE version_id = $1::uuid ORDER BY tax_class`,
    [v.rows[0].id],
  );
  return {
    region_id: region.id,
    version_id: v.rows[0].id,
    country: region.country,
    subdivision: region.subdivision,
    rounding_level: region.rounding_level,
    rounding_mode: region.rounding_mode,
    rates: rates.rows.map((x) => ({ ...x, rate: trimRate(x.rate) })),
  };
}

async function shipping(tx: Tx, merchantID: string, rateID: string, currency: string, country: string, weight: number): Promise<ShippingInput> {
  const res = await tx.query<{ rate_id: string; zone_id: string; name: string; amount_minor: bigint; free_over_minor: bigint | null }>(
    `SELECT r.id::text AS rate_id, r.zone_id::text, r.name, r.amount_minor, r.free_over_minor
       FROM shipping_rates r JOIN shipping_zones z ON z.tenant_id = r.tenant_id AND z.id = r.zone_id
      WHERE r.id = $1::uuid AND z.merchant_id = $2::uuid AND r.retired_at IS NULL AND r.currency = $3
        AND $4::char(2) = ANY (z.countries) AND r.min_weight_grams <= $5 AND (r.max_weight_grams IS NULL OR $5 < r.max_weight_grams)`,
    [rateID, merchantID, currency, country, weight],
  );
  const r = res.rows[0];
  if (r === undefined) {
    throw unprocessable("shipping_rate_unavailable", "that shipping rate does not serve this destination, currency and weight");
  }
  return { rate_id: r.rate_id, zone_id: r.zone_id, name: r.name, amount_minor: r.amount_minor.toString(), free_over_minor: r.free_over_minor?.toString() ?? null };
}

/** Everything the engine needs, as of one instant. */
export async function resolve(tx: Tx, req: QuoteRequest, asOf: Date): Promise<QuoteInputs> {
  await checkMerchant(tx, req.merchant_id);
  const ids = req.lines.map((l) => l.variant_id);
  const vs = await variants(tx, req.merchant_id, ids);
  const list = await priceList(tx, req.merchant_id, req.currency, asOf);
  const ps = await prices(tx, list.version_id, ids);
  const promos = await promotions(tx, req, asOf);
  const shipTo = req.ship_to ?? null;
  const rateID = req.shipping_rate_id ?? null;
  if (rateID !== null && shipTo === null) {
    throw unprocessable("ship_to_required", "a shipping rate needs a destination");
  }
  const lines = req.lines.map((l) => {
    const v = vs.get(l.variant_id) as VariantRow;
    return {
      line_id: l.line_id,
      variant_id: l.variant_id,
      quantity: l.quantity,
      tax_class: v.tax_class,
      weight_grams: v.weight_grams,
      unit_price_minor: (ps.get(l.variant_id) as bigint).toString(),
    };
  });
  const weight = lines.reduce((w, l) => w + (l.weight_grams ?? 0) * l.quantity, 0);
  return {
    engine_version: ENGINE_VERSION,
    as_of: asOf.toISOString(),
    merchant_id: req.merchant_id,
    currency: req.currency,
    customer_id: req.customer_id ?? null,
    price_list: list,
    lines,
    promotions: promos.promotions,
    codes: promos.codes,
    shipping: rateID === null || shipTo === null ? null : await shipping(tx, req.merchant_id, rateID, req.currency, shipTo.country, weight),
    tax: shipTo === null ? null : await tax(tx, req.merchant_id, shipTo, asOf),
  };
}

/** Runs the engine; its refusals are the caller's problem (422), anything else is a bug. */
export function run(inputs: QuoteInputs): Quote {
  try {
    return price(inputs);
  } catch (err) {
    if (err instanceof EngineError) {
      throw unprocessable(err.code, err.message);
    }
    throw err;
  }
}

const minor = (v: bigint) => v.toString();

export function quoteView(q: Quote, inputs: QuoteInputs, stored: { id: string; checkout_id: string; expires_at: Date } | null) {
  return {
    ...(stored === null ? { binding: false } : { id: stored.id, checkout_id: stored.checkout_id, binding: true, expires_at: stored.expires_at.toISOString() }),
    merchant_id: inputs.merchant_id,
    currency: inputs.currency,
    as_of: inputs.as_of,
    engine_version: inputs.engine_version,
    tax_inclusive: q.tax_inclusive,
    lines: q.lines.map((l) => ({
      line_id: l.line_id,
      variant_id: l.variant_id,
      quantity: l.quantity,
      tax_class: l.tax_class,
      unit_price_minor: minor(l.unit_price_minor),
      subtotal_minor: minor(l.subtotal_minor),
      line_discount_minor: minor(l.line_discount_minor),
      allocated_discount_minor: minor(l.allocated_discount_minor),
      tax_minor: minor(l.tax_minor),
      total_minor: minor(l.total_minor),
    })),
    subtotal_minor: minor(q.subtotal_minor),
    discount_minor: minor(q.discount_minor),
    shipping_minor: minor(q.shipping_minor),
    shipping_discount_minor: minor(q.shipping_discount_minor),
    shipping_tax_minor: minor(q.shipping_tax_minor),
    tax_minor: minor(q.tax_minor),
    total_minor: minor(q.total_minor),
    applied: q.applied.map((a) => ({ ...a, discount_minor: minor(a.discount_minor) })),
    not_applied: q.not_applied,
    explanation: JSON.parse(toJSON(q.explanation)) as unknown,
    quote_hash: q.quote_hash.toString("hex"),
  };
}

export async function displayQuote(tx: Tx, req: S.DisplayQuote) {
  const inputs = await resolve(tx, req, new Date());
  return quoteView(run(inputs), inputs, null);
}

type NotApplied = { promotion_id: string | null; code: string | null; reason: string };
/** Any code that did not apply looks the same, in the spelling every code is echoed in. */
const redactCode = (n: NotApplied): NotApplied => (n.code !== null ? { promotion_id: null, code: n.code.toLowerCase(), reason: "code_invalid" } : n);

function isPromotionsStep(step: unknown): step is { step: "promotions"; not_applied: NotApplied[] } {
  return typeof step === "object" && step !== null && (step as { step?: unknown }).step === "promotions" && Array.isArray((step as { not_applied?: unknown }).not_applied);
}

/**
 * The storefront's display quote. The customer is the one the edge signed in, never the body's, and
 * a code that did not apply is only "invalid": why (unknown, disabled, scheduled, used up, or its
 * conditions), whose promotion it is, or a hash over the code's state would let a shopper enumerate
 * codes and watch single-use ones being spent. A display quote binds nothing, so it needs no hash.
 */
export async function shopperQuote(tx: Tx, req: S.DisplayQuote, customerID: string | null) {
  const { quote_hash: _, ...v } = await displayQuote(tx, { ...req, customer_id: customerID });
  const explanation = (v.explanation as unknown[]).map((step) => (isPromotionsStep(step) ? { ...step, not_applied: step.not_applied.map(redactCode) } : step));
  return { ...v, not_applied: v.not_applied.map(redactCode), explanation };
}

/** A binding quote for checkout: priced, stored with its lines, and returned. */
export async function bindingQuote(tx: Tx, req: S.BindingQuote, ttlMs: number) {
  const now = new Date();
  const inputs = await resolve(tx, req, now);
  const q = run(inputs);
  const res = await tx.query<{ id: string; expires_at: Date }>(
    `INSERT INTO quotes (tenant_id, merchant_id, checkout_id, currency, tax_inclusive, inputs, explanation, engine_version, quote_hash,
                         subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor, created_at, expires_at)
     VALUES (app_current_tenant(), $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     RETURNING id::text, expires_at`,
    [
      req.merchant_id,
      req.checkout_id,
      req.currency,
      q.tax_inclusive,
      toJSON(inputs),
      toJSON(q.explanation),
      inputs.engine_version,
      q.quote_hash,
      q.subtotal_minor,
      q.discount_minor,
      q.shipping_minor,
      q.shipping_tax_minor,
      q.tax_minor,
      q.total_minor,
      now,
      new Date(now.getTime() + ttlMs),
    ],
  );
  const stored = res.rows[0] as { id: string; expires_at: Date };
  await tx.query(
    `INSERT INTO quote_lines (tenant_id, quote_id, line_no, tax_inclusive, variant_id, quantity, unit_price_minor, subtotal_minor,
                              line_discount_minor, allocated_discount_minor, tax_class, tax_minor, total_minor)
     SELECT app_current_tenant(), $1::uuid, n, $2, v, q, u, s, ld, ad, c, t, tot
       FROM unnest($3::int[], $4::uuid[], $5::int[], $6::bigint[], $7::bigint[], $8::bigint[], $9::bigint[], $10::text[], $11::bigint[], $12::bigint[])
            AS x (n, v, q, u, s, ld, ad, c, t, tot)`,
    [
      stored.id,
      q.tax_inclusive,
      q.lines.map((l) => l.line_no),
      q.lines.map((l) => l.variant_id),
      q.lines.map((l) => l.quantity),
      q.lines.map((l) => l.unit_price_minor),
      q.lines.map((l) => l.subtotal_minor),
      q.lines.map((l) => l.line_discount_minor),
      q.lines.map((l) => l.allocated_discount_minor),
      q.lines.map((l) => l.tax_class),
      q.lines.map((l) => l.tax_minor),
      q.lines.map((l) => l.total_minor),
    ],
  );
  return quoteView(q, inputs, { id: stored.id, checkout_id: req.checkout_id, expires_at: stored.expires_at });
}

export interface StoredQuote {
  id: string;
  merchant_id: string;
  checkout_id: string;
  inputs: QuoteInputs;
  engine_version: string;
  quote_hash: Buffer;
  total_minor: bigint;
  expires_at: Date;
  expired: boolean;
}

/** A stored binding quote. Quotes are never updated (app_rw may only insert them), so no lock is needed. */
export async function storedQuote(tx: Tx, id: string): Promise<StoredQuote> {
  const res = await tx.query<StoredQuote>(
    `SELECT id::text, merchant_id::text, checkout_id::text, inputs, engine_version, quote_hash, total_minor, expires_at, expires_at <= now() AS expired
       FROM quotes WHERE id = $1::uuid AND checkout_id IS NOT NULL`,
    [id],
  );
  if (res.rows[0] === undefined) {
    throw notFound("quote");
  }
  return res.rows[0];
}

/**
 * Re-prices a stored quote. Throws 409 when it can no longer be reproduced: another engine version
 * wrote it, or the numbers differ (which would mean a bug or a tampered row, never a rule change:
 * the inputs record the versions, not the rules' current state).
 */
export function reprice(s: StoredQuote): Quote {
  if (s.engine_version !== ENGINE_VERSION) {
    throw conflict("engine_version_changed", `the quote was priced by ${s.engine_version}; this service runs ${ENGINE_VERSION}: re-quote`);
  }
  const q = run(s.inputs);
  // The stored total is a column the hash does not cover: hold it to the re-priced one too.
  if (!q.quote_hash.equals(s.quote_hash) || q.total_minor !== s.total_minor) {
    throw conflict("quote_mismatch", "re-pricing the stored inputs does not reproduce the stored quote");
  }
  return q;
}

export async function getQuote(tx: Tx, id: string) {
  const s = await storedQuote(tx, id);
  return quoteView(reprice(s), s.inputs, s);
}

/** D7: does re-pricing the stored inputs reproduce the stored hash? Answers rather than throws. */
export async function verifyQuote(tx: Tx, id: string) {
  const s = await storedQuote(tx, id);
  const base = { quote_id: s.id, engine_version: s.engine_version, stored_hash: s.quote_hash.toString("hex") };
  if (s.engine_version !== ENGINE_VERSION) {
    return { ...base, verified: false, reason: "engine_version_changed", recomputed_hash: null };
  }
  let q: Quote;
  try {
    q = price(s.inputs);
  } catch (err) {
    if (err instanceof EngineError) {
      return { ...base, verified: false, reason: `engine_refused:${err.code}`, recomputed_hash: null };
    }
    throw err;
  }
  const ok = q.quote_hash.equals(s.quote_hash) && q.total_minor === s.total_minor;
  return { ...base, verified: ok, reason: ok ? null : "hash_mismatch", recomputed_hash: q.quote_hash.toString("hex") };
}
