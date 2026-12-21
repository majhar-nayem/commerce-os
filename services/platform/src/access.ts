// Authorisation inside platform, from its own (authoritative) role bindings. A binding with no
// merchant covers the whole tenant; a merchant-scoped one covers that merchant only. Ranks implement
// INV-T-6: nobody grants a role ranked above the highest role they hold over the same scope.
import type { Tx } from "@commerceos/runtime";
import { forbidden, type Principal } from "./model.js";

export interface Held {
  role: string;
  merchantID: string | null;
  rank: number;
}

/** The principal's active bindings, with each role's rank. */
export async function heldBy(tx: Tx, p: Pick<Principal, "type" | "id">): Promise<Held[]> {
  const res = await tx.query<{ role: string; merchant_id: string | null; rank: number }>(
    `SELECT b.role, b.merchant_id::text, r.rank FROM role_bindings b JOIN roles r ON r.name = b.role
      WHERE b.principal_type = $1 AND b.principal_id = $2::uuid AND b.revoked_at IS NULL`,
    [p.type, p.id],
  );
  return res.rows.map((r) => ({ role: r.role, merchantID: r.merchant_id, rank: r.rank }));
}

/**
 * Holds the principal and its active bindings still (FOR SHARE) until the transaction ends, so what
 * they may do cannot be revoked between the check and the change it allows (a grant, a new key).
 */
export async function lockPrincipal(tx: Tx, p: Pick<Principal, "type" | "id">): Promise<void> {
  const table = p.type === "user" ? "users" : "api_keys";
  await tx.query(`SELECT 1 FROM ${table} WHERE id = $1::uuid FOR SHARE`, [p.id]);
  await tx.query(`SELECT 1 FROM role_bindings WHERE principal_type = $1 AND principal_id = $2::uuid AND revoked_at IS NULL FOR SHARE`, [
    p.type,
    p.id,
  ]);
}

/** Whether a binding reaches `merchantID` (null: the tenant as a whole, which only tenant-wide bindings reach). */
export function covers(h: Held, merchantID: string | null): boolean {
  return h.merchantID === null || h.merchantID === merchantID;
}

/** The highest rank the principal holds over the scope; 0 when none. */
export function rankOver(held: readonly Held[], merchantID: string | null): number {
  return held.filter((h) => covers(h, merchantID)).reduce((m, h) => Math.max(m, h.rank), 0);
}

export function hasAny(held: readonly Held[], roles: readonly string[], merchantID: string | null): boolean {
  return held.some((h) => roles.includes(h.role) && covers(h, merchantID));
}

/** Throws 403 unless the principal holds one of `roles` over the scope. */
export async function requireAny(tx: Tx, p: Principal, roles: readonly string[], merchantID: string | null): Promise<Held[]> {
  const held = await heldBy(tx, p);
  if (!hasAny(held, roles, merchantID)) {
    throw forbidden(`this needs one of ${roles.join(", ")}${merchantID === null ? " for the whole tenant" : " for this merchant"}`);
  }
  return held;
}

/** The rank of a role in the catalogue, or undefined for an unknown role. */
export async function rankOf(tx: Tx, role: string): Promise<number | undefined> {
  const res = await tx.query<{ rank: number }>(`SELECT rank FROM roles WHERE name = $1`, [role]);
  return res.rows[0]?.rank;
}

export const ADMIN = ["admin"] as const;
export const KEY_MANAGERS = ["admin", "integrator"] as const;
