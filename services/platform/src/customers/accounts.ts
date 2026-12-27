// Shoppers' accounts (WF-20). A shopper is no user: other tables, other tokens, no role, and nothing here
// is reachable with a staff sign-in or the other way round.
//
// An account is opened, and a forgotten password replaced, by one and the same step: a link sent to the
// address. So the answer to "sign me up" never depends on who has an account already, and nobody can open
// one with an address whose mail they do not read. Attempts are counted per address before a password is
// looked at, for addresses without an account too.
import { CustomerLinkRequestedSchema, CustomerRegisteredSchema, CustomerUpdatedSchema } from "@commerceos/contracts/platform/v1/customers";
import { inTenant, type Pool, type Tx } from "@commerceos/runtime";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { randomBytes } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import type { CustomerConfig } from "../config.js";
import { Changes, EventType } from "../events.js";
import { ApiError, notFound } from "../model.js";
import { sha256 } from "../secrets.js";
import { CustomerSeal, emailMAC, linkOf, linkToken } from "./crypto.js";
import { hashPassword, passwordMatches } from "./passwords.js";
import type * as S from "./schemas.js";

/** Somebody in a shop: the tenant the edge found, the customer it signed in, and the request. */
export interface Shopper {
  tenantID: string;
  customerID: string | null;
  correlationID: string;
  requestID: string;
  clientIP: string;
}
export type SignedIn = Shopper & { customerID: string };

export interface Session {
  token: string;
  expires_at: string;
}

const WINDOW = "15 minutes";
/** Per address and window. Links are few: each is an e-mail somebody gets. */
const ATTEMPTS = { sign_in: 10, link: 3 } as const;
const MAX_SESSIONS = 20;
const MAX_ADDRESSES = 20;
const TOKEN = /^cst_[A-Za-z0-9_-]{43}$/;

const linkOver = () => new ApiError(410, "link_over", "this link was used already, or its time is over: ask for a new one");
const wrong = () => new ApiError(401, "wrong_credentials", "the e-mail address or the password is not right");

interface CustomerRow {
  id: string;
  merchant_id: string;
  kind: string;
  status: string;
  email: string;
  password_hash: string | null;
  name_ciphertext: Buffer | null;
  phone_ciphertext: Buffer | null;
  version: bigint;
}
const COLS = `id::text, merchant_id::text, kind, status, email::text, password_hash, name_ciphertext, phone_ciphertext, version`;

export class Accounts {
  constructor(
    private readonly pool: Pool,
    private readonly cfg: CustomerConfig,
  ) {}

  // -------------------------------------------------------------------------------------------- links

  /** Sends a link to an address. The answer is the same whether or not it has an account. */
  async askLink(s: Shopper, b: S.AskLink): Promise<void> {
    const allowed = await inTenant(this.pool, s.tenantID, async (tx) => {
      const shop = await tx.query<{ shop_url: string | null }>(`SELECT shop_url FROM merchants WHERE id = $1::uuid AND status = 'active'`, [b.merchant_id]);
      if (shop.rows[0] === undefined) {
        throw notFound("shop");
      }
      if (shop.rows[0].shop_url === null) {
        throw new ApiError(503, "accounts_unavailable", "this shop has not said where it is on the web (shop_url), so no link can be sent");
      }
      await tidy(tx);
      if (!(await this.attempt(tx, "link", s.tenantID, b.merchant_id, b.email))) {
        return false;
      }
      const c = await byEmail(tx, b.merchant_id, b.email, false);
      if (c?.status === "disabled") {
        return true; // no letter: there is nothing its owner could do with one
      }
      const expires = new Date(Date.now() + this.cfg.linkTtlMs);
      const id = uuidv7();
      await tx.query(`INSERT INTO customer_links (tenant_id, id, merchant_id, email, expires_at) VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4)`, [id, b.merchant_id, b.email, expires]);
      await changes(s)
        .customer(EventType.customerLink, CustomerLinkRequestedSchema, { linkId: id, purpose: c?.kind === "registered" ? "reset" : "register", expiresAt: timestampFromDate(expires) }, id, b.merchant_id)
        .flush(tx);
      return true;
    });
    if (!allowed) {
      throw new ApiError(429, "too_many_links", "several links were sent to this address already: look there, or wait a quarter of an hour");
    }
  }

