// Who may do what. The database decides which merchants' tickets a caller sees (INV-SUP-5): every transaction
// names its principal, and row-level security applies that principal's live role bindings. What is out of
// scope is not there, so it answers 404 without this code having to remember to ask. The checks below only
// add what the row alone cannot say: that a role is missing (403), and that a person must act.
//
// Support's own work (the storefront, inbound mail, timers, consumers) runs as the service principal, which
// names the merchant it works for.
import { inTenant, type Pool, type Tx, type TxOptions } from "@commerceos/runtime";
import { forbidden, notFound, type Principal } from "./model.js";

export const AGENTS = ["support_agent", "support_lead", "admin"] as const;
/** May change routing, SLA policies, macros, teams, mailboxes and articles, and merge or reassign others' work. */
export const LEADS = ["support_lead", "admin"] as const;

const setPrincipal = (tx: Tx, type: string, id: string, merchant: string) =>
  tx.query(`SELECT set_config('app.principal_type', $1, true), set_config('app.principal_id', $2, true), set_config('app.service_merchant', $3, true)`, [type, id, merchant]);

/** Runs fn as the caller: it sees and changes only its merchants' tickets. */
export function asPrincipal<T>(pool: Pool, p: Pick<Principal, "tenantID" | "type" | "id">, fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  return inTenant(
    pool,
    p.tenantID,
    async (tx) => {
      await setPrincipal(tx, p.type, p.id, "");
      return fn(tx);
    },
    opts,
  );
}

/** Runs fn as support itself, for one merchant. */
export function asService<T>(pool: Pool, tenantID: string, merchantID: string, fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  return inTenant(
    pool,
    tenantID,
    async (tx) => {
      await setPrincipal(tx, "service", "", merchantID);
      return fn(tx);
    },
    opts,
  );
}

/** As support itself over the whole tenant: only where the merchant is what is being looked up. */
export const asTenant = <T>(pool: Pool, tenantID: string, fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> => asService(pool, tenantID, "all", fn, opts);

/** The live roles a principal holds over a merchant; with null, those that cover the whole tenant. */
export async function rolesOver(tx: Tx, type: "user" | "api_key", id: string, merchantID: string | null): Promise<string[]> {
  const res = await tx.query<{ role: string }>(
    `SELECT DISTINCT role FROM replica_role_bindings
      WHERE principal_type = $1 AND principal_id = $2::uuid AND NOT revoked AND (merchant_id IS NULL OR merchant_id = $3::uuid)`,
    [type, id, merchantID],
  );
  return res.rows.map((r) => r.role);
}

/** A tenant-wide role covers every merchant there is; an ID that is none of the tenant's is not there. */
async function mustExist(tx: Tx, merchantID: string): Promise<void> {
  if ((await tx.query(`SELECT 1 FROM replica_merchants WHERE id = $1::uuid`, [merchantID])).rowCount === 0) {
    throw notFound("merchant");
  }
}

/** Throws unless the principal works on this merchant's support: 404, so it learns nothing about the merchant. */
export async function requireSupport(tx: Tx, p: Principal, merchantID: string): Promise<void> {
  const held = await rolesOver(tx, p.type, p.id, merchantID);
  if (!held.some((r) => (AGENTS as readonly string[]).includes(r))) {
    throw notFound("merchant");
  }
  await mustExist(tx, merchantID);
}

/** A lead or admin of the merchant; of the whole tenant for settings every merchant shares (null). */
export async function requireLead(tx: Tx, p: Principal, merchantID: string | null): Promise<void> {
  requireUser(p);
  const held = await rolesOver(tx, p.type, p.id, merchantID);
  if (merchantID !== null && !held.some((r) => (AGENTS as readonly string[]).includes(r))) {
    throw notFound("merchant");
  }
  if (!held.some((r) => (LEADS as readonly string[]).includes(r))) {
    throw forbidden(merchantID === null ? "settings shared by every merchant need a tenant-wide support_lead or admin" : "this needs support_lead or admin for the merchant");
  }
  if (merchantID !== null) {
    await mustExist(tx, merchantID);
  }
}

/** Tickets are worked by people. An API key, and so an AI agent, may read, and open a ticket (WF-34 A3). */
export function requireUser(p: Principal): void {
  if (p.type !== "user") {
    throw forbidden("a person does this: API keys and agents may only read, and open tickets");
  }
}

/** Whether this user can take the merchant's tickets. */
export async function canWork(tx: Tx, userID: string, merchantID: string): Promise<boolean> {
  return (await rolesOver(tx, "user", userID, merchantID)).some((r) => (AGENTS as readonly string[]).includes(r));
}

/** A merchant of the tenant that is not archived; its shoppers may still write while it is suspended. */
export async function requireMerchant(tx: Tx, merchantID: string): Promise<void> {
  const res = await tx.query(`SELECT 1 FROM replica_merchants WHERE id = $1::uuid AND status <> 'archived'`, [merchantID]);
  if (res.rowCount === 0) {
    throw notFound("merchant");
  }
}
