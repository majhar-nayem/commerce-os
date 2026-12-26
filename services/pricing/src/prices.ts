// Price lists and their versions (WF-29). A list belongs to a merchant and a currency and says
// whether its prices include tax; its versions carry the prices for a validity window. A draft's
// prices can be replaced freely; a published version is frozen (INV-P-6) and is corrected only by a
// new version that supersedes it. Publishing announces the whole price set on pricing.v1, so the
// search index can show a price range without asking pricing (CAT-1).
import { appendOutbox, sqlState, type Meta, type Tx } from "@commerceos/runtime";
import { authorize, MERCHANDISERS } from "./access.js";
import * as E from "./events.js";
import { conflict, notFound, unprocessable, type Principal } from "./model.js";
import type * as S from "./schemas.js";
import { bounds, findVersion, PRICE_LIST_VERSIONS, publish, versionView, type Version } from "./versions.js";

export const meta = (p: Principal, merchantID: string): Meta => ({
  tenantID: p.tenantID,
  merchantID,
  correlationID: p.correlationID,
  causationID: p.requestID,
});

interface ListRow {
  id: string;
  merchant_id: string;
  name: string;
  currency: string;
  prices_include_tax: boolean;
  priority: number;
  customer_group_id: string | null;
}

const listView = (l: ListRow) => ({
  id: l.id,
  merchant_id: l.merchant_id,
  name: l.name,
  currency: l.currency,
  prices_include_tax: l.prices_include_tax,
  priority: l.priority,
});

const LIST_COLUMNS = `id::text, merchant_id::text, name, currency, prices_include_tax, priority, customer_group_id::text`;

async function list(tx: Tx, id: string): Promise<ListRow> {
  const res = await tx.query<ListRow>(`SELECT ${LIST_COLUMNS} FROM price_lists WHERE id = $1::uuid`, [id]);
  const row = res.rows[0];
  if (row === undefined) {
    throw notFound("price list");
  }
  return row;
}

export async function createPriceList(tx: Tx, p: Principal, merchantID: string, b: S.CreatePriceList) {
  await authorize(tx, p, merchantID, MERCHANDISERS, "merchant");
  try {
    const res = await tx.query<ListRow>(
      `INSERT INTO price_lists (tenant_id, merchant_id, name, currency, prices_include_tax, priority)
       VALUES (app_current_tenant(), $1, $2, $3, $4, $5) RETURNING ${LIST_COLUMNS}`,
      [merchantID, b.name, b.currency, b.prices_include_tax, b.priority],
    );
    return listView(res.rows[0] as ListRow);
  } catch (err) {
    if (sqlState(err) === "23505") {
      throw conflict("name_taken", "the merchant already has a price list with that name");
    }
    throw err;
  }
}

export async function listPriceLists(tx: Tx, p: Principal, merchantID: string) {
  await authorize(tx, p, merchantID, "read", "merchant");
  const res = await tx.query<ListRow>(`SELECT ${LIST_COLUMNS} FROM price_lists WHERE merchant_id = $1::uuid ORDER BY priority DESC, id`, [merchantID]);
  return { items: res.rows.map(listView) };
}

export async function getPriceList(tx: Tx, p: Principal, id: string) {
  const l = await list(tx, id);
  await authorize(tx, p, l.merchant_id, "read", "price list");
  const versions = await tx.query<{ id: string; status: Version["status"]; valid_from: Date; valid_until: Date | null; prices: string }>(
    `SELECT v.id::text, v.status, lower(v.valid_during) AS valid_from, upper(v.valid_during) AS valid_until,
            (SELECT count(*) FROM prices x WHERE x.version_id = v.id)::text AS prices
       FROM price_list_versions v WHERE v.price_list_id = $1::uuid ORDER BY lower(v.valid_during), v.id`,
    [id],
  );
  return {
    ...listView(l),
    versions: versions.rows.map((v) => ({ ...versionView({ id: v.id, parentID: id, status: v.status, validFrom: v.valid_from, validUntil: v.valid_until }), price_count: Number(v.prices) })),
  };
}

/** Prices may only name variants this merchant's catalog has (as far as the replica knows). */
async function checkVariants(tx: Tx, merchantID: string, rows: S.SetPrices["prices"]): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  const ids = rows.map((r) => r.variant_id);
  const known = await tx.query<{ id: string }>(`SELECT id::text FROM catalog_variants WHERE id = ANY($1::uuid[]) AND merchant_id = $2::uuid`, [ids, merchantID]);
  const have = new Set(known.rows.map((r) => r.id));
  const unknown = ids.filter((i) => !have.has(i));
  if (unknown.length > 0) {
    throw unprocessable("unknown_variant", "every price must name a variant of this merchant's catalog", { variant_ids: unknown.slice(0, 50) });
  }
}

