// Who may do what, from the tenancy replica (platform is authoritative; pricing reads its copy).
// A binding with no merchant covers the whole tenant. A caller with no role over the merchant gets
// 404, so it learns nothing about which merchants or resources exist; one who may read but not
// write gets 403. Writes also need the merchant to be active: a suspended merchant's pricing is
// frozen, while quotes for carts already on the way keep working (WF-03 A2 in platform).
import type { Tx } from "@commerceos/runtime";
import { ApiError, forbidden, notFound, type Principal } from "./model.js";

/** May manage prices, tax, shipping and promotions. */
export const MERCHANDISERS = ["admin", "merchandiser"] as const;
/** May issue gift cards and see stored-value ledgers. */
export const ADMINS = ["admin"] as const;
export type Need = "read" | readonly string[];

/** The roles the principal holds over the merchant (tenant-wide ones included). */
export async function rolesOver(tx: Tx, p: Principal, merchantID: string): Promise<string[]> {
  const res = await tx.query<{ role: string }>(
    `SELECT DISTINCT role FROM replica_role_bindings
      WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked
        AND (merchant_id IS NULL OR merchant_id = $3::uuid)`,
    [p.type, p.id, merchantID],
  );
  return res.rows.map((r) => r.role);
}

/** The merchant's status in the replica, or "" when it is unknown. */
export async function merchantStatus(tx: Tx, merchantID: string): Promise<string> {
  const res = await tx.query<{ status: string }>(`SELECT status FROM replica_merchants WHERE id = $1::uuid`, [merchantID]);
  return res.rows[0]?.status ?? "";
}

/**
 * Throws unless the principal may act on the merchant: 404 `what` without any role or when the
 * merchant is unknown, 403 without one of `need`, 409 merchant_inactive for a write to a merchant
 * that is not active. `write` false gates a read on a role (a stored-value ledger) without the
 * merchant check.
 */
export async function authorize(tx: Tx, p: Principal, merchantID: string, need: Need, what: string, write = need !== "read"): Promise<void> {
  const held = await rolesOver(tx, p, merchantID);
  const status = await merchantStatus(tx, merchantID);
  if (held.length === 0 || status === "") {
    throw notFound(what);
  }
  if (need === "read") {
    return;
  }
  if (!held.some((r) => need.includes(r))) {
    throw forbidden(`this needs one of ${need.join(", ")} for this merchant`);
  }
  if (write && status !== "active") {
    throw new ApiError(409, "merchant_inactive", `the merchant is ${status}: its pricing cannot change`);
  }
}

/** Whether the principal still holds any role in the tenant: a stored answer is replayed only then. */
export async function hasAnyRole(tx: Tx, p: Principal): Promise<boolean> {
  const res = await tx.query(`SELECT 1 FROM replica_role_bindings WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked LIMIT 1`, [p.type, p.id]);
  return res.rowCount === 1;
}