  /** What a link is for. Whoever holds one reads the mail of its address, so it may be named to them. */
  async lookLink(s: Shopper, b: S.LookLink) {
    const id = this.linkID(s, b.link);
    return inTenant(this.pool, s.tenantID, async (tx) => {
      const l = await linkRow(tx, id, b.merchant_id);
      if (l === undefined) {
        throw linkOver();
      }
      const c = await byEmail(tx, b.merchant_id, l.email, false);
      return { email: l.email, purpose: c?.kind === "registered" ? "reset" : "register" };
    });
  }

  /** Opens the account, or gives it a new password, and signs in. Every other sign-in of it ends. */
  async useLink(s: Shopper, b: S.UseLink): Promise<Session> {
    const id = this.linkID(s, b.link);
    // Seen before the slow part, so that made-up links cost nothing; what counts is taking it below.
    const seen = await inTenant(this.pool, s.tenantID, (tx) => linkRow(tx, id, b.merchant_id));
    if (seen === undefined) {
      throw linkOver();
    }
    const hash = await hashPassword(b.password);
    return inTenant(this.pool, s.tenantID, async (tx) => {
      await ownLinks(tx, b.merchant_id, seen.email);
      const taken = await tx.query<{ email: string }>(`DELETE FROM customer_links WHERE id = $1::uuid AND merchant_id = $2::uuid AND expires_at > now() RETURNING email`, [id, b.merchant_id]);
      const email = taken.rows[0]?.email;
      if (email === undefined) {
        throw linkOver();
      }
      if (b.password.toLowerCase() === email) {
        throw new ApiError(422, "password_is_email", "choose a password that is not your e-mail address");
      }
      await tx.query(`DELETE FROM customer_links WHERE merchant_id = $1::uuid AND email = $2`, [b.merchant_id, email]);
      const had = await byEmail(tx, b.merchant_id, email, true);
      if (had !== undefined && had.status !== "active") {
        throw linkOver();
      }
      const isNew = had?.kind !== "registered";
      if (isNew && b.name === undefined) {
        throw new ApiError(422, "name_required", "a new account needs a name"); // and the link stays good
      }
      const customerID = had?.id ?? uuidv7();
      if (had === undefined) {
        await tx.query(`INSERT INTO customers (tenant_id, id, merchant_id, kind, email) VALUES (app_current_tenant(), $1::uuid, $2::uuid, 'registered', $3)`, [customerID, b.merchant_id, email]);
      }
      const name = isNew && b.name !== undefined ? (await this.sealOf(tx, s.tenantID, customerID)).seal("name", b.name) : null;
      await tx.query(
        `UPDATE customers SET kind = 'registered', email_verified = true, password_hash = $2, name_ciphertext = coalesce($3, name_ciphertext), version = version + 1, updated_at = now()
          WHERE id = $1::uuid`,
        [customerID, hash, name],
      );
      await this.forget(tx, s.tenantID, b.merchant_id, email);
      const ch = changes(s);
      if (isNew) {
        ch.customer(EventType.customerRegistered, CustomerRegisteredSchema, { customerId: customerID }, customerID, b.merchant_id);
      } else {
        ch.customer(EventType.customerUpdated, CustomerUpdatedSchema, { customerId: customerID, fields: ["password"] }, customerID, b.merchant_id);
      }
      await ch.flush(tx);
      return this.onlySession(tx, customerID);
    });
  }

  /** For dispatcher, when it sends: where to, and what the letter holds. */
  async letter(tenantID: string, merchantID: string, linkID: string) {
    return inTenant(this.pool, tenantID, async (tx) => {
      const l = await linkRow(tx, linkID, merchantID);
      const shop = (await tx.query<{ name: string; shop_url: string | null }>(`SELECT name, shop_url FROM merchants WHERE id = $1::uuid`, [merchantID])).rows[0];
      if (l === undefined || shop === undefined || shop.shop_url === null) {
        throw linkOver();
      }
      return { email: l.email, shop_name: shop.name, url: `${shop.shop_url}/account/link?t=${linkToken(this.cfg.linkKey, tenantID, linkID)}`, expires_at: l.expires_at.toISOString() };
    });
  }

