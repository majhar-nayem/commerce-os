// Users, invitations, role bindings and API keys (WF-02, WF-04). Every grant and revocation is
// audited (grantor, grantee, role, scope) and replicated to every service (platform.tenancy.v1), so
// a revoked role stops working everywhere once the replicas apply it.
//
// INV-T-5 (a tenant keeps an active tenant-wide admin) is a deferred constraint trigger: it runs at
// commit, so a transaction may swap admins; a commit that would leave none fails with 23514 and the
// API answers 409 last_admin. INV-T-6 (nobody grants above their own rank) is checked here, against
// the highest rank the actor holds over the same scope.
import { RoleBindingChangedSchema } from "@commerceos/contracts/platform/v1/events";
import { constraintOf, sqlState, type Tx } from "@commerceos/runtime";
import { ADMIN, KEY_MANAGERS, hasAny, heldBy, lockPrincipal, rankOf, rankOver, requireAny, type Held } from "./access.js";
import { Changes, EventType } from "./events.js";
import { ApiError, UUID_RE, forbidden, notFound, type Principal } from "./model.js";
import type { CreateApiKey, Grant, InviteUser } from "./schemas.js";
import { newApiKey, newInvitationToken } from "./secrets.js";
import { actorOf } from "./tenancy.js";

// ---------------------------------------------------------------------------------------------
// Role bindings
// ---------------------------------------------------------------------------------------------

interface BindingRow {
  id: string;
  principal_type: "user" | "api_key";
  principal_id: string;
  role: string;
  merchant_id: string | null;
  granted_by: string;
  granted_at: Date;
  revoked_at: Date | null;
}
const BINDING_COLS = `id::text, principal_type, principal_id::text, role, merchant_id::text, granted_by::text, granted_at, revoked_at`;

function bindingJSON(b: BindingRow) {
  return { ...b, granted_at: b.granted_at.toISOString(), revoked_at: b.revoked_at?.toISOString() ?? null };
}

function bindingEvent(b: BindingRow) {
  return {
    bindingId: b.id,
    principalType: b.principal_type,
    principalId: b.principal_id,
    role: b.role,
    merchantId: b.merchant_id ?? "",
    revoked: b.revoked_at !== null,
    version: b.revoked_at === null ? 1n : 2n,
  };
}

/** INV-T-6: the role is known and ranked no higher than what the actor holds over the scope. */
async function checkGrantable(tx: Tx, held: readonly Held[], role: string, merchantID: string | null): Promise<void> {
  const rank = await rankOf(tx, role);
  if (rank === undefined) {
    throw new ApiError(422, "unknown_role", `no role named ${role}`);
  }
  if (rank > rankOver(held, merchantID)) {
    throw forbidden(`you cannot grant ${role}: it is ranked above every role you hold over this scope (INV-T-6)`);
  }
}

async function insertBinding(tx: Tx, changes: Changes, grantor: Principal, principalType: string, principalID: string, role: string, merchantID: string | null): Promise<BindingRow> {
  await tx.query("SAVEPOINT grant_role");
  try {
    const res = await tx.query<BindingRow>(
      `INSERT INTO role_bindings (tenant_id, principal_type, principal_id, role, merchant_id, granted_by)
       VALUES (app_current_tenant(), $1, $2::uuid, $3, $4::uuid, $5::uuid) RETURNING ${BINDING_COLS}`,
      [principalType, principalID, role, merchantID, grantor.id],
    );
    const b = res.rows[0] as BindingRow;
    changes
      .tenancy(EventType.roleBinding, RoleBindingChangedSchema, bindingEvent(b), merchantID ?? "")
      .audit("role_binding.granted", "role_binding", b.id, { principal_type: principalType, principal_id: principalID, role, merchant_id: merchantID }, merchantID ?? "");
    return b;
  } catch (err) {
    if (sqlState(err) === "23505" && constraintOf(err) === "role_bindings_one_active") {
      await tx.query("ROLLBACK TO SAVEPOINT grant_role");
      throw new ApiError(409, "already_granted", `${principalType} ${principalID} already holds ${role} over this scope`);
    }
    if (sqlState(err) === "23503") {
      await tx.query("ROLLBACK TO SAVEPOINT grant_role");
      throw notFound("merchant");
    }
    throw err;
  }
}

