// Who may do what, from the tenancy replica (platform is authoritative; orders reads its copy). A binding
// with no merchant covers the whole tenant. A caller with no role over the merchant gets 404, so it learns
// nothing about which orders exist; one who may read but not act gets 403.
//
// Only users act. An API key, and so an AI agent, may read: money and goods move on a person's decision.
// A suspended merchant's orders stay workable, since its shoppers are still owed their goods or money.
import type { Tx } from "@commerceos/runtime";
import { forbidden, notFound, type Principal } from "./model.js";

/** May cancel orders and run returns. */
export const MANAGERS = ["admin", "order_manager"] as const;
/** May ask for a refund; whether it needs a second person is the database's policy (INV-O-5). */
export const REFUNDERS = ["admin", "order_manager", "support_agent", "support_lead"] as const;
/** May decide a refund somebody else asked for. */
export const APPROVERS = ["admin", "approver"] as const;
/** May receive and inspect returned goods. */
export const RECEIVERS = ["admin", "order_manager", "fulfilment_operator", "inventory_manager"] as const;
/** May see who the shopper is and where they live. */
export const CONTACT_READERS = ["admin", "order_manager", "fulfilment_operator", "support_agent", "support_lead"] as const;
/** May turn a reconciliation exception into a refund (the exceptions service's own work roles). */
export const RESOLVERS = ["admin", "approver", "reconciler"] as const;

export type Need = "read" | readonly string[];

/** The roles the principal holds over the merchant (tenant-wide ones included). */
async function rolesOver(tx: Tx, p: Pick<Principal, "type" | "id">, merchantID: string): Promise<string[]> {
  const res = await tx.query<{ role: string }>(
    `SELECT DISTINCT role FROM replica_role_bindings
      WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked
        AND (merchant_id IS NULL OR merchant_id = $3::uuid)`,
    [p.type, p.id, merchantID],
  );
  return res.rows.map((r) => r.role);
}

/** Throws unless the principal may do this for the merchant. `read` false marks an action. */
export async function authorize(tx: Tx, p: Pick<Principal, "type" | "id">, merchantID: string, need: Need, what: string, read = need === "read"): Promise<void> {
  const held = await rolesOver(tx, p, merchantID);
  if (held.length === 0) {
    throw notFound(what);
  }
  if (!read && p.type !== "user") {
    throw forbidden("a person decides this: API keys and agents may only read");
  }
  if (need !== "read" && !held.some((r) => need.includes(r))) {
    throw forbidden(`this needs one of ${need.join(", ")} for this merchant`);
  }
}

/** Whether the principal still holds any role in the tenant: a stored answer is replayed only then. */
export async function hasAnyRole(tx: Tx, p: Principal): Promise<boolean> {
  const res = await tx.query(`SELECT 1 FROM replica_role_bindings WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked LIMIT 1`, [p.type, p.id]);
  return res.rowCount === 1;
}
