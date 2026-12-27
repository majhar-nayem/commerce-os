// Price lists and their versions (WF-29). A list belongs to a merchant and a currency and says
// whether its prices include tax; its versions carry the prices for a validity window. A draft's
// prices can be replaced freely; a published version is frozen (INV-P-6) and is corrected only by a
// new version that supersedes it. Publishing announces the whole price set on pricing.v1, so the
// search index can show a price range without asking pricing (CAT-1).
import { appendOutbox, auditRow, sqlState, type AuditEntry, type Meta, type OutboxRow, type Tx } from "@commerceos/runtime";
import { authorize, MERCHANDISERS } from "./access.js";
import * as E from "./events.js";
import { conflict, notFound, unprocessable, type Principal } from "./model.js";
import * as S from "./schemas.js";
import { bounds, findVersion, PRICE_LIST_VERSIONS, publish, versionView, type Version } from "./versions.js";

export const meta = (p: Principal, merchantID: string): Meta => ({
  tenantID: p.tenantID,
  merchantID,
  correlationID: p.correlationID,
  causationID: p.requestID,
});

/** The audit entry of a console write (WF-15): one each, in its transaction. */
export const audit = (p: Principal, merchantID: string, e: AuditEntry): OutboxRow => auditRow(E.PRODUCER.source, meta(p, merchantID), p, e);

/** How many of a list's IDs an entry names; it always gives the count as well. */
const NAMED = 100;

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
    const l = res.rows[0] as ListRow;
    await appendOutbox(tx, [
      audit(p, merchantID, {
        action: "price_list.created",
        subjectType: "price_list",
        subjectID: l.id,
        details: { currency: l.currency, prices_include_tax: l.prices_include_tax, priority: l.priority },
      }),
    ]);
    return listView(l);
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

/** Every change of a price makes a version, so a list's oldest ones are left out. */
const VERSIONS_SHOWN = 100;

export async function getPriceList(tx: Tx, p: Principal, id: string) {
  const l = await list(tx, id);
  await authorize(tx, p, l.merchant_id, "read", "price list");
  const versions = await tx.query<{ id: string; status: Version["status"]; valid_from: Date; valid_until: Date | null; prices: string }>(
    `SELECT v.id::text, v.status, lower(v.valid_during) AS valid_from, upper(v.valid_during) AS valid_until,
            (SELECT count(*) FROM prices x WHERE x.version_id = v.id)::text AS prices
       FROM price_list_versions v WHERE v.price_list_id = $1::uuid ORDER BY lower(v.valid_during) DESC, v.id DESC LIMIT $2`,
    [id, VERSIONS_SHOWN],
  );
  return {
    ...listView(l),
    versions: versions.rows.reverse().map((v) => ({ ...versionView({ id: v.id, parentID: id, status: v.status, validFrom: v.valid_from, validUntil: v.valid_until }), price_count: Number(v.prices) })),
  };
}

/** Prices may only name variants this merchant's catalog has (as far as the replica knows). */
async function checkVariants(tx: Tx, merchantID: string, rows: readonly { variant_id: string }[]): Promise<void> {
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
  const v = await mustVersion(tx, id);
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
  await appendOutbox(tx, [
    audit(p, l.merchant_id, {
      action: "price_list_version.created",
      subjectType: "price_list_version",
      subjectID: id,
      details: {
        price_list_id: l.id,
        currency: l.currency,
        valid_from: w.from,
        valid_until: w.until,
        price_count: b.prices.length,
        variant_ids: b.prices.slice(0, NAMED).map((r) => r.variant_id),
      },
    }),
  ]);
  return getVersion(tx, p, id);
}

interface PriceRow {
  variant_id: string;
  amount_minor: bigint;
  compare_at_minor: bigint | null;
}

/** The variants whose price is new, gone or another one. */
function differing(was: readonly PriceRow[], now: S.SetPrices["prices"]): string[] {
  const left = new Map(was.map((r) => [r.variant_id, `${r.amount_minor}/${r.compare_at_minor ?? ""}`]));
  const changed = now.filter((r) => {
    const before = left.get(r.variant_id);
    left.delete(r.variant_id);
    return before !== `${r.amount_minor}/${r.compare_at_minor ?? ""}`;
  });
  return [...changed.map((r) => r.variant_id), ...left.keys()];
}

