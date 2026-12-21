// Secrets shown once and stored only as hashes (INV-T-7): API keys and invitation tokens.
//
// An API key is `cos_<env>_<8 alphanumerics>_<43 base64url>`: the prefix is stored in the clear to
// find the key (and shown in lists), the secret part only as HMAC-SHA256 under a server-side pepper.
// The secret is 32 random bytes, so a fast keyed hash is enough: brute force is infeasible and a
// slow hash would only add latency to every request (Part 08 §8.4). The pepper means a stolen
// database alone cannot even test a guess.
//
// An invitation token is `inv_<43 base64url>` (32 random bytes), stored as SHA-256: it is single
// use and expires, and it only binds an identity the OIDC provider has already authenticated.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const KEY_RE = /^(cos_[a-z]{2,10}_[A-Za-z0-9]{8})_([A-Za-z0-9_-]{43})$/;

export interface NewApiKey {
  prefix: string;
  /** The whole key, shown to the creator once. */
  key: string;
  secretHash: Buffer;
}

export function newApiKey(env: string, pepper: Buffer): NewApiKey {
  let id = "";
  for (let i = 0; i < 8; i++) {
    id += ALNUM[randomInt(ALNUM.length)];
  }
  const prefix = `cos_${env}_${id}`;
  const secret = randomBytes(32).toString("base64url");
  return { prefix, key: `${prefix}_${secret}`, secretHash: hmac(pepper, secret) };
}

/** Splits a presented key into its prefix and secret; undefined when it is not shaped like one. */
export function parseApiKey(key: string): { prefix: string; secret: string } | undefined {
  const m = KEY_RE.exec(key);
  return m === null ? undefined : { prefix: m[1] as string, secret: m[2] as string };
}

export function hmac(pepper: Buffer, secret: string): Buffer {
  return createHmac("sha256", pepper).update(secret).digest();
}

/** Constant-time comparison of two 32-byte digests. */
export function sameDigest(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function newInvitationToken(): { token: string; hash: Buffer } {
  const token = `inv_${randomBytes(32).toString("base64url")}`;
  return { token, hash: sha256(token) };
}

export function sha256(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Compares a presented token with a configured one in constant time, whatever their lengths. */
export function tokenMatches(got: string | undefined, want: string): boolean {
  if (got === undefined || want === "") {
    return false;
  }
  return timingSafeEqual(sha256(got), sha256(want));
}
