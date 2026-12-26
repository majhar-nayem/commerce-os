// Promotions (WF-29): identity, stacking class, priority and usage limits on the promotion; the
// benefit, its conditions and validity window on immutable versions; codes per promotion. A
// promotion with no codes applies automatically to every cart it is eligible for; one with codes
// applies only when a shopper enters one. Usage moves only through redemptions (src/holds.ts).
import { appendOutbox, constraintOf, sqlState, type Tx } from "@commerceos/runtime";
import { authorize, MERCHANDISERS } from "./access.js";
import { trimRate } from "./rules.js";
import * as E from "./events.js";
import { conflict, notFound, type Principal } from "./model.js";
import { audit, meta } from "./prices.js";
import type * as S from "./schemas.js";
import { bounds, findVersion, PROMOTION_VERSIONS, publish, retire, versionView, type Version } from "./versions.js";

interface PromotionRow {
  id: string;
  merchant_id: string;
  name: string;
  stacking_class: string;
  priority: number;
  total_usage_limit: number | null;
  per_customer_limit: number | null;
  used_count: number;
}

const COLUMNS = `id::text, merchant_id::text, name, stacking_class, priority, total_usage_limit, per_customer_limit, used_count`;

async function promotion(tx: Tx, id: string): Promise<PromotionRow> {
  const res = await tx.query<PromotionRow>(`SELECT ${COLUMNS} FROM promotions WHERE id = $1::uuid`, [id]);
  if (res.rows[0] === undefined) {
    throw notFound("promotion");
  }
  return res.rows[0];
}

export async function createPromotion(tx: Tx, p: Principal, merchantID: string, b: S.CreatePromotion) {
  await authorize(tx, p, merchantID, MERCHANDISERS, "merchant");
  const res = await tx.query<{ id: string }>(
    `INSERT INTO promotions (tenant_id, merchant_id, name, stacking_class, priority, total_usage_limit, per_customer_limit)
     VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6) RETURNING id::text`,
    [merchantID, b.name, b.stacking_class, b.priority, b.total_usage_limit ?? null, b.per_customer_limit ?? null],
  );
  const id = (res.rows[0] as { id: string }).id;
  await appendOutbox(tx, [
    audit(p, merchantID, {
      action: "promotion.created",
      subjectType: "promotion",
      subjectID: id,
      details: { stacking_class: b.stacking_class, priority: b.priority, total_usage_limit: b.total_usage_limit ?? null, per_customer_limit: b.per_customer_limit ?? null },
    }),
  ]);
  return getPromotion(tx, p, id);
}

export async function listPromotions(tx: Tx, p: Principal, merchantID: string) {
  await authorize(tx, p, merchantID, "read", "merchant");
  const res = await tx.query<PromotionRow & { automatic: boolean }>(
    `SELECT ${COLUMNS}, NOT EXISTS (SELECT 1 FROM promotion_codes c WHERE c.tenant_id = promotions.tenant_id AND c.promotion_id = promotions.id) AS automatic
       FROM promotions WHERE merchant_id = $1::uuid ORDER BY priority DESC, id`,
    [merchantID],
  );
  const running = await tx.query<VersionDetail & { promotion_id: string }>(
    `SELECT promotion_id::text, ${DETAIL} FROM promotion_versions WHERE promotion_id = ANY($1::uuid[]) AND status = 'published' AND valid_during @> $2::timestamptz`,
    [res.rows.map((r) => r.id), new Date()],
  );
  const now = new Map(running.rows.map((v) => [v.promotion_id, versionDetail(v.promotion_id, v)]));
  return { items: res.rows.map((r) => ({ ...r, in_force: now.get(r.id) ?? null })) };
}

interface VersionDetail {
  id: string;
  status: Version["status"];
  valid_from: Date;
  valid_until: Date | null;
  kind: string;
  scope: string;
  percent: string | null;
  amount_minor: bigint | null;
  currency: string | null;
  conditions: unknown;
}

const versionDetail = (promotionID: string, v: VersionDetail) => ({
  ...versionView({ id: v.id, parentID: promotionID, status: v.status, validFrom: v.valid_from, validUntil: v.valid_until }),
  promotion_id: promotionID,
  kind: v.kind,
  scope: v.scope,
  percent: v.percent === null ? null : trimRate(v.percent),
  amount_minor: v.amount_minor?.toString() ?? null,
  currency: v.currency,
  conditions: v.conditions,
});

