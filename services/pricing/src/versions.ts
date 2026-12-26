// Publishing and retiring versions, shared by price lists, tax rules and promotions. A published
// version is frozen (0001's triggers) and never overlaps another published version of the same
// parent (its exclusion constraint), so "the rule at instant t" is never ambiguous. A published
// version's window cannot move, so a correction is a new version that supersedes the old one: both
// change in one transaction (WF-29 A1). Publishes of one parent queue on the parent's row lock, so
// the overlap check below and the constraint agree; a race the constraint still catches is a 409.
import { sqlState, type Tx } from "@commerceos/runtime";
import { conflict, notFound, unprocessable } from "./model.js";

export interface Kind {
  table: "price_list_versions" | "tax_rule_versions" | "promotion_versions";
  parentTable: "price_lists" | "tax_regions" | "promotions";
  parent: "price_list_id" | "tax_region_id" | "promotion_id";
  noun: string;
}

export const PRICE_LIST_VERSIONS: Kind = { table: "price_list_versions", parentTable: "price_lists", parent: "price_list_id", noun: "price-list version" };
export const TAX_RULE_VERSIONS: Kind = { table: "tax_rule_versions", parentTable: "tax_regions", parent: "tax_region_id", noun: "tax rule version" };
export const PROMOTION_VERSIONS: Kind = { table: "promotion_versions", parentTable: "promotions", parent: "promotion_id", noun: "promotion version" };

export interface Version {
  id: string;
  parentID: string;
  status: "draft" | "published" | "retired";
  validFrom: Date;
  validUntil: Date | null;
}

export interface Window {
  valid_from?: string | undefined;
  valid_until?: string | null | undefined;
}

/** The window as a tstzrange literal's bounds; until must come after from. */
export function bounds(w: Window): { from: Date; until: Date | null } {
  const from = w.valid_from === undefined ? new Date() : new Date(w.valid_from);
  const until = w.valid_until === undefined || w.valid_until === null ? null : new Date(w.valid_until);
  if (until !== null && until <= from) {
    throw unprocessable("invalid_window", "valid_until must be after valid_from");
  }
  return { from, until };
}

const COLUMNS = (k: Kind) =>
  `id::text, ${k.parent}::text AS parent_id, status, lower(valid_during) AS valid_from, upper(valid_during) AS valid_until`;

interface Row {
  id: string;
  parent_id: string;
  status: Version["status"];
  valid_from: Date;
  valid_until: Date | null;
}

const toVersion = (r: Row): Version => ({ id: r.id, parentID: r.parent_id, status: r.status, validFrom: r.valid_from, validUntil: r.valid_until });

export async function findVersion(tx: Tx, k: Kind, id: string): Promise<Version | undefined> {
  const res = await tx.query<Row>(`SELECT ${COLUMNS(k)} FROM ${k.table} WHERE id = $1::uuid`, [id]);
  return res.rows[0] === undefined ? undefined : toVersion(res.rows[0]);
}

/** Locks the parent (queueing every publish of it), then the version. */
async function lockForChange(tx: Tx, k: Kind, v: Version): Promise<Version> {
  // NO KEY UPDATE: publishes of one parent still queue, but new codes and versions (whose foreign
  // keys take KEY SHARE on the parent) are not blocked behind them.
  await tx.query(`SELECT 1 FROM ${k.parentTable} WHERE id = $1::uuid FOR NO KEY UPDATE`, [v.parentID]);
  const res = await tx.query<Row>(`SELECT ${COLUMNS(k)} FROM ${k.table} WHERE id = $1::uuid FOR UPDATE`, [v.id]);
  const row = res.rows[0];
  if (row === undefined) {
    throw notFound(k.noun);
  }
  return toVersion(row);
}

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

export interface Published {
  version: Version;
  superseded: Version | undefined;
}

/**
 * Publishes a draft. `supersedes` names a published version of the same parent to retire in the
 * same transaction; any other published version whose window overlaps is a 409 that names it.
 */
export async function publish(tx: Tx, k: Kind, draft: Version, supersedes: string | undefined): Promise<Published> {
  const v = await lockForChange(tx, k, draft);
  if (v.status !== "draft") {
    throw conflict("not_draft", `this ${k.noun} is ${v.status}; only a draft can be published`);
  }
  let superseded: Version | undefined;
  if (supersedes !== undefined) {
    const s = await findVersion(tx, k, supersedes);
    if (s === undefined || s.parentID !== v.parentID) {
      throw unprocessable("invalid_supersedes", `supersedes_version_id must name a published ${k.noun} of the same parent`);
    }
    superseded = await lockForChange(tx, k, s);
    if (superseded.status !== "published") {
      throw conflict("not_published", `the ${k.noun} to supersede is ${superseded.status}`);
    }
    await tx.query(`UPDATE ${k.table} SET status = 'retired', retired_at = now() WHERE id = $1::uuid`, [superseded.id]);
  }
  const clash = await tx.query<{ id: string; valid_from: Date; valid_until: Date | null }>(
    `SELECT id::text, lower(valid_during) AS valid_from, upper(valid_during) AS valid_until FROM ${k.table}
      WHERE ${k.parent} = $1::uuid AND status = 'published' AND id <> $2::uuid
        AND valid_during && tstzrange($3::timestamptz, $4::timestamptz)
      ORDER BY lower(valid_during)`,
    [v.parentID, v.id, v.validFrom, v.validUntil],
  );
  if (clash.rows.length > 0) {
    throw conflict("version_overlap", `the window overlaps a published ${k.noun}: supersede it or choose another window`, {
      clashing: clash.rows.map((r) => ({ version_id: r.id, valid_from: iso(r.valid_from), valid_until: iso(r.valid_until) })),
    });
  }
  // The parent lock makes the check above exact; the exclusion constraint is the backstop, and its
  // refusal aborts the transaction, so it is only translated, never recovered from.
  try {
    await tx.query(`UPDATE ${k.table} SET status = 'published', published_at = now() WHERE id = $1::uuid`, [v.id]);
  } catch (err) {
    if (sqlState(err) === "23P01") {
      throw conflict("version_overlap", `the window overlaps a published ${k.noun}`);
    }
    throw err;
  }
  return { version: { ...v, status: "published" }, superseded };
}

/** Retires a published version (a promotion that ends early, WF-29 A2). */
export async function retire(tx: Tx, k: Kind, published: Version): Promise<Version> {
  const v = await lockForChange(tx, k, published);
  if (v.status !== "published") {
    throw conflict("not_published", `this ${k.noun} is ${v.status}; only a published one can be retired`);
  }
  await tx.query(`UPDATE ${k.table} SET status = 'retired', retired_at = now() WHERE id = $1::uuid`, [v.id]);
  return { ...v, status: "retired" };
}

export function versionView(v: Version): Record<string, unknown> {
  return { id: v.id, status: v.status, valid_from: v.validFrom.toISOString(), valid_until: iso(v.validUntil) };
}
