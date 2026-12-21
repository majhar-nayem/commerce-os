// Authentication for the edge (the ext_authz pattern): the edge proxy sends each request's
// Authorization header to GET /v1/authn and forwards the request only on 2xx, with the identity
// headers this answers (X-Tenant-Id, X-Principal-Type, X-Principal-Id) replacing anything the client
// sent. Every service trusts those headers from the edge alone (its gateway token).
//
// Two credentials:
//   * an OIDC access token (JWT), verified against the provider's JWKS: issuer, audience, expiry and
//     an asymmetric algorithm; its (issuer, subject) names a user, who may belong to several tenants,
//     so the console says which one (X-Tenant-Slug) unless there is only one;
//   * an API key `cos_<env>_<id>_<secret>`, found by prefix and checked by HMAC in constant time.
// Disabled users, revoked or expired keys and suspended tenants are refused here, so a revocation
// takes effect at the next request, not when a token expires.
import { inTenant, sqlState, type Pool, type Tx } from "@commerceos/runtime";
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Config } from "./config.js";
import { Changes } from "./events.js";
import { ApiError } from "./model.js";
import { hmac, parseApiKey, sameDigest, sha256 } from "./secrets.js";
import { asciiLower } from "./schemas.js";

export interface Identity {
  tenantID: string;
  type: "user" | "api_key";
  id: string;
}

const unauthenticated = (why: string) => new ApiError(401, "unauthenticated", why);

export interface OidcIdentity {
  issuer: string;
  subject: string;
  /** The token's e-mail claim, lower-cased, if it has one. */
  email: string | undefined;
  emailVerified: boolean;
}
const ALGORITHMS = ["RS256", "PS256", "ES256", "EdDSA"];