export async function grant(tx: Tx, p: Principal, body: Grant) {
  const scope = body.merchant_id ?? null;
  await lockPrincipal(tx, p);
  const held = await requireAny(tx, p, ADMIN, scope);
  await checkGrantable(tx, held, body.role, scope);
  if (body.principal_type === "user") {
    // Locked like disableUser locks it, so a grant cannot slip in after a concurrent disable revoked
    // everything.
    const u = await tx.query<{ status: string }>(`SELECT status FROM users WHERE id = $1::uuid FOR NO KEY UPDATE`, [body.principal_id]);
    if (u.rows[0] === undefined) {
      throw notFound("user");
    }
    if (u.rows[0].status === "disabled") {
      throw new ApiError(409, "invalid_state", "a disabled user cannot be granted roles");
    }
  } else {
    const k = await tx.query<{ usable: boolean }>(
      `SELECT revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AS usable FROM api_keys WHERE id = $1::uuid FOR NO KEY UPDATE`,
      [body.principal_id],
    );
    if (k.rows[0] === undefined) {
      throw notFound("API key");
    }
    if (!k.rows[0].usable) {
      throw new ApiError(409, "invalid_state", "a revoked or expired API key cannot be granted roles");
    }
  }
  const changes = new Changes(actorOf(p));
  const b = await insertBinding(tx, changes, p, body.principal_type, body.principal_id, body.role, scope);
  await changes.flush(tx);
  return bindingJSON(b);
}

async function revokeBindings(tx: Tx, changes: Changes, by: Principal, where: string, args: unknown[]): Promise<BindingRow[]> {
  const res = await tx.query<BindingRow>(
    `UPDATE role_bindings SET revoked_at = now(), revoked_by = $${args.length + 1}::uuid
      WHERE revoked_at IS NULL AND ${where} RETURNING ${BINDING_COLS}`,
    [...args, by.id],
  );
  for (const b of res.rows) {
    changes
      .tenancy(EventType.roleBinding, RoleBindingChangedSchema, bindingEvent(b), b.merchant_id ?? "")
      .audit("role_binding.revoked", "role_binding", b.id, { principal_type: b.principal_type, principal_id: b.principal_id, role: b.role, merchant_id: b.merchant_id }, b.merchant_id ?? "");
  }
  return res.rows;
}

export async function revoke(tx: Tx, p: Principal, id: string) {
  if (!UUID_RE.test(id)) {
    throw notFound("role binding");
  }
  const cur = await tx.query<BindingRow>(`SELECT ${BINDING_COLS} FROM role_bindings WHERE id = $1::uuid FOR UPDATE`, [id]);
  const b = cur.rows[0];
  const held = await heldBy(tx, p);
  if (b === undefined || !hasAny(held, ADMIN, b.merchant_id)) {
    throw notFound("role binding");
  }
  if (b.revoked_at !== null) {
    return bindingJSON(b);
  }
  // Symmetric to INV-T-6: nobody takes away a role ranked above their own.
  await checkGrantable(tx, held, b.role, b.merchant_id);
  const changes = new Changes(actorOf(p));
  const [done] = await revokeBindings(tx, changes, p, `id = $1::uuid`, [id]);
  await changes.flush(tx);
  return bindingJSON(done as BindingRow);
}

