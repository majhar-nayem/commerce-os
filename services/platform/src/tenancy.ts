// Tenant settings, merchants and the provider-account registry (WF-03), each change announced to the
// replicas (platform.tenancy.v1, full state + version) and audited in the same transaction.
import { MerchantChangedSchema, ProviderAccountChangedSchema, TenantSettingsChangedSchema } from "@commerceos/contracts/platform/v1/events";
import { constraintOf, sqlState, type Pool, type Tx } from "@commerceos/runtime";
import { ADMIN, KEY_MANAGERS, heldBy, covers, requireAny } from "./access.js";
import { Changes, EventType, type Actor } from "./events.js";
import { ApiError, UUID_RE, checkVersion, forbidden, notFound, requireCurrency, requireTimeZone, type Principal } from "./model.js";
import type { CreateAccount, CreateMerchant, UpdateMerchant, UpdateTenant } from "./schemas.js";

export function actorOf(p: Principal): Actor {
  return { tenantID: p.tenantID, type: p.type, id: p.id, correlationID: p.correlationID, requestID: p.requestID, clientIP: p.clientIP };
}

// ---------------------------------------------------------------------------------------------
// Tenant settings
// ---------------------------------------------------------------------------------------------

interface TenantRow {
  id: string;
  slug: string;
  name: string;
  status: string;
  tolerance_ceiling_abs_minor: bigint;
  tolerance_ceiling_bps: number;
  require_rule_approval: boolean;
  financial_retention_years: number;
  version: bigint;
}
const TENANT_COLS = `id::text, slug, name, status, tolerance_ceiling_abs_minor, tolerance_ceiling_bps, require_rule_approval,
  financial_retention_years, version`;

function tenantJSON(t: TenantRow) {
  return {
    id: t.id,
    slug: t.slug,
    name: t.name,
    status: t.status,
    tolerance_ceiling_abs_minor: t.tolerance_ceiling_abs_minor.toString(),
    tolerance_ceiling_bps: t.tolerance_ceiling_bps,
    require_rule_approval: t.require_rule_approval,
    financial_retention_years: t.financial_retention_years,
    version: Number(t.version),
  };
}

export function settingsEvent(t: TenantRow) {
  return {
    tenantId: t.id,
    status: t.status,
    toleranceCeilingAbsMinor: t.tolerance_ceiling_abs_minor,
    toleranceCeilingBps: t.tolerance_ceiling_bps,
    requireRuleApproval: t.require_rule_approval,
    version: t.version,
  };
}

export async function getTenant(tx: Tx, p: Principal) {
  const held = await heldBy(tx, p);
  if (held.length === 0) {
    throw forbidden("no role in this tenant");
  }
  const res = await tx.query<TenantRow>(`SELECT ${TENANT_COLS} FROM tenants`);
  const t = res.rows[0];
  if (t === undefined) {
    throw notFound("tenant");
  }
  return tenantJSON(t);
}

/**
 * Who is calling, in which tenant, and what they hold there: what a client needs before it can show
 * anything. It answers someone without a role too, who then knows whom to ask.
 */
export async function whoAmI(tx: Tx, p: Principal) {
  const held = await heldBy(tx, p);
  const tenant = (await tx.query<{ id: string; slug: string; name: string }>(`SELECT id::text, slug, name FROM tenants`)).rows[0];
  const user =
    p.type === "user"
      ? (await tx.query<{ email: string; display_name: string }>(`SELECT email, display_name FROM users WHERE id = $1::uuid`, [p.id])).rows[0]
      : undefined;
  return {
    principal: { type: p.type, id: p.id, email: user?.email ?? null, display_name: user?.display_name ?? null },
    tenant,
    roles: held.map((h) => ({ role: h.role, merchant_id: h.merchantID })),
  };
}

export async function updateTenant(tx: Tx, p: Principal, body: UpdateTenant) {
  await requireAny(tx, p, ADMIN, null);
  const cur = await tx.query<TenantRow>(`SELECT ${TENANT_COLS} FROM tenants FOR NO KEY UPDATE`);
  const t = cur.rows[0];
  if (t === undefined) {
    throw notFound("tenant");
  }
  checkVersion(t.version, body.version);
  const res = await tx.query<TenantRow>(
    `UPDATE tenants SET tolerance_ceiling_abs_minor = coalesce($1, tolerance_ceiling_abs_minor),
                        tolerance_ceiling_bps = coalesce($2, tolerance_ceiling_bps),
                        require_rule_approval = coalesce($3, require_rule_approval),
                        financial_retention_years = coalesce($4, financial_retention_years),
                        version = version + 1, updated_at = now()
      RETURNING ${TENANT_COLS}`,
    [body.tolerance_ceiling_abs_minor ?? null, body.tolerance_ceiling_bps ?? null, body.require_rule_approval ?? null, body.financial_retention_years ?? null],
  );
  const n = res.rows[0] as TenantRow;
  await new Changes(actorOf(p))
    .tenancy(EventType.tenantSettings, TenantSettingsChangedSchema, settingsEvent(n))
    .audit("tenant.settings_changed", "tenant", n.id, { before: tenantJSON(t), after: tenantJSON(n) })
    .flush(tx);
  return tenantJSON(n);
}