export class Authenticator {
  private readonly jwks: JWTVerifyGetKey | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly cfg: Pick<Config, "oidc" | "apiKeyPepper">,
    jwks?: JWTVerifyGetKey,
  ) {
    this.jwks = jwks ?? (cfg.oidc === undefined ? undefined : createRemoteJWKSet(new URL(cfg.oidc.jwksURL), { timeoutDuration: 5_000, cooldownDuration: 30_000 }));
  }

  /** Who the bearer credential names; 401 for anything else. */
  async authenticate(authorization: string | undefined, tenantSlug: string | undefined): Promise<Identity> {
    const m = /^Bearer ([\x21-\x7e]{1,8192})$/.exec(authorization ?? "");
    if (m === null) {
      throw unauthenticated("send Authorization: Bearer <token or API key>");
    }
    const credential = m[1] as string;
    return credential.startsWith("cos_") ? this.apiKey(credential) : this.user(credential, tenantSlug);
  }

  /** The verified OIDC identity of a token. */
  async oidcIdentity(token: string): Promise<OidcIdentity> {
    if (this.cfg.oidc === undefined || this.jwks === undefined) {
      throw unauthenticated("OIDC sign-in is not configured");
    }
    // Failing to get the provider's keys is its outage, not the caller's token: 503, cause logged. jose
    // rethrows a failed fetch (DNS, refused, TLS) as a plain TypeError, so everything but a key that
    // is not in the set counts.
    const jwks = this.jwks;
    const keys: JWTVerifyGetKey = async (header, jws) => {
      try {
        return await jwks(header, jws);
      } catch (err) {
        if (err instanceof joseErrors.JWKSNoMatchingKey || err instanceof joseErrors.JWKSMultipleMatchingKeys) {
          throw err;
        }
        const e = new ApiError(503, "identity_provider_unavailable", "sign-in is unavailable: the identity provider's keys could not be fetched");
        e.cause = err; // logged, not sent
        throw e;
      }
    };
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: this.cfg.oidc.issuer,
        audience: this.cfg.oidc.audience,
        algorithms: ALGORITHMS,
        clockTolerance: 30,
        requiredClaims: ["sub", "exp"],
      });
      return {
        issuer: this.cfg.oidc.issuer,
        subject: payload.sub as string,
        email: typeof payload.email === "string" ? asciiLower(payload.email.trim()) : undefined,
        emailVerified: payload.email_verified === true,
      };
    } catch (err) {
      if (err instanceof joseErrors.JOSEError) {
        // Which check failed is logged by the caller's request id, never echoed to the client.
        throw unauthenticated("the access token is not valid");
      }
      throw err; // the 503 above, or a bug
    }
  }

  private async user(token: string, tenantSlug: string | undefined): Promise<Identity> {
    const who = await this.oidcIdentity(token);
    const res = await this.pool.query<{ tenant_id: string; tenant_slug: string; tenant_status: string; user_id: string; user_status: string }>(
      `SELECT tenant_id::text, tenant_slug, tenant_status, user_id::text, user_status FROM auth_lookup_user($1, $2)`,
      [who.issuer, who.subject],
    );
    const usable = res.rows.filter((r) => r.user_status === "active" && r.tenant_status === "active");
    const pick = tenantSlug === undefined ? (usable.length === 1 ? usable[0] : undefined) : usable.find((r) => r.tenant_slug === tenantSlug);
    if (pick === undefined) {
      if (tenantSlug === undefined && usable.length > 1) {
        throw new ApiError(401, "tenant_required", "you belong to several tenants: send X-Tenant-Slug", { tenants: usable.map((r) => r.tenant_slug) });
      }
      throw unauthenticated("no active user for this identity in that tenant");
    }
    return { tenantID: pick.tenant_id, type: "user", id: pick.user_id };
  }

  private async apiKey(key: string): Promise<Identity> {
    const parsed = parseApiKey(key);
    if (parsed === undefined) {
      throw unauthenticated("the API key is malformed");
    }
    const res = await this.pool.query<{ tenant_id: string; api_key_id: string; secret_hash: Buffer; expires_at: Date | null; revoked_at: Date | null }>(
      `SELECT tenant_id::text, api_key_id::text, secret_hash, expires_at, revoked_at FROM auth_lookup_api_key($1)`,
      [parsed.prefix],
    );
    const row = res.rows[0];
    // Compare even when no key has this prefix, so timing does not say which prefixes exist.
    const presented = hmac(this.cfg.apiKeyPepper, parsed.secret);
    const ok = sameDigest(presented, row?.secret_hash ?? sha256("no such key"));
    if (row === undefined || !ok || row.revoked_at !== null || (row.expires_at !== null && row.expires_at.getTime() <= Date.now())) {
      throw unauthenticated("the API key is not valid");
    }
    await inTenant(this.pool, row.tenant_id, async (tx) => {
      await requireActiveTenant(tx);
      // At most one write a minute per key: last_used_at is for people reviewing keys, not a log.
      await tx.query(
        `UPDATE api_keys SET last_used_at = now() WHERE id = $1::uuid AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
        [row.api_key_id],
      );
    });
    return { tenantID: row.tenant_id, type: "api_key", id: row.api_key_id };
  }

  /**
   * WF-02 step 3 / WF-04: binds the caller's OIDC identity to the invited user and activates it.
   * The identity must not belong to another user of the tenant (refused, and audited).
   */
  async acceptInvitation(token: string, authorization: string | undefined, meta: { correlationID: string; requestID: string; clientIP: string }) {
    const m = /^Bearer ([\x21-\x7e]{1,8192})$/.exec(authorization ?? "");
    if (m === null) {
      throw unauthenticated("sign in with your identity provider first: send Authorization: Bearer <access token>");
    }
    const who = await this.oidcIdentity(m[1] as string);
    const found = await this.pool.query<{ tenant_id: string; invitation_id: string; user_id: string }>(
      `SELECT tenant_id::text, invitation_id::text, user_id::text FROM auth_lookup_invitation($1)`,
      [sha256(token)],
    );
    const inv = found.rows[0];
    if (inv === undefined) {
      throw new ApiError(404, "not_found", "no such invitation");
    }
    const actor = { tenantID: inv.tenant_id, type: "user" as const, id: inv.user_id, ...meta };
    const outcome = await inTenant(this.pool, inv.tenant_id, async (tx) => {
      await requireActiveTenant(tx);
      // The user first, then the invitation: the order reissue and disable lock them in.
      const user = await tx.query<{ email: string }>(`SELECT email FROM users WHERE id = $1::uuid FOR NO KEY UPDATE`, [inv.user_id]);
      // The token is a bearer secret; binding it to the invited address means a leaked token alone
      // does not make someone else that user.
      if (this.cfg.oidc?.invitationEmail === "required" && (!who.emailVerified || who.email === undefined || who.email !== user.rows[0]?.email)) {
        throw new ApiError(403, "invitation_email_mismatch", "sign in with the verified e-mail address the invitation was sent to");
      }
      const cur = await tx.query<{ accepted_at: Date | null; revoked_at: Date | null; expired: boolean }>(
        `SELECT accepted_at, revoked_at, expires_at <= now() AS expired FROM user_invitations WHERE id = $1::uuid FOR UPDATE`,
        [inv.invitation_id],
      );
      const c = cur.rows[0];
      if (c === undefined || c.revoked_at !== null) {
        throw new ApiError(410, "invitation_revoked", "this invitation was withdrawn or replaced: ask for a new one");
      }
      if (c.accepted_at !== null) {
        throw new ApiError(409, "invitation_used", "this invitation has already been accepted");
      }
      if (c.expired) {
        throw new ApiError(410, "invitation_expired", "this invitation has expired: ask an admin to re-issue it");
      }
      await tx.query("SAVEPOINT bind_identity");
      try {
        const u = await tx.query(
          `UPDATE users SET oidc_issuer = $2, oidc_subject = $3, status = 'active', last_login_at = now()
            WHERE id = $1::uuid AND status = 'invited'`,
          [inv.user_id, who.issuer, who.subject],
        );
        if (u.rowCount !== 1) {
          throw new ApiError(409, "invalid_state", "this user is no longer waiting for an invitation");
        }
      } catch (err) {
        if (sqlState(err) !== "23505") {
          throw err;
        }
        // The identity already belongs to another user of the tenant: refuse, and keep the record.
        await tx.query("ROLLBACK TO SAVEPOINT bind_identity");
        await new Changes(actor).audit("user.identity_conflict", "user", inv.user_id, { invitation_id: inv.invitation_id }).flush(tx);
        return "conflict" as const;
      }
      await tx.query(`UPDATE user_invitations SET accepted_at = now() WHERE id = $1::uuid`, [inv.invitation_id]);
      await new Changes(actor).audit("user.activated", "user", inv.user_id, { invitation_id: inv.invitation_id }).flush(tx);
      return "accepted" as const;
    });
    if (outcome === "conflict") {
      throw new ApiError(409, "identity_already_bound", "your sign-in identity already belongs to another user of this tenant");
    }
    return { tenant_id: inv.tenant_id, user_id: inv.user_id, status: "active" };
  }
}

async function requireActiveTenant(tx: Tx): Promise<void> {
  const t = await tx.query<{ status: string }>(`SELECT status FROM tenants`);
  if (t.rows[0]?.status !== "active") {
    throw unauthenticated("this tenant is not active");
  }
}