export async function listBindings(tx: Tx, p: Principal, q: { principal_type?: string | undefined; principal_id?: string | undefined }) {
  const held = await heldBy(tx, p);
  if (!held.some((h) => h.role === "admin")) {
    throw forbidden("listing role bindings needs admin");
  }
  const where = ["revoked_at IS NULL"];
  const args: unknown[] = [];
  // An admin of some merchants sees those merchants' bindings only; scoped in SQL so the limit
  // applies to what they may see.
  if (!hasAny(held, ADMIN, null)) {
    args.push(held.flatMap((h) => (h.role === "admin" && h.merchantID !== null ? [h.merchantID] : [])));
    where.push(`merchant_id = ANY($${args.length}::uuid[])`);
  }
  if (q.principal_type !== undefined) {
    if (q.principal_type !== "user" && q.principal_type !== "api_key") {
      throw new ApiError(400, "invalid_request", "principal_type is user or api_key");
    }
    args.push(q.principal_type);
    where.push(`principal_type = $${args.length}`);
  }
  if (q.principal_id !== undefined) {
    if (!UUID_RE.test(q.principal_id)) {
      throw new ApiError(400, "invalid_request", "principal_id is a UUID");
    }
    args.push(q.principal_id);
    where.push(`principal_id = $${args.length}::uuid`);
  }
  const res = await tx.query<BindingRow>(`SELECT ${BINDING_COLS} FROM role_bindings WHERE ${where.join(" AND ")} ORDER BY granted_at, id LIMIT 1000`, args);
  return { role_bindings: res.rows.map(bindingJSON) };
}

// ---------------------------------------------------------------------------------------------
// Users and invitations
// ---------------------------------------------------------------------------------------------

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  status: string;
  oidc_issuer: string | null;
  created_at: Date;
  last_login_at: Date | null;
}
const USER_COLS = `id::text, email, display_name, status, oidc_issuer, created_at, last_login_at`;

function userJSON(u: UserRow) {
  return { ...u, created_at: u.created_at.toISOString(), last_login_at: u.last_login_at?.toISOString() ?? null };
}

export interface Invitation {
  token: string;
  expires_at: string;
}

/** Revokes the user's open invitation, if any, and issues a new one. */
export async function issueInvitation(tx: Tx, userID: string, createdBy: string | null, ttlMs: number): Promise<Invitation> {
  await tx.query(
    `UPDATE user_invitations SET revoked_at = now() WHERE user_id = $1::uuid AND accepted_at IS NULL AND revoked_at IS NULL`,
    [userID],
  );
  const { token, hash } = newInvitationToken();
  const res = await tx.query<{ expires_at: Date }>(
    `INSERT INTO user_invitations (tenant_id, user_id, token_hash, created_by, expires_at)
     VALUES (app_current_tenant(), $1::uuid, $2, $3::uuid, now() + make_interval(secs => $4::double precision / 1000))
     RETURNING expires_at`,
    [userID, hash, createdBy, ttlMs],
  );
  return { token, expires_at: (res.rows[0] as { expires_at: Date }).expires_at.toISOString() };
}

// Users belong to the tenant, not to a merchant: managing them needs a tenant-wide admin.
export async function inviteUser(tx: Tx, p: Principal, body: InviteUser, ttlMs: number) {
  await requireAny(tx, p, ADMIN, null);
  await tx.query("SAVEPOINT invite_user");
  let u: UserRow;
  try {
    const res = await tx.query<UserRow>(
      `INSERT INTO users (tenant_id, email, display_name, status) VALUES (app_current_tenant(), $1, $2, 'invited') RETURNING ${USER_COLS}`,
      [body.email, body.display_name],
    );
    u = res.rows[0] as UserRow;
  } catch (err) {
    if (sqlState(err) === "23505") {
      await tx.query("ROLLBACK TO SAVEPOINT invite_user");
      throw new ApiError(409, "user_exists", "a user with this e-mail address already exists in the tenant");
    }
    throw err;
  }
  const invitation = await issueInvitation(tx, u.id, p.id, ttlMs);
  // The audit entry names the user by id only: e-mail addresses stay out of the audit chain.
  await new Changes(actorOf(p)).audit("user.invited", "user", u.id).flush(tx);
  return { user: userJSON(u), invitation };
}