// ---------------------------------------------------------------------------------------------
// Merchants
// ---------------------------------------------------------------------------------------------

interface MerchantRow {
  id: string;
  name: string;
  timezone: string;
  reporting_currency: string;
  approval_threshold_minor: bigint;
  review_variance_threshold_minor: bigint;
  status: string;
  shop_handle: string | null;
  shop_url: string | null;
  version: bigint;
}
const MERCHANT_COLS = `id::text, name, timezone, reporting_currency, approval_threshold_minor, review_variance_threshold_minor, status, shop_handle, shop_url, version`;

function merchantJSON(m: MerchantRow) {
  return {
    id: m.id,
    name: m.name,
    timezone: m.timezone,
    reporting_currency: m.reporting_currency,
    approval_threshold_minor: m.approval_threshold_minor.toString(),
    review_variance_threshold_minor: m.review_variance_threshold_minor.toString(),
    status: m.status,
    shop_handle: m.shop_handle,
    shop_url: m.shop_url,
    version: Number(m.version),
  };
}

/** The only unique value of a merchant a caller chooses is its shop's name. */
async function shopNameFree<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    if (sqlState(err) === "23505") {
      throw new ApiError(409, "shop_handle_taken", "another shop has this handle: choose a different one");
    }
    throw err;
  }
}

function merchantEvent(m: MerchantRow) {
  return {
    merchantId: m.id,
    timezone: m.timezone,
    reportingCurrency: m.reporting_currency,
    approvalThresholdMinor: m.approval_threshold_minor,
    reviewVarianceThresholdMinor: m.review_variance_threshold_minor,
    status: m.status,
    version: m.version,
  };
}

/** A merchant the principal has some role over; 404 otherwise, so ids do not leak. */
async function loadMerchant(tx: Tx, p: Principal, id: string, lock: boolean): Promise<MerchantRow> {
  if (!UUID_RE.test(id)) {
    throw notFound("merchant");
  }
  const res = await tx.query<MerchantRow>(`SELECT ${MERCHANT_COLS} FROM merchants WHERE id = $1::uuid ${lock ? "FOR NO KEY UPDATE" : ""}`, [id]);
  const m = res.rows[0];
  if (m === undefined || !(await heldBy(tx, p)).some((h) => covers(h, id))) {
    throw notFound("merchant");
  }
  return m;
}

export async function createMerchant(tx: Tx, p: Principal, body: CreateMerchant) {
  await requireAny(tx, p, ADMIN, null);
  requireTimeZone("timezone", body.timezone);
  requireCurrency("reporting_currency", body.reporting_currency);
  const res = await shopNameFree(
    tx.query<MerchantRow>(
      `INSERT INTO merchants (tenant_id, name, timezone, reporting_currency, approval_threshold_minor, review_variance_threshold_minor, shop_handle, shop_url)
       VALUES (app_current_tenant(), $1, $2, $3, $4, $5, $6, $7) RETURNING ${MERCHANT_COLS}`,
      [body.name, body.timezone, body.reporting_currency, body.approval_threshold_minor, body.review_variance_threshold_minor, body.shop_handle ?? null, body.shop_url ?? null],
    ),
  );
  const m = res.rows[0] as MerchantRow;
  await new Changes(actorOf(p))
    .tenancy(EventType.merchant, MerchantChangedSchema, merchantEvent(m), m.id)
    .audit("merchant.created", "merchant", m.id, { after: merchantJSON(m) }, m.id)
    .flush(tx);
  return merchantJSON(m);
}

/**
 * Whose shop a handle names, for the edge: a shopper has no account and no tenant to name. Unknown,
 * suspended and never opened all look the same.
 */
export async function shopByHandle(pool: Pool, handle: string) {
  const res = await pool.query<{ tenant_id: string; merchant_id: string; name: string; currency: string }>(
    `SELECT tenant_id::text, merchant_id::text, name, currency FROM auth_lookup_shop($1)`,
    [handle],
  );
  const s = res.rows[0];
  if (s === undefined) {
    throw notFound("shop");
  }
  return { ...s, handle };
}

