// Tax and shipping rules (WF-29). A tax region (country, optional subdivision) carries its rounding
// policy (M9.6), which stays editable because each quote records the policy it used; its rule
// versions carry a rate per tax class, frozen once published (INV-P-6). Shipping zones group
// countries; a rate row is never edited (quotes cite rate ids): a change is a new rate and the old
// one retired (WF-29 A4).
import { appendOutbox, sqlState, type Tx } from "@commerceos/runtime";
import { authorize, MERCHANDISERS } from "./access.js";
import * as E from "./events.js";
import { conflict, notFound, type Principal } from "./model.js";
import { audit, meta } from "./prices.js";
import type * as S from "./schemas.js";
import { bounds, findVersion, publish, TAX_RULE_VERSIONS, versionView, type Version } from "./versions.js";

interface RegionRow {
  id: string;
  merchant_id: string;
  country: string;
  subdivision: string;
  rounding_level: "line" | "order";
  rounding_mode: "half_up" | "half_even";
}

const REGION_COLUMNS = `id::text, merchant_id::text, country, subdivision, rounding_level, rounding_mode`;

async function region(tx: Tx, id: string): Promise<RegionRow> {
  const res = await tx.query<RegionRow>(`SELECT ${REGION_COLUMNS} FROM tax_regions WHERE id = $1::uuid`, [id]);
  if (res.rows[0] === undefined) {
    throw notFound("tax region");
  }
  return res.rows[0];
}

export async function createTaxRegion(tx: Tx, p: Principal, merchantID: string, b: S.CreateTaxRegion) {
  await authorize(tx, p, merchantID, MERCHANDISERS, "merchant");
  try {
    const res = await tx.query<RegionRow>(
      `INSERT INTO tax_regions (tenant_id, merchant_id, country, subdivision, rounding_level, rounding_mode)
       VALUES (app_current_tenant(), $1, $2, $3, $4, $5) RETURNING ${REGION_COLUMNS}`,
      [merchantID, b.country, b.subdivision, b.rounding_level, b.rounding_mode],
    );
    const r = res.rows[0] as RegionRow;
    await appendOutbox(tx, [
      audit(p, merchantID, {
        action: "tax_region.created",
        subjectType: "tax_region",
        subjectID: r.id,
        details: { country: r.country, subdivision: r.subdivision, rounding_level: r.rounding_level, rounding_mode: r.rounding_mode },
      }),
    ]);
    return r;
  } catch (err) {
    if (sqlState(err) === "23505") {
      throw conflict("region_exists", "the merchant already has a tax region for that country and subdivision");
    }
    throw err;
  }
}

export async function setRounding(tx: Tx, p: Principal, id: string, b: S.SetRounding) {
  const r = await region(tx, id);
  await authorize(tx, p, r.merchant_id, MERCHANDISERS, "tax region");
  const res = await tx.query<Pick<RegionRow, "rounding_level" | "rounding_mode">>(
    `UPDATE tax_regions SET rounding_level = $2, rounding_mode = $3 WHERE id = $1::uuid RETURNING old.rounding_level, old.rounding_mode`,
    [id, b.rounding_level, b.rounding_mode],
  );
  const was = res.rows[0];
  if (was?.rounding_level !== b.rounding_level || was.rounding_mode !== b.rounding_mode) {
    await appendOutbox(tx, [
      audit(p, r.merchant_id, {
        action: "tax_region.rounding_changed",
        subjectType: "tax_region",
        subjectID: id,
        details: { ...b, previous_rounding_level: was?.rounding_level, previous_rounding_mode: was?.rounding_mode },
      }),
    ]);
  }
  return getTaxRegion(tx, p, id);
}

export async function listTaxRegions(tx: Tx, p: Principal, merchantID: string) {
  await authorize(tx, p, merchantID, "read", "merchant");
  const res = await tx.query<RegionRow>(`SELECT ${REGION_COLUMNS} FROM tax_regions WHERE merchant_id = $1::uuid ORDER BY country, subdivision`, [merchantID]);
  return { items: res.rows };
}