export async function reissueInvitation(tx: Tx, p: Principal, userID: string, ttlMs: number) {
  await requireAny(tx, p, ADMIN, null);
  if (!UUID_RE.test(userID)) {
    throw notFound("user");
  }
  const res = await tx.query<UserRow>(`SELECT ${USER_COLS} FROM users WHERE id = $1::uuid FOR NO KEY UPDATE`, [userID]);
  const u = res.rows[0];
  if (u === undefined) {
    throw notFound("user");
  }
  if (u.status !== "invited") {
    throw new ApiError(409, "invalid_state", `only an invited user gets a new invitation; this one is ${u.status}`);
  }
  const invitation = await issueInvitation(tx, u.id, p.id, ttlMs);
  await new Changes(actorOf(p)).audit("user.invitation_reissued", "user", u.id).flush(tx);
  return { user: userJSON(u), invitation };
}

export async function listUsers(tx: Tx, p: Principal) {
  await requireAny(tx, p, ADMIN, null);
  const res = await tx.query<UserRow>(`SELECT ${USER_COLS} FROM users ORDER BY lower(email), id LIMIT 1000`);
  return { users: res.rows.map(userJSON) };
}

/** Disables a user: every role binding is revoked with it, so INV-T-5 also guards the last admin. */
export async function disableUser(tx: Tx, p: Principal, userID: string) {
  if (!UUID_RE.test(userID)) {
    throw notFound("user");
  }
  await requireAny(tx, p, ADMIN, null);
  const res = await tx.query<UserRow>(`SELECT ${USER_COLS} FROM users WHERE id = $1::uuid FOR NO KEY UPDATE`, [userID]);
  const u = res.rows[0];
  if (u === undefined) {
    throw notFound("user");
  }
  if (u.status === "disabled") {
    return userJSON(u);
  }
  const changes = new Changes(actorOf(p));
  await revokeBindings(tx, changes, p, `principal_type = 'user' AND principal_id = $1::uuid`, [userID]);
  await tx.query(`UPDATE user_invitations SET revoked_at = now() WHERE user_id = $1::uuid AND accepted_at IS NULL AND revoked_at IS NULL`, [userID]);
  const done = await tx.query<UserRow>(`UPDATE users SET status = 'disabled' WHERE id = $1::uuid RETURNING ${USER_COLS}`, [userID]);
  changes.audit("user.disabled", "user", userID);
  await changes.flush(tx);
  return userJSON(done.rows[0] as UserRow);
}

// ---------------------------------------------------------------------------------------------
// API keys (INV-T-7)
// ---------------------------------------------------------------------------------------------

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  created_by: string;
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
}
const KEY_COLS = `id::text, name, prefix, created_by::text, created_at, expires_at, last_used_at, revoked_at`;
const MAX_KEY_LIFETIME_MS = 366 * 86_400_000;

function keyJSON(k: KeyRow, roles: { role: string; merchant_id: string | null }[]) {
  return {
    ...k,
    created_at: k.created_at.toISOString(),
    expires_at: k.expires_at?.toISOString() ?? null,
    last_used_at: k.last_used_at?.toISOString() ?? null,
    revoked_at: k.revoked_at?.toISOString() ?? null,
    roles,
  };
}

export async function createApiKey(tx: Tx, p: Principal, body: CreateApiKey, env: string, pepper: Buffer, now: Date) {
  await lockPrincipal(tx, p);
  const held = await heldBy(tx, p);
  for (const r of body.roles) {
    const scope = r.merchant_id ?? null;
    if (!hasAny(held, KEY_MANAGERS, scope)) {
      throw forbidden(`creating API keys needs admin or integrator${scope === null ? " for the whole tenant" : " for the merchant"}`);
    }
    await checkGrantable(tx, held, r.role, scope);
  }
  let expires: Date | null = null;
  if (body.expires_at !== undefined) {
    expires = new Date(body.expires_at);
    if (expires.getTime() <= now.getTime() || expires.getTime() > now.getTime() + MAX_KEY_LIFETIME_MS) {
      throw new ApiError(422, "invalid_expiry", "expires_at must be in the future and at most a year ahead");
    }
  }
  const k = newApiKey(env, pepper);
  const res = await tx.query<KeyRow>(
    `INSERT INTO api_keys (tenant_id, name, prefix, secret_hash, created_by, expires_at)
     VALUES (app_current_tenant(), $1, $2, $3, $4::uuid, $5) RETURNING ${KEY_COLS}`,
    [body.name, k.prefix, k.secretHash, p.id, expires],
  );
  const key = res.rows[0] as KeyRow;
  const changes = new Changes(actorOf(p)).audit("api_key.created", "api_key", key.id, { prefix: key.prefix, expires_at: key.expires_at?.toISOString() ?? null });
  const roles = [];
  for (const r of body.roles) {
    const b = await insertBinding(tx, changes, p, "api_key", key.id, r.role, r.merchant_id ?? null);
    roles.push({ role: b.role, merchant_id: b.merchant_id });
  }
  await changes.flush(tx);
  // The only time the key is ever shown.
  return { api_key: keyJSON(key, roles), key: k.key };
}