export async function listMerchants(tx: Tx, p: Principal) {
  const held = await heldBy(tx, p);
  // Scoped in SQL, so the limit applies to what the caller may see.
  const tenantWide = held.some((h) => h.merchantID === null);
  const scoped = held.flatMap((h) => (h.merchantID === null ? [] : [h.merchantID]));
  const res = tenantWide
    ? await tx.query<MerchantRow>(`SELECT ${MERCHANT_COLS} FROM merchants ORDER BY name, id LIMIT 1000`)
    : await tx.query<MerchantRow>(`SELECT ${MERCHANT_COLS} FROM merchants WHERE id = ANY($1::uuid[]) ORDER BY name, id LIMIT 1000`, [scoped]);
  return { merchants: res.rows.map(merchantJSON) };
}

export async function getMerchant(tx: Tx, p: Principal, id: string) {
  return merchantJSON(await loadMerchant(tx, p, id, false));
}

/**
 * The people who hold a role on the merchant, with their names and those roles, for everyone else who
 * does: whom to assign work to, and who wrote a comment. E-mail addresses stay with tenant admins.
 */
export async function listMembers(tx: Tx, p: Principal, id: string) {
  const m = await loadMerchant(tx, p, id, false);
  const res = await tx.query<{ id: string; display_name: string; roles: string[] }>(
    `SELECT u.id::text, u.display_name, array_agg(DISTINCT b.role ORDER BY b.role) AS roles
       FROM role_bindings b JOIN users u ON u.id = b.principal_id AND u.tenant_id = b.tenant_id
      WHERE b.principal_type = 'user' AND b.revoked_at IS NULL AND u.status = 'active'
        AND (b.merchant_id IS NULL OR b.merchant_id = $1::uuid)
      GROUP BY u.id, u.display_name ORDER BY u.display_name, u.id LIMIT 1000`,
    [m.id],
  );
  return { members: res.rows };
}

export async function updateMerchant(tx: Tx, p: Principal, id: string, body: UpdateMerchant) {
  const before = await loadMerchant(tx, p, id, true);
  // The thresholds decide when a merchant's changes need a second person: a merchant's own admin
  // does not set them.
  const thresholds = body.approval_threshold_minor !== undefined || body.review_variance_threshold_minor !== undefined;
  await requireAny(tx, p, ADMIN, thresholds ? null : id);
  checkVersion(before.version, body.version);
  if (body.timezone !== undefined) {
    requireTimeZone("timezone", body.timezone);
  }
  const res = await shopNameFree(
    tx.query<MerchantRow>(
      `UPDATE merchants SET name = coalesce($2, name), timezone = coalesce($3, timezone),
                            approval_threshold_minor = coalesce($4, approval_threshold_minor),
                            review_variance_threshold_minor = coalesce($5, review_variance_threshold_minor),
                            status = coalesce($6, status), shop_handle = CASE WHEN $7 THEN $8 ELSE shop_handle END,
                            shop_url = CASE WHEN $9 THEN $10 ELSE shop_url END,
                            version = version + 1, updated_at = now()
        WHERE id = $1::uuid RETURNING ${MERCHANT_COLS}`,
      [
        id,
        body.name ?? null,
        body.timezone ?? null,
        body.approval_threshold_minor ?? null,
        body.review_variance_threshold_minor ?? null,
        body.status ?? null,
        body.shop_handle !== undefined,
        body.shop_handle ?? null,
        body.shop_url !== undefined,
        body.shop_url ?? null,
      ],
    ),
  );
  const m = res.rows[0] as MerchantRow;
  await new Changes(actorOf(p))
    .tenancy(EventType.merchant, MerchantChangedSchema, merchantEvent(m), m.id)
    .audit("merchant.updated", "merchant", m.id, { before: merchantJSON(before), after: merchantJSON(m) }, m.id)
    .flush(tx);
  return merchantJSON(m);
}

// ---------------------------------------------------------------------------------------------
// Provider accounts (INV-T-3, INV-T-4)
// ---------------------------------------------------------------------------------------------

interface AccountRow {
  id: string;
  merchant_id: string;
  provider: string;
  account_kind: string;
  external_account_id: string;
  display_name: string;
  currency: string | null;
  settlement_tz: string | null;
  status: string;
  version: bigint;
}
const ACCOUNT_COLS = `id::text, merchant_id::text, provider, account_kind, external_account_id, display_name, currency,
  settlement_tz, status, version`;

function accountJSON(a: AccountRow) {
  return { ...a, version: Number(a.version) };
}

