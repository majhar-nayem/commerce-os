// Personal data at rest, and the guest's access token.
//
// Contact details (email, name, phone, address) and gift-card codes are sealed with AES-256-GCM before
// they reach the database. The associated data binds a sealed value to its tenant, checkout and
// purpose, so one copied to another row, tenant or column fails to open instead of decrypting into
// the wrong order. The database clears both the moment the checkout completes or ends (0002), so
// checkout holds them for minutes. A per-customer key (crypto-shredding, CU-1) is orders' concern:
// orders keeps the address of a placed order.
//
// A guest has no account, so it proves it started a checkout with a token. The token is an HMAC of
// the tenant and checkout id under a key outside the database: nothing is stored, and a replayed
// StartCheckout can hand the same token back.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Key } from "./config.js";

const VERSION = 1;
const IV = 12;
const TAG = 16;

export type Purpose = "contact" | "gift_cards";

const aad = (tenantID: string, checkoutID: string, purpose: Purpose) => Buffer.from(`checkout/v${VERSION}\n${tenantID}\n${checkoutID}\n${purpose}`, "utf8");

/** version (1) | iv (12) | ciphertext | tag (16), under the current key. */
export function seal(keys: readonly Key[], tenantID: string, checkoutID: string, purpose: Purpose, value: unknown): { keyRef: string; sealed: Buffer } {
  const k = keys[0];
  if (k === undefined) {
    throw new Error("no sealing key configured");
  }
  const iv = randomBytes(IV);
  const c = createCipheriv("aes-256-gcm", k.key, iv);
  c.setAAD(aad(tenantID, checkoutID, purpose));
  const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return { keyRef: k.ref, sealed: Buffer.concat([Buffer.from([VERSION]), iv, body, c.getAuthTag()]) };
}

/** Opens what seal produced, with the key it names; throws when the key is gone or anything was altered. */
export function open(keys: readonly Key[], keyRef: string, tenantID: string, checkoutID: string, purpose: Purpose, sealed: Buffer): unknown {
  const k = keys.find((x) => x.ref === keyRef);
  if (k === undefined) {
    throw new Error(`sealing key ${keyRef} is not configured`);
  }
  if (sealed.length < 1 + IV + 1 + TAG || sealed[0] !== VERSION) {
    throw new Error("sealed value is malformed");
  }
  const d = createDecipheriv("aes-256-gcm", k.key, sealed.subarray(1, 1 + IV));
  d.setAAD(aad(tenantID, checkoutID, purpose));
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  const text = Buffer.concat([d.update(sealed.subarray(1 + IV, sealed.length - TAG)), d.final()]).toString("utf8");
  return JSON.parse(text) as unknown;
}

/** The token a guest presents for its checkout: base64url HMAC-SHA256 of tenant and checkout. */
export function accessToken(key: Buffer, tenantID: string, checkoutID: string): string {
  return createHmac("sha256", key).update(`checkout-access/v1\n${tenantID}\n${checkoutID}`, "utf8").digest("base64url");
}

/** Constant time; any malformed token is simply wrong. */
export function accessTokenMatches(key: Buffer, tenantID: string, checkoutID: string, got: string | null): boolean {
  if (got === null || !/^[A-Za-z0-9_-]{43}$/.test(got)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(got, "utf8"), Buffer.from(accessToken(key, tenantID, checkoutID), "utf8"));
}