export async function getTaxRegion(tx: Tx, p: Principal, id: string) {
  const r = await region(tx, id);
  await authorize(tx, p, r.merchant_id, "read", "tax region");
  const versions = await tx.query<{ id: string; status: Version["status"]; valid_from: Date; valid_until: Date | null; source_note: string }>(
    `SELECT id::text, status, lower(valid_during) AS valid_from, upper(valid_during) AS valid_until, source_note
       FROM tax_rule_versions WHERE tax_region_id = $1::uuid ORDER BY lower(valid_during), id`,
    [id],
  );
  return {
    ...r,
    versions: versions.rows.map((v) => ({ ...versionView({ id: v.id, parentID: id, status: v.status, validFrom: v.valid_from, validUntil: v.valid_until }), source_note: v.source_note })),
  };
}

async function taxVersionOf(tx: Tx, id: string): Promise<{ v: Version; r: RegionRow }> {
  const v = await findVersion(tx, TAX_RULE_VERSIONS, id);
  if (v === undefined) {
    throw notFound("tax rule version");
  }
  return { v, r: await region(tx, v.parentID) };
}

async function rates(tx: Tx, versionID: string) {
  const res = await tx.query<{ tax_class: string; rate: string; applies_to_shipping: boolean }>(
    `SELECT tax_class, rate::text AS rate, applies_to_shipping FROM tax_rates WHERE version_id = $1::uuid ORDER BY tax_class`,
    [versionID],
  );
  // numeric(9,6) prints six places ("0.150000"): trim to the shortest exact form for the engine and events.
  return res.rows.map((r) => ({ ...r, rate: trimRate(r.rate) }));
}