export async function listApiKeys(tx: Tx, p: Principal) {
  const held = await heldBy(tx, p);
  if (!held.some((h) => (KEY_MANAGERS as readonly string[]).includes(h.role))) {
    throw forbidden("listing API keys needs admin or integrator");
  }
  const keys = await tx.query<KeyRow>(`SELECT ${KEY_COLS} FROM api_keys ORDER BY created_at DESC, id LIMIT 1000`);
  const bindings = await tx.query<{ principal_id: string; role: string; merchant_id: string | null }>(
    `SELECT principal_id::text, role, merchant_id::text FROM role_bindings WHERE principal_type = 'api_key' AND revoked_at IS NULL`,
  );
  const rolesOf = new Map<string, { role: string; merchant_id: string | null }[]>();
  for (const b of bindings.rows) {
    rolesOf.set(b.principal_id, [...(rolesOf.get(b.principal_id) ?? []), { role: b.role, merchant_id: b.merchant_id }]);
  }
  // A merchant-scoped manager sees the keys whose roles all lie within merchants they manage.
  const visible = keys.rows.filter((k) => (rolesOf.get(k.id) ?? [{ role: "", merchant_id: null }]).every((r) => hasAny(held, KEY_MANAGERS, r.merchant_id)));
  return { api_keys: visible.map((k) => keyJSON(k, rolesOf.get(k.id) ?? [])) };
}

export async function revokeApiKey(tx: Tx, p: Principal, id: string) {
  if (!UUID_RE.test(id)) {
    throw notFound("API key");
  }
  const res = await tx.query<KeyRow>(`SELECT ${KEY_COLS} FROM api_keys WHERE id = $1::uuid FOR UPDATE`, [id]);
  const k = res.rows[0];
  const held = await heldBy(tx, p);
  const scopes = await tx.query<{ role: string; merchant_id: string | null }>(
    `SELECT role, merchant_id::text FROM role_bindings WHERE principal_type = 'api_key' AND principal_id = $1::uuid AND revoked_at IS NULL`,
    [id],
  );
  const manages = (scopes.rows.length === 0 ? [{ merchant_id: null }] : scopes.rows).every((s) => hasAny(held, KEY_MANAGERS, s.merchant_id));
  if (k === undefined || !manages) {
    throw notFound("API key");
  }
  if (k.revoked_at !== null) {
    return keyJSON(k, []);
  }
  // As with revoke(): nobody takes away a role ranked above their own (INV-T-6).
  for (const s of scopes.rows) {
    await checkGrantable(tx, held, s.role, s.merchant_id);
  }
  const changes = new Changes(actorOf(p));
  await revokeBindings(tx, changes, p, `principal_type = 'api_key' AND principal_id = $1::uuid`, [id]);
  const done = await tx.query<KeyRow>(`UPDATE api_keys SET revoked_at = now() WHERE id = $1::uuid RETURNING ${KEY_COLS}`, [id]);
  changes.audit("api_key.revoked", "api_key", id, { prefix: k.prefix });
  await changes.flush(tx);
  return keyJSON(done.rows[0] as KeyRow, []);
}