  private linkID(s: Shopper, token: string): string {
    const id = linkOf(this.cfg.linkKey, s.tenantID, token);
    if (id === undefined) {
      throw linkOver();
    }
    return id;
  }

  // ----------------------------------------------------------------------------------------- sessions

  async signIn(s: Shopper, b: S.SignIn): Promise<Session> {
    const c = await this.proven(s, b.merchant_id, b.email, b.password);
    return inTenant(this.pool, s.tenantID, async (tx) => {
      await this.stillSo(tx, c);
      await this.forget(tx, s.tenantID, b.merchant_id, b.email);
      // The oldest make room: nobody is signed in on so many browsers, but somebody may be made to look so.
      await tx.query(
        `DELETE FROM customer_sessions WHERE customer_id = $1::uuid AND (expires_at <= now() OR id NOT IN
           (SELECT id FROM customer_sessions WHERE customer_id = $1::uuid AND expires_at > now() ORDER BY id DESC LIMIT $2))`,
        [c.id, MAX_SESSIONS - 1],
      );
      return this.newSession(tx, c.id);
    });
  }

  /** Whose session it is, for the edge, which asks on every request: one that was ended is over at once. */
  async whose(s: Shopper, merchantID: string, token: string | undefined): Promise<string> {
    const over = new ApiError(401, "session_over", "sign in again");
    if (token === undefined || !TOKEN.test(token)) {
      throw over;
    }
    return inTenant(this.pool, s.tenantID, async (tx) => {
      const res = await tx.query<{ id: string }>(
        `SELECT c.id::text FROM customer_sessions s JOIN customers c ON c.tenant_id = s.tenant_id AND c.id = s.customer_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND c.status = 'active' AND c.merchant_id = $2::uuid`,
        [sha256(token), merchantID],
      );
      if (res.rows[0] === undefined) {
        throw over;
      }
      return res.rows[0].id;
    });
  }

  /** Ends the session, if it is one: signing out twice is no error. */
  async signOut(s: Shopper, b: S.SignOut): Promise<void> {
    if (TOKEN.test(b.token)) {
      await inTenant(this.pool, s.tenantID, (tx) => tx.query(`DELETE FROM customer_sessions WHERE token_hash = $1`, [sha256(b.token)]));
    }
  }

  private async newSession(tx: Tx, customerID: string): Promise<Session> {
    const token = `cst_${randomBytes(32).toString("base64url")}`;
    const expires = new Date(Date.now() + this.cfg.sessionTtlMs);
    await tx.query(`INSERT INTO customer_sessions (tenant_id, customer_id, token_hash, expires_at) VALUES (app_current_tenant(), $1::uuid, $2, $3)`, [customerID, sha256(token), expires]);
    return { token, expires_at: expires.toISOString() };
  }

  /** After a password changed: whoever was signed in with the old one is not any more. */
  private async onlySession(tx: Tx, customerID: string): Promise<Session> {
    await tx.query(`DELETE FROM customer_sessions WHERE customer_id = $1::uuid`, [customerID]);
    return this.newSession(tx, customerID);
  }

  /**
   * The customer, once their password was right. The attempt is counted and committed first, so that
   * many at once are many attempts, and the slow part holds no database connection.
   */
  private async proven(s: Shopper, merchantID: string, email: string, password: string): Promise<CustomerRow> {
    const { allowed, c } = await inTenant(this.pool, s.tenantID, async (tx) => {
      await tidy(tx);
      return { allowed: await this.attempt(tx, "sign_in", s.tenantID, merchantID, email), c: await byEmail(tx, merchantID, email, false) };
    });
    if (!allowed) {
      throw new ApiError(429, "too_many_attempts", "too many attempts with this address: wait a quarter of an hour, or ask for a link");
    }
    const ok = await passwordMatches(password, c?.status === "active" ? c.password_hash : null);
    if (!ok || c === undefined) {
      throw wrong();
    }
    return c;
  }