const DETAIL = `id::text, status, lower(valid_during) AS valid_from, upper(valid_during) AS valid_until, kind, scope, percent::text AS percent, amount_minor, currency, conditions`;

export async function getPromotion(tx: Tx, p: Principal, id: string) {
  const pr = await promotion(tx, id);
  await authorize(tx, p, pr.merchant_id, "read", "promotion");
  const versions = await tx.query<VersionDetail>(`SELECT ${DETAIL} FROM promotion_versions WHERE promotion_id = $1::uuid ORDER BY lower(valid_during), id`, [id]);
  const any = await tx.query(`SELECT 1 FROM promotion_codes WHERE promotion_id = $1::uuid LIMIT 1`, [id]);
  return { ...pr, versions: versions.rows.map((v) => versionDetail(id, v)), automatic: any.rowCount === 0 };
}

const CODE_PAGE = 200;

/**
 * A promotion's codes, a page at a time in code order (keyset on code_key, served by
 * promotion_codes_by_promotion). Merchandisers only: a code is as good as a discount to whoever reads it.
 */
export async function listCodes(tx: Tx, p: Principal, id: string, after: string | undefined) {
  const pr = await promotion(tx, id);
  await authorize(tx, p, pr.merchant_id, MERCHANDISERS, "promotion", false);
  const res = await tx.query<{ id: string; code: string; code_key: string; single_use: boolean; status: string }>(
    `SELECT id::text, code::text, code_key, single_use, status FROM promotion_codes
      WHERE promotion_id = $1::uuid AND ($2::text IS NULL OR code_key > $2) ORDER BY code_key LIMIT ${CODE_PAGE + 1}`,
    [id, after === undefined ? null : after.toLowerCase()],
  );
  const page = res.rows.slice(0, CODE_PAGE);
  const last = page.at(-1);
  return {
    promotion_id: id,
    codes: page.map(({ code_key: _, ...c }) => c),
    next_after: res.rows.length > CODE_PAGE && last !== undefined ? last.code_key : null,
  };
}

async function promotionVersionOf(tx: Tx, id: string): Promise<{ v: Version; pr: PromotionRow }> {
  const v = await findVersion(tx, PROMOTION_VERSIONS, id);
  if (v === undefined) {
    throw notFound("promotion version");
  }
  return { v, pr: await promotion(tx, v.parentID) };
}

export async function createPromotionVersion(tx: Tx, p: Principal, promotionID: string, b: S.CreatePromotionVersion) {
  const pr = await promotion(tx, promotionID);
  await authorize(tx, p, pr.merchant_id, MERCHANDISERS, "promotion");
  const w = bounds(b);
  const res = await tx.query<{ id: string }>(
    `INSERT INTO promotion_versions (tenant_id, promotion_id, kind, scope, percent, amount_minor, currency, conditions, valid_during)
     VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7::jsonb, tstzrange($8::timestamptz, $9::timestamptz)) RETURNING id::text`,
    [promotionID, b.kind, b.scope, b.percent ?? null, b.amount_minor ?? null, b.currency ?? null, JSON.stringify(b.conditions), w.from, w.until],
  );
  const detail = await getPromotionVersion(tx, p, (res.rows[0] as { id: string }).id);
  await appendOutbox(tx, [versionAudit(p, pr, detail, "created")]);
  return detail;
}

/** What it gives and when. Its conditions may name hundreds of variants, so only which ones it has. */
const versionAudit = (p: Principal, pr: PromotionRow, d: Awaited<ReturnType<typeof getPromotionVersion>>, what: "created" | "published" | "retired", more: Record<string, unknown> = {}) =>
  audit(p, pr.merchant_id, {
    action: `promotion_version.${what}`,
    subjectType: "promotion_version",
    subjectID: d.id,
    details: {
      promotion_id: pr.id,
      kind: d.kind,
      scope: d.scope,
      percent: d.percent,
      amount_minor: d.amount_minor,
      currency: d.currency,
      conditions: Object.keys(d.conditions as object),
      valid_from: d.valid_from,
      valid_until: d.valid_until,
      ...more,
    },
  });

export async function getPromotionVersion(tx: Tx, p: Principal, id: string) {
  const { v, pr } = await promotionVersionOf(tx, id);
  await authorize(tx, p, pr.merchant_id, "read", "promotion version");
  const res = await tx.query<VersionDetail>(`SELECT ${DETAIL} FROM promotion_versions WHERE id = $1::uuid`, [v.id]);
  return versionDetail(pr.id, res.rows[0] as VersionDetail);
}

