// Tenant creation by the installation operator (WF-02). The bootstrap token creates the first tenant
// and is then spent (platform_bootstrap), unless the operator re-enables it; the operator token
// creates further tenants (A1). Creation is idempotent per slug: the same slug with the same admin
// returns the existing tenant (without a new invitation); a different admin is 409
// tenant_slug_conflict. The admin starts `invited`; the invitation token is returned once.
import { RoleBindingChangedSchema, TenantCreatedSchema, TenantSettingsChangedSchema } from "@commerceos/contracts/platform/v1/events";
import { inTenant, sqlState, type Pool, type Tx } from "@commerceos/runtime";
import { v7 as uuidv7 } from "uuid";
import { Changes, EventType, type Actor } from "./events.js";
import { ApiError, OPERATOR_ID, type Operator } from "./model.js";
import { issueInvitation, type Invitation } from "./people.js";
import type { CreateTenant } from "./schemas.js";
import { settingsEvent } from "./tenancy.js";

export interface TenantCreated {
  created: boolean;
  tenant: { id: string; slug: string; name: string };
  admin: { user_id: string; email: string; status: string };
  invitation: Invitation | null;
}

async function lookup(pool: Pool, slug: string): Promise<string | undefined> {
  // The lookup runs before any tenant is set: auth_lookup_tenant is the one narrow cross-tenant read.
  const client = await pool.connect();
  try {
    const res = await client.query<{ tenant_id: string }>(`SELECT tenant_id::text FROM auth_lookup_tenant($1)`, [slug]);
    return res.rows[0]?.tenant_id;
  } finally {
    client.release();
  }
}

async function existing(pool: Pool, tenantID: string, body: CreateTenant): Promise<TenantCreated> {
  return inTenant(pool, tenantID, async (tx) => {
    const t = await tx.query<{ id: string; slug: string; name: string }>(`SELECT id::text, slug, name FROM tenants`);
    const admin = await tx.query<{ id: string; email: string; status: string }>(
      `SELECT u.id::text, u.email, u.status FROM users u
        WHERE u.email = $1 -- stored ASCII-lowered, like $1
          AND EXISTS (SELECT 1 FROM role_bindings b WHERE b.principal_type = 'user' AND b.principal_id = u.id
                         AND b.role = 'admin' AND b.merchant_id IS NULL AND b.revoked_at IS NULL)`,
      [body.admin_email],
    );
    const tenant = t.rows[0];
    const a = admin.rows[0];
    if (tenant === undefined || a === undefined) {
      throw new ApiError(409, "tenant_slug_conflict", `the slug ${body.slug} is taken`);
    }
    return { created: false, tenant, admin: { user_id: a.id, email: a.email, status: a.status }, invitation: null };
  });
}

/**
 * How the operator authenticated. The bootstrap token works until the first tenant exists (and for
 * an idempotent re-run that creates that same tenant), or always when the operator re-enabled it.
 */
export type Authority = "operator" | "bootstrap" | "bootstrap_reenabled";

/** WF-02 steps 1-2: the tenant, its settings, an invited admin and its tenant-wide admin binding. */
export async function createTenant(pool: Pool, op: Operator, body: CreateTenant, invitationTtlMs: number, authority: Authority): Promise<TenantCreated> {
  const found = await lookup(pool, body.slug);
  if (authority === "bootstrap") {
    const spent = await spentFor(pool);
    if (spent !== undefined) {
      if (found !== undefined && found === spent) {
        return existing(pool, found, body); // re-running the command that created the first tenant
      }
      throw new ApiError(403, "bootstrap_spent", "the bootstrap token created the first tenant; use the operator token");
    }
  }
  if (found !== undefined) {
    return existing(pool, found, body);
  }
  const tenantID = uuidv7();
  const actor: Actor = { tenantID, type: "system", id: `operator:${op.via}`, correlationID: op.correlationID, requestID: op.requestID, clientIP: op.clientIP };
  try {
    return await inTenant(pool, tenantID, async (tx) => create(tx, tenantID, actor, op, body, invitationTtlMs, authority));
  } catch (err) {
    if (sqlState(err) === "23505") {
      // Another request took the slug (idempotent retry), or the bootstrap token was spent meanwhile.
      const again = await lookup(pool, body.slug);
      if (again !== undefined) {
        return existing(pool, again, body);
      }
      if (authority === "bootstrap") {
        throw new ApiError(403, "bootstrap_spent", "the bootstrap token created the first tenant; use the operator token");
      }
    }
    throw err;
  }
}