function accountEvent(a: AccountRow) {
  return {
    accountId: a.id,
    merchantId: a.merchant_id,
    provider: a.provider,
    accountKind: a.account_kind,
    currency: a.currency ?? "",
    settlementTz: a.settlement_tz ?? "",
    status: a.status,
    version: a.version,
  };
}

export async function registerAccount(tx: Tx, p: Principal, merchantID: string, body: CreateAccount) {
  const m = await loadMerchant(tx, p, merchantID, true);
  await requireAny(tx, p, KEY_MANAGERS, merchantID);
  if (m.status !== "active") {
    throw new ApiError(409, "invalid_state", `accounts are registered for active merchants; this one is ${m.status}`);
  }
  const money = body.account_kind !== "order_source";
  if (money && (body.currency === undefined || body.settlement_tz === undefined)) {
    throw new ApiError(422, "invalid_account", "a psp, wallet or bank account needs currency and settlement_tz");
  }
  if (body.currency !== undefined) {
    requireCurrency("currency", body.currency);
  }
  if (body.settlement_tz !== undefined) {
    requireTimeZone("settlement_tz", body.settlement_tz);
  }
  // A savepoint, so a duplicate leaves the transaction usable to name the existing account.
  await tx.query("SAVEPOINT register_account");
  try {
    const res = await tx.query<AccountRow>(
      `INSERT INTO provider_accounts (tenant_id, merchant_id, provider, account_kind, external_account_id, display_name, currency, settlement_tz)
       VALUES (app_current_tenant(), $1::uuid, $2, $3, $4, $5, $6, $7) RETURNING ${ACCOUNT_COLS}`,
      [merchantID, body.provider, body.account_kind, body.external_account_id, body.display_name, body.currency ?? null, body.settlement_tz ?? null],
    );
    const a = res.rows[0] as AccountRow;
    await new Changes(actorOf(p))
      .tenancy(EventType.providerAccount, ProviderAccountChangedSchema, accountEvent(a), merchantID)
      .audit("provider_account.registered", "provider_account", a.id, { after: accountJSON(a) }, merchantID)
      .flush(tx);
    return accountJSON(a);
  } catch (err) {
    if (sqlState(err) === "23505" && constraintOf(err) === "provider_accounts_tenant_id_provider_external_account_id_key") {
      await tx.query("ROLLBACK TO SAVEPOINT register_account");
      const existing = await tx.query<{ id: string; merchant_id: string }>(
        `SELECT id::text, merchant_id::text FROM provider_accounts WHERE provider = $1 AND external_account_id = $2`,
        [body.provider, body.external_account_id],
      );
      // Named only to someone who can see it: otherwise the answer would disclose another
      // merchant's account.
      const e = existing.rows[0];
      const visible = e !== undefined && (await heldBy(tx, p)).some((h) => covers(h, e.merchant_id));
      throw new ApiError(409, "account_exists", "this provider account is already registered (INV-T-4)", {
        existing_account_id: visible ? e.id : null,
      });
    }
    throw err;
  }
}

export async function listAccounts(tx: Tx, p: Principal, merchantID: string) {
  await loadMerchant(tx, p, merchantID, false);
  const res = await tx.query<AccountRow>(`SELECT ${ACCOUNT_COLS} FROM provider_accounts WHERE merchant_id = $1::uuid ORDER BY created_at, id`, [merchantID]);
  return { accounts: res.rows.map(accountJSON) };
}

export async function setAccountStatus(tx: Tx, p: Principal, id: string, version: number, status: "active" | "disabled") {
  if (!UUID_RE.test(id)) {
    throw notFound("provider account");
  }
  const cur = await tx.query<AccountRow>(`SELECT ${ACCOUNT_COLS} FROM provider_accounts WHERE id = $1::uuid FOR NO KEY UPDATE`, [id]);
  const before = cur.rows[0];
  if (before === undefined || !(await heldBy(tx, p)).some((h) => covers(h, before.merchant_id))) {
    throw notFound("provider account");
  }
  await requireAny(tx, p, KEY_MANAGERS, before.merchant_id);
  checkVersion(before.version, version);
  if (before.status === status) {
    return accountJSON(before);
  }
  const res = await tx.query<AccountRow>(
    `UPDATE provider_accounts SET status = $2, version = version + 1 WHERE id = $1::uuid RETURNING ${ACCOUNT_COLS}`,
    [id, status],
  );
  const a = res.rows[0] as AccountRow;
  await new Changes(actorOf(p))
    .tenancy(EventType.providerAccount, ProviderAccountChangedSchema, accountEvent(a), a.merchant_id)
    .audit(status === "disabled" ? "provider_account.disabled" : "provider_account.enabled", "provider_account", a.id, {}, a.merchant_id)
    .flush(tx);
  return accountJSON(a);
}