export async function publishPromotionVersion(tx: Tx, p: Principal, id: string, b: S.Publish) {
  const { v, pr } = await promotionVersionOf(tx, id);
  await authorize(tx, p, pr.merchant_id, MERCHANDISERS, "promotion version");
  const out = await publish(tx, PROMOTION_VERSIONS, v, b.supersedes_version_id);
  const detail = await getPromotionVersion(tx, p, id);
  const m = meta(p, pr.merchant_id);
  await appendOutbox(tx, [
    ...(out.superseded === undefined ? [] : [E.promotionDeactivated(m, { promotionId: pr.id, versionId: out.superseded.id, reason: "superseded" })]),
    E.promotionActivated(m, {
      promotionId: pr.id,
      versionId: v.id,
      kind: detail.kind,
      scope: detail.scope,
      stackingClass: pr.stacking_class,
      priority: pr.priority,
      validFrom: E.ts(out.version.validFrom),
      validUntil: E.ts(out.version.validUntil),
      supersededVersionId: out.superseded?.id ?? "",
    }),
    versionAudit(p, pr, detail, "published", { superseded_version_id: out.superseded?.id ?? null }),
  ]);
  return { ...detail, superseded_version_id: out.superseded?.id ?? null };
}

/** Ends a promotion early (WF-29 A2). Checkouts holding a quote that cites it keep it (INV-P-1). */
export async function retirePromotionVersion(tx: Tx, p: Principal, id: string) {
  const { v, pr } = await promotionVersionOf(tx, id);
  await authorize(tx, p, pr.merchant_id, MERCHANDISERS, "promotion version");
  await retire(tx, PROMOTION_VERSIONS, v);
  const detail = await getPromotionVersion(tx, p, id);
  await appendOutbox(tx, [
    E.promotionDeactivated(meta(p, pr.merchant_id), { promotionId: pr.id, versionId: v.id, reason: "retired" }),
    versionAudit(p, pr, detail, "retired"),
  ]);
  return detail;
}

export async function createCode(tx: Tx, p: Principal, promotionID: string, b: S.CreateCode) {
  const pr = await promotion(tx, promotionID);
  await authorize(tx, p, pr.merchant_id, MERCHANDISERS, "promotion");
  try {
    const res = await tx.query<{ id: string; code: string; single_use: boolean; status: string }>(
      `INSERT INTO promotion_codes (tenant_id, promotion_id, merchant_id, code, single_use)
       VALUES (app_current_tenant(), $1, $2, $3, $4) RETURNING id::text, code::text, single_use, status`,
      [promotionID, pr.merchant_id, b.code, b.single_use],
    );
    const c = res.rows[0] as { id: string; code: string; single_use: boolean; status: string };
    await appendOutbox(tx, [codeAudit(p, pr, c, "created")]);
    return { ...c, promotion_id: promotionID };
  } catch (err) {
    if (sqlState(err) === "23505" && constraintOf(err) === "promotion_codes_per_merchant") {
      throw conflict("code_taken", "the merchant already has that code, in some letter case");
    }
    throw err;
  }
}

/** Never the code: whoever reads the audit log could use it. */
const codeAudit = (p: Principal, pr: PromotionRow, c: { id: string; single_use: boolean }, what: "created" | "disabled") =>
  audit(p, pr.merchant_id, { action: `promotion_code.${what}`, subjectType: "promotion_code", subjectID: c.id, details: { promotion_id: pr.id, single_use: c.single_use } });

export async function disableCode(tx: Tx, p: Principal, codeID: string) {
  const res = await tx.query<{ promotion_id: string }>(`SELECT promotion_id::text FROM promotion_codes WHERE id = $1::uuid`, [codeID]);
  if (res.rows[0] === undefined) {
    throw notFound("promotion code");
  }
  const pr = await promotion(tx, res.rows[0].promotion_id);
  await authorize(tx, p, pr.merchant_id, MERCHANDISERS, "promotion code");
  const out = await tx.query<{ id: string; code: string; single_use: boolean; status: string; was: string }>(
    `UPDATE promotion_codes SET status = 'disabled' WHERE id = $1::uuid RETURNING id::text, code::text, single_use, status, old.status AS was`,
    [codeID],
  );
  const { was, ...c } = out.rows[0] as (typeof out.rows)[number];
  if (was !== "disabled") {
    await appendOutbox(tx, [codeAudit(p, pr, c, "disabled")]);
  }
  return { ...c, promotion_id: pr.id };
}