  /** Between looking and now the password may have been replaced, or the account closed. Locks the row. */
  private async stillSo(tx: Tx, c: CustomerRow): Promise<void> {
    const res = await tx.query(`SELECT 1 FROM customers WHERE id = $1::uuid AND status = 'active' AND password_hash = $2 FOR NO KEY UPDATE`, [c.id, c.password_hash]);
    if (res.rowCount !== 1) {
      throw wrong();
    }
  }

  /** Counts one; false when there were too many in this window. */
  private async attempt(tx: Tx, kind: keyof typeof ATTEMPTS, tenantID: string, merchantID: string, email: string): Promise<boolean> {
    const res = await tx.query<{ attempts: number }>(
      `INSERT INTO customer_attempts AS a (tenant_id, merchant_id, kind, email_hmac, attempts) VALUES (app_current_tenant(), $1::uuid, $2, $3, 1)
       ON CONFLICT (tenant_id, merchant_id, kind, email_hmac) DO UPDATE
          SET attempts = CASE WHEN a.since <= now() - $4::interval THEN 1 ELSE least(a.attempts + 1, 1000000) END,
              since = CASE WHEN a.since <= now() - $4::interval THEN now() ELSE a.since END
       RETURNING attempts`,
      [merchantID, kind, emailMAC(this.cfg.linkKey, tenantID, merchantID, email), WINDOW],
    );
    return (res.rows[0]?.attempts ?? Infinity) <= ATTEMPTS[kind];
  }

  private async forget(tx: Tx, tenantID: string, merchantID: string, email: string): Promise<void> {
    await tx.query(`DELETE FROM customer_attempts WHERE merchant_id = $1::uuid AND kind = 'sign_in' AND email_hmac = $2`, [merchantID, emailMAC(this.cfg.linkKey, tenantID, merchantID, email)]);
  }

  // ------------------------------------------------------------------------------------- the customer

  async profile(s: SignedIn) {
    return inTenant(this.pool, s.tenantID, (tx) => this.view(tx, s), { snapshot: true });
  }

  async updateProfile(s: SignedIn, b: S.Profile) {
    return this.change(s, ["name", "phone"], async (tx, seal) => {
      await tx.query(`UPDATE customers SET name_ciphertext = $2, phone_ciphertext = $3 WHERE id = $1::uuid`, [s.customerID, seal.seal("name", b.name), b.phone === "" ? null : seal.seal("phone", b.phone)]);
    });
  }

  /** The old password is asked for again: a browser left open is not enough to take an account over. */
  async changePassword(s: SignedIn, b: S.Password): Promise<Session> {
    const c = await inTenant(this.pool, s.tenantID, (tx) => active(tx, s.customerID, false));
    const proven = await this.proven(s, c.merchant_id, c.email, b.current);
    if (b.password.toLowerCase() === c.email) {
      throw new ApiError(422, "password_is_email", "choose a password that is not your e-mail address");
    }
    const hash = await hashPassword(b.password);
    return inTenant(this.pool, s.tenantID, async (tx) => {
      // A link somebody asked for before would undo what this is for. Links first, as where one is used.
      await ownLinks(tx, c.merchant_id, c.email);
      await tx.query(`DELETE FROM customer_links WHERE merchant_id = $1::uuid AND email = $2`, [c.merchant_id, c.email]);
      await this.stillSo(tx, proven);
      await tx.query(`UPDATE customers SET password_hash = $2, version = version + 1, updated_at = now() WHERE id = $1::uuid`, [c.id, hash]);
      await this.forget(tx, s.tenantID, c.merchant_id, c.email);
      await changes(s).customer(EventType.customerUpdated, CustomerUpdatedSchema, { customerId: c.id, fields: ["password"] }, c.id, c.merchant_id).flush(tx);
      return this.onlySession(tx, c.id);
    });
  }