async function create(tx: Tx, tenantID: string, actor: Actor, op: Operator, body: CreateTenant, ttlMs: number, authority: Authority): Promise<TenantCreated> {
  // The first tenant spends the bootstrap token whoever creates it (the operator token included), in
  // the same transaction: both happen, or neither. Re-enabled, the token creates more tenants and the
  // record keeps the first.
  const spent = await tx.query(`INSERT INTO platform_bootstrap (spent_for_tenant) VALUES ($1::uuid) ON CONFLICT DO NOTHING`, [tenantID]);
  if (spent.rowCount === 0 && authority === "bootstrap") {
    throw new ApiError(403, "bootstrap_spent", "the bootstrap token created the first tenant; use the operator token");
  }
  const t = await tx.query<Parameters<typeof settingsEvent>[0]>(
    `INSERT INTO tenants (id, slug, name) VALUES ($1::uuid, $2, $3)
     RETURNING id::text, slug, name, status, tolerance_ceiling_abs_minor, tolerance_ceiling_bps, require_rule_approval,
               financial_retention_years, version`,
    [tenantID, body.slug, body.name],
  );
  const tenant = t.rows[0] as Parameters<typeof settingsEvent>[0];
  await tx.query(`INSERT INTO audit_chain_heads (tenant_id) VALUES ($1::uuid)`, [tenantID]);
  const u = await tx.query<{ id: string; email: string; status: string }>(
    `INSERT INTO users (tenant_id, email, display_name, status) VALUES ($1::uuid, $2, $3, 'invited') RETURNING id::text, email, status`,
    [tenantID, body.admin_email, body.admin_display_name ?? body.admin_email],
  );
  const row = u.rows[0] as { id: string; email: string; status: string };
  const admin = { user_id: row.id, email: row.email, status: row.status };
  const b = await tx.query<{ id: string }>(
    `INSERT INTO role_bindings (tenant_id, principal_type, principal_id, role, granted_by)
     VALUES ($1::uuid, 'user', $2::uuid, 'admin', $3::uuid) RETURNING id::text`,
    [tenantID, admin.user_id, OPERATOR_ID],
  );
  const bindingID = (b.rows[0] as { id: string }).id;
  const invitation = await issueInvitation(tx, admin.user_id, null, ttlMs);
  await new Changes(actor)
    .tenancy(EventType.tenantCreated, TenantCreatedSchema, { tenantId: tenantID, slug: body.slug })
    .tenancy(EventType.tenantSettings, TenantSettingsChangedSchema, settingsEvent(tenant))
    .tenancy(EventType.roleBinding, RoleBindingChangedSchema, {
      bindingId: bindingID,
      principalType: "user",
      principalId: admin.user_id,
      role: "admin",
      merchantId: "",
      revoked: false,
      version: 1n,
    })
    .audit("tenant.created", "tenant", tenantID, { slug: body.slug, via: op.via })
    .audit("user.invited", "user", admin.user_id)
    .audit("role_binding.granted", "role_binding", bindingID, { principal_type: "user", principal_id: admin.user_id, role: "admin", merchant_id: null })
    .flush(tx);
  return { created: true, tenant: { id: tenantID, slug: tenant.slug, name: tenant.name }, admin, invitation };
}

/** The tenant the bootstrap token created, once it is spent. */
export async function spentFor(pool: Pool): Promise<string | undefined> {
  const res = await pool.query<{ spent_for_tenant: string }>(`SELECT spent_for_tenant::text FROM platform_bootstrap`);
  return res.rows[0]?.spent_for_tenant;
}