/** "0.150000" -> "0.15", "0.000000" -> "0". */
export function trimRate(s: string): string {
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

export async function createTaxRuleVersion(tx: Tx, p: Principal, regionID: string, b: S.CreateTaxRuleVersion) {
  const r = await region(tx, regionID);
  await authorize(tx, p, r.merchant_id, MERCHANDISERS, "tax region");
  const w = bounds(b);
  const res = await tx.query<{ id: string }>(
    `INSERT INTO tax_rule_versions (tenant_id, tax_region_id, valid_during, source_note)
     VALUES (app_current_tenant(), $1, tstzrange($2::timestamptz, $3::timestamptz), $4) RETURNING id::text`,
    [regionID, w.from, w.until, b.source_note],
  );
  const id = (res.rows[0] as { id: string }).id;
  await tx.query(
    `INSERT INTO tax_rates (tenant_id, version_id, tax_class, rate, applies_to_shipping)
     SELECT app_current_tenant(), $1::uuid, c, r, s FROM unnest($2::text[], $3::numeric[], $4::boolean[]) AS x (c, r, s)`,
    [id, b.rates.map((x) => x.tax_class), b.rates.map((x) => x.rate), b.rates.map((x) => x.applies_to_shipping)],
  );
  await appendOutbox(tx, [
    audit(p, r.merchant_id, {
      action: "tax_rule_version.created",
      subjectType: "tax_rule_version",
      subjectID: id,
      details: { tax_region_id: r.id, valid_from: w.from, valid_until: w.until, rates: b.rates.map((x) => ({ tax_class: x.tax_class, rate: x.rate })) },
    }),
  ]);
  return getTaxRuleVersion(tx, p, id);
}

export async function getTaxRuleVersion(tx: Tx, p: Principal, id: string) {
  const { v, r } = await taxVersionOf(tx, id);
  await authorize(tx, p, r.merchant_id, "read", "tax rule version");
  return { ...versionView(v), tax_region_id: r.id, rates: await rates(tx, v.id) };
}

export async function publishTaxRuleVersion(tx: Tx, p: Principal, id: string, b: S.Publish) {
  const { v, r } = await taxVersionOf(tx, id);
  await authorize(tx, p, r.merchant_id, MERCHANDISERS, "tax rule version");
  const out = await publish(tx, TAX_RULE_VERSIONS, v, b.supersedes_version_id);
  const rs = await rates(tx, v.id);
  await appendOutbox(tx, [
    E.taxRuleActivated(meta(p, r.merchant_id), {
      taxRegionId: r.id,
      versionId: v.id,
      country: r.country,
      subdivision: r.subdivision,
      validFrom: E.ts(out.version.validFrom),
      validUntil: E.ts(out.version.validUntil),
      supersededVersionId: out.superseded?.id ?? "",
      rates: rs.map((x) => ({ taxClass: x.tax_class, rate: x.rate, appliesToShipping: x.applies_to_shipping })),
    }),
    audit(p, r.merchant_id, {
      action: "tax_rule_version.published",
      subjectType: "tax_rule_version",
      subjectID: v.id,
      details: {
        tax_region_id: r.id,
        superseded_version_id: out.superseded?.id ?? null,
        valid_from: v.validFrom,
        valid_until: v.validUntil,
        rates: rs.map((x) => ({ tax_class: x.tax_class, rate: x.rate })),
      },
    }),
  ]);
  return { ...(await getTaxRuleVersion(tx, p, id)), superseded_version_id: out.superseded?.id ?? null };
}

// ---------------------------------------------------------------------------
// Shipping
// ---------------------------------------------------------------------------

interface ZoneRow {
  id: string;
  merchant_id: string;
  name: string;
  countries: string[];
}

interface RateRow {
  id: string;
  zone_id: string;
  name: string;
  currency: string;
  amount_minor: bigint;
  min_weight_grams: number;
  max_weight_grams: number | null;
  free_over_minor: bigint | null;
  retired_at: Date | null;
}

const RATE_COLUMNS = `id::text, zone_id::text, name, currency, amount_minor, min_weight_grams, max_weight_grams, free_over_minor, retired_at`;

const rateView = (r: RateRow) => ({
  id: r.id,
  zone_id: r.zone_id,
  name: r.name,
  currency: r.currency,
  amount_minor: r.amount_minor.toString(),
  min_weight_grams: r.min_weight_grams,
  max_weight_grams: r.max_weight_grams,
  free_over_minor: r.free_over_minor?.toString() ?? null,
  retired_at: r.retired_at?.toISOString() ?? null,
});

async function zone(tx: Tx, id: string): Promise<ZoneRow> {
  const res = await tx.query<ZoneRow>(`SELECT id::text, merchant_id::text, name, countries::text[] AS countries FROM shipping_zones WHERE id = $1::uuid`, [id]);
  if (res.rows[0] === undefined) {
    throw notFound("shipping zone");
  }
  return res.rows[0];
}

export async function createShippingZone(tx: Tx, p: Principal, merchantID: string, b: S.CreateShippingZone) {
  await authorize(tx, p, merchantID, MERCHANDISERS, "merchant");
  try {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO shipping_zones (tenant_id, merchant_id, name, countries) VALUES (app_current_tenant(), $1, $2, $3::char(2)[]) RETURNING id::text`,
      [merchantID, b.name, b.countries],
    );
    const id = (res.rows[0] as { id: string }).id;
    await appendOutbox(tx, [audit(p, merchantID, { action: "shipping_zone.created", subjectType: "shipping_zone", subjectID: id, details: { countries: b.countries } })]);
    return getShippingZone(tx, p, id);
  } catch (err) {
    if (sqlState(err) === "23505") {
      throw conflict("name_taken", "the merchant already has a shipping zone with that name");
    }
    throw err;
  }
}

export async function listShippingZones(tx: Tx, p: Principal, merchantID: string) {
  await authorize(tx, p, merchantID, "read", "merchant");
  const res = await tx.query<{ id: string }>(`SELECT id::text FROM shipping_zones WHERE merchant_id = $1::uuid ORDER BY name`, [merchantID]);
  const items = [];
  for (const z of res.rows) {
    items.push(await getShippingZone(tx, p, z.id));
  }
  return { items };
}

export async function getShippingZone(tx: Tx, p: Principal, id: string) {
  const z = await zone(tx, id);
  await authorize(tx, p, z.merchant_id, "read", "shipping zone");
  const rs = await tx.query<RateRow>(`SELECT ${RATE_COLUMNS} FROM shipping_rates WHERE zone_id = $1::uuid ORDER BY retired_at NULLS FIRST, name, id`, [id]);
  return { ...z, rates: rs.rows.map(rateView) };
}

export async function createShippingRate(tx: Tx, p: Principal, zoneID: string, b: S.CreateShippingRate) {
  const z = await zone(tx, zoneID);
  await authorize(tx, p, z.merchant_id, MERCHANDISERS, "shipping zone");
  const res = await tx.query<RateRow>(
    `INSERT INTO shipping_rates (tenant_id, zone_id, name, currency, amount_minor, min_weight_grams, max_weight_grams, free_over_minor)
     VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING ${RATE_COLUMNS}`,
    [zoneID, b.name, b.currency, b.amount_minor, b.min_weight_grams, b.max_weight_grams ?? null, b.free_over_minor ?? null],
  );
  const r = res.rows[0] as RateRow;
  await appendOutbox(tx, [rateAudit(p, z, r, "created")]);
  return rateView(r);
}

const rateAudit = (p: Principal, z: ZoneRow, r: RateRow, what: "created" | "retired") =>
  audit(p, z.merchant_id, {
    action: `shipping_rate.${what}`,
    subjectType: "shipping_rate",
    subjectID: r.id,
    details: {
      zone_id: z.id,
      currency: r.currency,
      amount_minor: r.amount_minor,
      free_over_minor: r.free_over_minor,
      min_weight_grams: r.min_weight_grams,
      max_weight_grams: r.max_weight_grams,
    },
  });

export async function retireShippingRate(tx: Tx, p: Principal, rateID: string) {
  const res = await tx.query<RateRow>(`SELECT ${RATE_COLUMNS} FROM shipping_rates WHERE id = $1::uuid FOR UPDATE`, [rateID]);
  const r = res.rows[0];
  if (r === undefined) {
    throw notFound("shipping rate");
  }
  const z = await zone(tx, r.zone_id);
  await authorize(tx, p, z.merchant_id, MERCHANDISERS, "shipping rate");
  if (r.retired_at !== null) {
    return rateView(r); // retiring twice changes nothing
  }
  const out = await tx.query<RateRow>(`UPDATE shipping_rates SET retired_at = now() WHERE id = $1::uuid RETURNING ${RATE_COLUMNS}`, [rateID]);
  await appendOutbox(tx, [rateAudit(p, z, r, "retired")]);
  return rateView(out.rows[0] as RateRow);
}

/** The rates checkout can offer for a destination, currency and parcel weight (WF-23). */
export async function shippingOptions(tx: Tx, merchantID: string, q: S.ShippingOptions) {
  const res = await tx.query<RateRow>(
    `SELECT r.id::text, r.zone_id::text, r.name, r.currency, r.amount_minor, r.min_weight_grams, r.max_weight_grams, r.free_over_minor, r.retired_at
       FROM shipping_rates r JOIN shipping_zones z ON z.tenant_id = r.tenant_id AND z.id = r.zone_id
      WHERE z.merchant_id = $1::uuid AND $2::char(2) = ANY (z.countries) AND r.currency = $3 AND r.retired_at IS NULL
        AND r.min_weight_grams <= $4 AND (r.max_weight_grams IS NULL OR $4 < r.max_weight_grams)
      ORDER BY r.amount_minor, r.id`,
    [merchantID, q.country, q.currency, q.weight_grams],
  );
  return { items: res.rows.map(rateView) };
}