  /** Adds an address, or replaces the one named. The first one is the default. */
  async saveAddress(s: SignedIn, b: S.Address, replaces?: string) {
    return this.change(s, ["addresses"], async (tx, seal) => {
      const has = await tx.query<{ id: string; is_default: boolean }>(`SELECT id::text, is_default FROM customer_addresses WHERE customer_id = $1::uuid`, [s.customerID]);
      const old = has.rows.find((a) => a.id === replaces);
      if (replaces !== undefined && old === undefined) {
        throw notFound("address");
      }
      if (old === undefined && has.rows.length >= MAX_ADDRESSES) {
        throw new ApiError(409, "too_many_addresses", `an account keeps at most ${MAX_ADDRESSES} addresses`);
      }
      const isDefault = b.is_default || old?.is_default === true || has.rows.length === 0;
      if (isDefault) {
        await tx.query(`UPDATE customer_addresses SET is_default = false WHERE customer_id = $1::uuid AND is_default`, [s.customerID]);
      }
      const id = old?.id ?? uuidv7();
      const { country, is_default: _, ...rest } = b;
      await tx.query(
        `INSERT INTO customer_addresses (tenant_id, id, customer_id, country, address_ciphertext, key_version, is_default)
         VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4, 1, $5)
         ON CONFLICT (tenant_id, id) DO UPDATE SET country = excluded.country, address_ciphertext = excluded.address_ciphertext, is_default = excluded.is_default, updated_at = now()`,
        [id, s.customerID, country, seal.seal(`address:${id}`, rest), isDefault],
      );
    });
  }

  /** Taking away the default makes the newest of the others it. */
  async removeAddress(s: SignedIn, id: string) {
    return this.change(s, ["addresses"], async (tx) => {
      const gone = await tx.query<{ is_default: boolean }>(`DELETE FROM customer_addresses WHERE customer_id = $1::uuid AND id = $2::uuid RETURNING is_default`, [s.customerID, id]);
      if (gone.rows[0] === undefined) {
        throw notFound("address");
      }
      if (gone.rows[0].is_default) {
        await tx.query(`UPDATE customer_addresses SET is_default = true WHERE customer_id = $1::uuid AND id = (SELECT id FROM customer_addresses WHERE customer_id = $1::uuid ORDER BY id DESC LIMIT 1)`, [s.customerID]);
      }
    });
  }

  /** One change of a customer's data, under the lock of their row, announced by its fields' names only. */
  private async change(s: SignedIn, fields: string[], fn: (tx: Tx, seal: CustomerSeal) => Promise<void>) {
    return inTenant(this.pool, s.tenantID, async (tx) => {
      const c = await active(tx, s.customerID, true);
      await fn(tx, await this.sealOf(tx, s.tenantID, c.id));
      await tx.query(`UPDATE customers SET version = version + 1, updated_at = now() WHERE id = $1::uuid`, [c.id]);
      await changes(s).customer(EventType.customerUpdated, CustomerUpdatedSchema, { customerId: c.id, fields }, c.id, c.merchant_id).flush(tx);
      return this.view(tx, s);
    });
  }

  private async view(tx: Tx, s: SignedIn) {
    const c = await active(tx, s.customerID, false);
    const seal = await this.sealOf(tx, s.tenantID, c.id, false);
    const addresses = await tx.query<{ id: string; country: string; address_ciphertext: Buffer; is_default: boolean }>(
      `SELECT id::text, country, address_ciphertext, is_default FROM customer_addresses WHERE customer_id = $1::uuid ORDER BY is_default DESC, id DESC`,
      [c.id],
    );
    const open = (field: string, v: Buffer | null) => (v === null || seal === undefined ? "" : (seal.open(field, v) as string));
    return {
      id: c.id,
      email: c.email,
      name: open("name", c.name_ciphertext),
      phone: open("phone", c.phone_ciphertext),
      addresses: addresses.rows.map((a) => ({ id: a.id, is_default: a.is_default, country: a.country, ...(seal?.open(`address:${a.id}`, a.address_ciphertext) as object) })),
    };
  }