export async function setPrices(tx: Tx, p: Principal, versionID: string, b: S.SetPrices) {
  const { v, l } = await versionOf(tx, versionID);
  await authorize(tx, p, l.merchant_id, MERCHANDISERS, "price-list version");
  const locked = await tx.query<{ status: string }>(`SELECT status FROM price_list_versions WHERE id = $1::uuid FOR UPDATE`, [v.id]);
  if (locked.rows[0]?.status !== "draft") {
    throw conflict("not_draft", "a published version is frozen (INV-P-6): create a new version that supersedes it");
  }
  await checkVariants(tx, l.merchant_id, b.prices);
  const was = await tx.query<PriceRow>(`DELETE FROM prices WHERE version_id = $1::uuid RETURNING variant_id::text, amount_minor, compare_at_minor`, [v.id]);
  await insertPrices(tx, v.id, b.prices);
  const changed = differing(was.rows, b.prices);
  if (changed.length > 0) {
    await appendOutbox(tx, [
      audit(p, l.merchant_id, {
        action: "price_list_version.prices_set",
        subjectType: "price_list_version",
        subjectID: v.id,
        details: {
          price_list_id: l.id,
          currency: l.currency,
          price_count: b.prices.length,
          previous_price_count: was.rows.length,
          changed_count: changed.length,
          variant_ids: changed.slice(0, NAMED),
        },
      }),
    ]);
  }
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

/** The list's version in force now, if any. */
async function inForce(tx: Tx, listID: string, at: Date): Promise<Version | undefined> {
  const res = await tx.query<{ id: string }>(
    `SELECT id::text FROM price_list_versions WHERE price_list_id = $1::uuid AND status = 'published' AND valid_during @> $2::timestamptz`,
    [listID, at],
  );
  return res.rows[0] === undefined ? undefined : findVersion(tx, PRICE_LIST_VERSIONS, res.rows[0].id);
}

/** The published version that begins next, if any: it replaces whatever is in force by then. */
async function upcoming(tx: Tx, listID: string, at: Date): Promise<Version | undefined> {
  const res = await tx.query<{ id: string }>(
    `SELECT id::text FROM price_list_versions
      WHERE price_list_id = $1::uuid AND status = 'published' AND lower(valid_during) > $2::timestamptz ORDER BY lower(valid_during) LIMIT 1`,
    [listID, at],
  );
  return res.rows[0] === undefined ? undefined : findVersion(tx, PRICE_LIST_VERSIONS, res.rows[0].id);
}

const PRICE = `v.id::text AS variant_id, v.product_id::text, v.sku, v.status AS variant_status, p.amount_minor, p.compare_at_minor`;

/**
 * What every variant costs in this list now, in SKU order: the active ones, priced or not, and the
 * archived ones that still have a price. The version is what a change must name; the upcoming one was
 * prepared earlier and does not carry changes made to this one.
 */
export async function currentPrices(tx: Tx, p: Principal, listID: string, q: S.CurrentPrices) {
  const l = await list(tx, listID);
  await authorize(tx, p, l.merchant_id, "read", "price list");
  const now = new Date();
  const v = await inForce(tx, l.id, now);
  const later = await upcoming(tx, l.id, now);
  // One text per combination of filters, so that each has a plan of its own.
  const args: unknown[] = [l.merchant_id, v?.id ?? null, q.limit + 1];
  const only = (cond: string, value: unknown) => ` AND ${cond.replace("?", `$${args.push(value)}`)}`;
  const where =
    (q.product_id === undefined ? "" : only("v.product_id = ?::uuid", q.product_id)) +
    (q.sku === undefined || q.sku === "" ? "" : only("v.sku ILIKE ?", `%${q.sku.replace(/[\\%_]/g, "\\$&")}%`)) +
    (q.after === undefined ? "" : only("(v.sku, v.id) > (SELECT a.sku, a.id FROM catalog_variants a WHERE a.id = ?::uuid)", q.after)) +
    (q.unpriced === undefined ? " AND (v.status = 'active' OR p.variant_id IS NOT NULL)" : " AND v.status = 'active' AND p.variant_id IS NULL");
  const res = await tx.query<{ variant_id: string; product_id: string; sku: string; variant_status: string; amount_minor: bigint | null; compare_at_minor: bigint | null }>(
    `SELECT ${PRICE} FROM catalog_variants v
       LEFT JOIN prices p ON p.tenant_id = v.tenant_id AND p.version_id = $2::uuid AND p.variant_id = v.id
      WHERE v.merchant_id = $1::uuid${where} ORDER BY v.sku, v.id LIMIT $3`,
    args,
  );
  const page = res.rows.slice(0, q.limit);
  return {
    price_list_id: l.id,
    currency: l.currency,
    version: v === undefined ? null : versionView(v),
    upcoming: later === undefined ? null : versionView(later),
    items: page.map((r) => ({ ...r, amount_minor: r.amount_minor?.toString() ?? null, compare_at_minor: r.compare_at_minor?.toString() ?? null })),
    next: res.rows.length > q.limit ? (page.at(-1)?.variant_id ?? null) : null,
  };
}

/** Two services whose clocks differ a little must both find a version in force after a change. */
const CLOCK_MS = 60_000;

/**
 * Changes some prices of the version in force, at once: a new version with every other price as it was
 * supersedes it in the same transaction, up to the instant the old one ended or the next one begins.
 * Refused when the version in force is not the one the caller saw, so nobody's change is lost.
 */
export async function changePrices(tx: Tx, p: Principal, listID: string, b: S.ChangePrices) {
  const l = await list(tx, listID);
  await authorize(tx, p, l.merchant_id, MERCHANDISERS, "price list");
  await tx.query(`SELECT 1 FROM price_lists WHERE id = $1::uuid FOR NO KEY UPDATE`, [l.id]); // as publish does
  const now = new Date();
  const base = await inForce(tx, l.id, now);
  if ((base?.id ?? null) !== b.base_version_id) {
    throw conflict("version_conflict", "other prices were published since these were read", { current_version_id: base?.id ?? null });
  }
  const set = b.changes.flatMap((c) => (c.amount_minor === null ? [] : [{ variant_id: c.variant_id, amount_minor: c.amount_minor, compare_at_minor: c.compare_at_minor ?? null }]));
  await checkVariants(tx, l.merchant_id, b.changes);
  const from = base === undefined ? now : new Date(Math.max(base.validFrom.getTime(), now.getTime() - CLOCK_MS));
  const until = base === undefined ? ((await upcoming(tx, l.id, now))?.validFrom ?? null) : base.validUntil;
  const made = await tx.query<{ id: string }>(
    `INSERT INTO price_list_versions (tenant_id, price_list_id, valid_during)
     VALUES (app_current_tenant(), $1, tstzrange($2::timestamptz, $3::timestamptz)) RETURNING id::text`,
    [l.id, from, until],
  );
  const id = (made.rows[0] as { id: string }).id;
  if (base !== undefined) {
    await tx.query(
      `INSERT INTO prices (tenant_id, version_id, variant_id, amount_minor, compare_at_minor)
       SELECT tenant_id, $1::uuid, variant_id, amount_minor, compare_at_minor FROM prices WHERE version_id = $2::uuid AND NOT (variant_id = ANY($3::uuid[]))`,
      [id, base.id, b.changes.map((c) => c.variant_id)],
    );
  }
  await insertPrices(tx, id, set);
  const n = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM prices WHERE version_id = $1::uuid`, [id]);
  if ((n.rows[0]?.n ?? 0) > S.MAX_PRICES) {
    throw unprocessable("too_many_prices", `a price list holds at most ${S.MAX_PRICES} prices`);
  }
  if (n.rows[0]?.n === 0) {
    // In force, it would be chosen for its currency and leave nothing to buy, whatever other lists hold.
    throw unprocessable("no_prices", "a price list in force keeps at least one price");
  }
  const { prices: _, ...version } = await activate(tx, p, l, await mustVersion(tx, id), base?.id);
  const changes = b.changes.slice(0, NAMED);
  const was = await tx.query<PriceRow>(`SELECT variant_id::text, amount_minor, compare_at_minor FROM prices WHERE version_id = $1::uuid AND variant_id = ANY($2::uuid[])`, [
    base?.id ?? null,
    b.changes.map((c) => c.variant_id),
  ]);
  const before = new Map(was.rows.map((r) => [r.variant_id, r]));
  const struck = b.changes.filter((c) => (c.amount_minor === null ? null : (c.compare_at_minor ?? null)) !== (before.get(c.variant_id)?.compare_at_minor ?? null));
  await appendOutbox(tx, [
    audit(p, l.merchant_id, {
      action: "price_list.prices_changed",
      subjectType: "price_list",
      subjectID: l.id,
      details: {
        version_id: id,
        superseded_version_id: base?.id ?? null,
        currency: l.currency,
        changed_count: b.changes.length,
        // Only how many: a hundred of both prices would not fit in an entry. The versions hold them.
        compare_at_changed_count: struck.length,
        changes: changes.map((c) => ({ variant_id: c.variant_id, amount_minor: c.amount_minor, previous_minor: before.get(c.variant_id)?.amount_minor ?? null })),
      },
    }),
  ]);
  return { ...version, changed: b.changes.length };
}

export async function publishVersion(tx: Tx, p: Principal, versionID: string, b: S.Publish) {
  const { v, l } = await versionOf(tx, versionID);
  await authorize(tx, p, l.merchant_id, MERCHANDISERS, "price-list version");
  const out = await activate(tx, p, l, v, b.supersedes_version_id);
  await appendOutbox(tx, [
    audit(p, l.merchant_id, {
      action: "price_list_version.published",
      subjectType: "price_list_version",
      subjectID: v.id,
      details: {
        price_list_id: l.id,
        superseded_version_id: out.superseded_version_id,
        currency: l.currency,
        valid_from: v.validFrom,
        valid_until: v.validUntil,
        price_count: out.prices.length,
      },
    }),
  ]);
  return out;
}

async function mustVersion(tx: Tx, id: string): Promise<Version> {
  const v = await findVersion(tx, PRICE_LIST_VERSIONS, id);
  if (v === undefined) {
    throw notFound("price-list version");
  }
  return v;
}

/** Puts a draft in force and announces its prices; the caller records who asked. */
async function activate(tx: Tx, p: Principal, l: ListRow, v: Version, supersedes: string | undefined) {
  const out = await publish(tx, PRICE_LIST_VERSIONS, v, supersedes);
  const prices = await tx.query<PriceRow>(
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