async function insertPrices(tx: Tx, versionID: string, rows: S.SetPrices["prices"]): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  await tx.query(
    `INSERT INTO prices (tenant_id, version_id, variant_id, amount_minor, compare_at_minor)
     SELECT app_current_tenant(), $1::uuid, v, a, c FROM unnest($2::uuid[], $3::bigint[], $4::bigint[]) AS x (v, a, c)`,
    [versionID, rows.map((r) => r.variant_id), rows.map((r) => r.amount_minor), rows.map((r) => r.compare_at_minor ?? null)],
  );
}

async function versionOf(tx: Tx, id: string): Promise<{ v: Version; l: ListRow }> {
  const v = await findVersion(tx, PRICE_LIST_VERSIONS, id);
  if (v === undefined) {
    throw notFound("price-list version");
  }
  return { v, l: await list(tx, v.parentID) };
}

export async function createVersion(tx: Tx, p: Principal, listID: string, b: S.CreatePriceListVersion) {
  const l = await list(tx, listID);
  await authorize(tx, p, l.merchant_id, MERCHANDISERS, "price list");
  const w = bounds(b);
  await checkVariants(tx, l.merchant_id, b.prices);
  const res = await tx.query<{ id: string }>(
    `INSERT INTO price_list_versions (tenant_id, price_list_id, valid_during)
     VALUES (app_current_tenant(), $1, tstzrange($2::timestamptz, $3::timestamptz)) RETURNING id::text`,
    [listID, w.from, w.until],
  );
  const id = (res.rows[0] as { id: string }).id;
  await insertPrices(tx, id, b.prices);
  return getVersion(tx, p, id);
}

export async function setPrices(tx: Tx, p: Principal, versionID: string, b: S.SetPrices) {
  const { v, l } = await versionOf(tx, versionID);
  await authorize(tx, p, l.merchant_id, MERCHANDISERS, "price-list version");
  const locked = await tx.query<{ status: string }>(`SELECT status FROM price_list_versions WHERE id = $1::uuid FOR UPDATE`, [v.id]);
  if (locked.rows[0]?.status !== "draft") {
    throw conflict("not_draft", "a published version is frozen (INV-P-6): create a new version that supersedes it");
  }
  await checkVariants(tx, l.merchant_id, b.prices);
  await tx.query(`DELETE FROM prices WHERE version_id = $1::uuid`, [v.id]);
  await insertPrices(tx, v.id, b.prices);
  return getVersion(tx, p, v.id);
}

export async function getVersion(tx: Tx, p: Principal, versionID: string) {
  const { v, l } = await versionOf(tx, versionID);
  await authorize(tx, p, l.merchant_id, "read", "price-list version");
  const prices = await tx.query<{ variant_id: string; amount_minor: bigint; compare_at_minor: bigint | null }>(
    `SELECT variant_id::text, amount_minor, compare_at_minor FROM prices WHERE version_id = $1::uuid ORDER BY variant_id`,
    [v.id],
  );
  return {
    ...versionView(v),
    price_list_id: l.id,
    currency: l.currency,
    prices: prices.rows.map((r) => ({ variant_id: r.variant_id, amount_minor: r.amount_minor.toString(), compare_at_minor: r.compare_at_minor?.toString() ?? null })),
  };
}

export async function publishVersion(tx: Tx, p: Principal, versionID: string, b: S.Publish) {
  const { v, l } = await versionOf(tx, versionID);
  await authorize(tx, p, l.merchant_id, MERCHANDISERS, "price-list version");
  const out = await publish(tx, PRICE_LIST_VERSIONS, v, b.supersedes_version_id);
  const prices = await tx.query<{ variant_id: string; amount_minor: bigint; compare_at_minor: bigint | null }>(
    `SELECT variant_id::text, amount_minor, compare_at_minor FROM prices WHERE version_id = $1::uuid ORDER BY variant_id`,
    [v.id],
  );
  await appendOutbox(tx, [
    E.priceListActivated(meta(p, l.merchant_id), {
      priceListId: l.id,
      versionId: v.id,
      currency: l.currency,
      pricesIncludeTax: l.prices_include_tax,
      validFrom: E.ts(out.version.validFrom),
      validUntil: E.ts(out.version.validUntil),
      supersededVersionId: out.superseded?.id ?? "",
      priority: l.priority,
      customerGroupId: l.customer_group_id ?? "",
      prices: prices.rows.map((r) => ({ variantId: r.variant_id, amountMinor: r.amount_minor, ...(r.compare_at_minor === null ? {} : { compareAtMinor: r.compare_at_minor }) })),
    }),
  ]);
  return { ...(await getVersion(tx, p, v.id)), superseded_version_id: out.superseded?.id ?? null };
}