  /** The customer's own key; made with their first sealed value. The caller holds their row's lock then. */
  private async sealOf(tx: Tx, tenantID: string, customerID: string): Promise<CustomerSeal>;
  private async sealOf(tx: Tx, tenantID: string, customerID: string, make: false): Promise<CustomerSeal | undefined>;
  private async sealOf(tx: Tx, tenantID: string, customerID: string, make = true): Promise<CustomerSeal | undefined> {
    const res = await tx.query<{ kms_key_ref: string; wrapped_key: Buffer | null }>(`SELECT kms_key_ref, wrapped_key FROM customer_data_keys WHERE customer_id = $1::uuid`, [customerID]);
    const k = res.rows[0];
    if (k !== undefined) {
      if (k.wrapped_key === null) {
        throw notFound("customer"); // erased
      }
      return CustomerSeal.unwrap(this.cfg.keys, k.kms_key_ref, tenantID, customerID, k.wrapped_key);
    }
    if (!make) {
      return undefined;
    }
    const n = CustomerSeal.create(this.cfg.keys, tenantID, customerID);
    await tx.query(`INSERT INTO customer_data_keys (tenant_id, customer_id, kms_key_ref, wrapped_key) VALUES (app_current_tenant(), $1::uuid, $2, $3)`, [customerID, n.ref, n.wrapped]);
    return n.seal;
  }
}

/** Shoppers are no staff: what they do is announced, and is no entry of the audit log. */
const changes = (s: Shopper): Changes => new Changes({ tenantID: s.tenantID, type: "system", id: "storefront", correlationID: s.correlationID, requestID: s.requestID, clientIP: s.clientIP });

async function byEmail(tx: Tx, merchantID: string, email: string, lock: boolean): Promise<CustomerRow | undefined> {
  const res = await tx.query<CustomerRow>(`SELECT ${COLS} FROM customers WHERE merchant_id = $1::uuid AND email_key = $2 AND status <> 'erased' ${lock ? "FOR NO KEY UPDATE" : ""}`, [merchantID, email]);
  return res.rows[0];
}

async function active(tx: Tx, id: string, lock: boolean): Promise<CustomerRow> {
  const res = await tx.query<CustomerRow>(`SELECT ${COLS} FROM customers WHERE id = $1::uuid AND status = 'active' ${lock ? "FOR NO KEY UPDATE" : ""}`, [id]);
  if (res.rows[0] === undefined) {
    throw new ApiError(401, "session_over", "sign in again");
  }
  return res.rows[0];
}

async function linkRow(tx: Tx, id: string, merchantID: string): Promise<{ email: string; expires_at: Date } | undefined> {
  const res = await tx.query<{ email: string; expires_at: Date }>(`SELECT email, expires_at FROM customer_links WHERE id = $1::uuid AND merchant_id = $2::uuid AND expires_at > now()`, [id, merchantID]);
  return res.rows[0];
}

/**
 * Waits for a turn at taking away an address's links, until the transaction ends. Two that each took one and then
 * went for the rest would wait for each other.
 */
async function ownLinks(tx: Tx, merchantID: string, email: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('platform/customers/links ' || $1::uuid::text || ' ' || $2::text, 0))`, [merchantID, email]);
}

/** Whoever signs in or asks for a link takes away more of what is finished than they add, one at a time: nothing is kept without a reason. */
async function tidy(tx: Tx): Promise<void> {
  const mine = await tx.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtextextended('platform/customers/tidy ' || app_current_tenant()::text, 0)) AS ok`);
  if (mine.rows[0]?.ok !== true) {
    return;
  }
  await tx.query(`DELETE FROM customer_links WHERE id IN (SELECT id FROM customer_links WHERE expires_at <= now() ORDER BY expires_at LIMIT 20)`);
  await tx.query(
    `DELETE FROM customer_attempts WHERE (merchant_id, kind, email_hmac) IN
       (SELECT merchant_id, kind, email_hmac FROM customer_attempts WHERE since <= now() - $1::interval ORDER BY since LIMIT 20)`,
    [WINDOW],
  );
  await tx.query(`DELETE FROM customer_sessions WHERE id IN (SELECT id FROM customer_sessions WHERE expires_at <= now() ORDER BY expires_at LIMIT 20)`);
}
