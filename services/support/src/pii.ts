// Personal data at rest. Subjects, bodies, requesters' addresses and satisfaction comments are sealed with
// AES-256-GCM before they reach the database. The associated data binds each to its tenant, its row and its
// field, so a sealed value copied elsewhere fails to open instead of showing up in the wrong ticket.
//
// The key is the service's, named by key_ref so it can rotate. A key per customer, which platform can destroy
// to erase them everywhere at once (CU-1), waits for platform's customer keys [OPEN].
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Key } from "./config.js";

const VERSION = 1;
const IV = 12;
const TAG = 16;

export type Field = "subject" | "email" | "body" | "comment";

const aad = (tenantID: string, field: Field, id: string) => Buffer.from(`support/v${VERSION}\n${tenantID}\n${id}\n${field}`, "utf8");

/** version (1) | iv (12) | ciphertext | tag (16), under the current key. */
export function seal(keys: readonly Key[], tenantID: string, field: Field, id: string, value: string): { keyRef: string; sealed: Buffer } {
  const k = keys[0];
  if (k === undefined) {
    throw new Error("no sealing key configured");
  }
  const iv = randomBytes(IV);
  const c = createCipheriv("aes-256-gcm", k.key, iv);
  c.setAAD(aad(tenantID, field, id));
  const body = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return { keyRef: k.ref, sealed: Buffer.concat([Buffer.from([VERSION]), iv, body, c.getAuthTag()]) };
}

/** Opens what seal produced, with the key it names; throws when the key is gone or anything was altered. */
export function open(keys: readonly Key[], keyRef: string, tenantID: string, field: Field, id: string, sealed: Buffer): string {
  const k = keys.find((x) => x.ref === keyRef);
  if (k === undefined) {
    throw new Error(`sealing key ${keyRef} is not configured`);
  }
  if (sealed.length < 1 + IV + TAG || sealed[0] !== VERSION) {
    throw new Error("sealed value is malformed");
  }
  const d = createDecipheriv("aes-256-gcm", k.key, sealed.subarray(1, 1 + IV));
  d.setAAD(aad(tenantID, field, id));
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([d.update(sealed.subarray(1 + IV, sealed.length - TAG)), d.final()]).toString("utf8");
}

/** Trimmed and lower-cased: how an address is stored and compared. */
export const normaliseEmail = (email: string): string => email.trim().normalize("NFC").toLowerCase();

const keyed = (key: Buffer, purpose: string, ...parts: string[]) => createHmac("sha256", key).update([purpose, ...parts].join("\n"), "utf8").digest();

/** The lookup hash of an address: keyed, and different in every tenant. */
export const emailHash = (key: Buffer, tenantID: string, email: string): Buffer => keyed(key, "email", tenantID, normaliseEmail(email));

export const messageKey = (key: Buffer, tenantID: string, messageID: string): Buffer => keyed(key, "message-id", tenantID, messageID);

// ---------------------------------------------------------------------------- reply addresses and links

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Lower-case base32, since mail systems may change the case of an address. */
export function base32(b: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const x of b) {
    value = (value << 8) | x;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return bits > 0 ? out + B32[(value << (5 - bits)) & 31] : out;
}

function unbase32(s: string, bytes: number): Buffer | undefined {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const v = B32.indexOf(ch);
    if (v < 0) {
      return undefined;
    }
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return out.length === bytes ? Buffer.from(out) : undefined;
}

const MAC = 10;
export type TokenPurpose = "reply" | "csat";

/** Names one ticket to whoever was given it: 26 characters of ticket ID, then 16 of keyed hash. */
export function ticketToken(key: Buffer, purpose: TokenPurpose, tenantID: string, ticketID: string): string {
  const id = Buffer.from(ticketID.replaceAll("-", ""), "hex");
  return base32(id) + base32(keyed(key, `token/${purpose}`, tenantID, ticketID).subarray(0, MAC));
}

/** The ticket a token names in this tenant, or undefined when support did not make it. */
export function readTicketToken(key: Buffer, purpose: TokenPurpose, tenantID: string, token: string): string | undefined {
  if (!/^[a-z2-7]{42}$/.test(token)) {
    return undefined;
  }
  const id = unbase32(token.slice(0, 26), 16);
  const mac = unbase32(token.slice(26), MAC);
  if (id === undefined || mac === undefined) {
    return undefined;
  }
  const ticketID = id.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  return timingSafeEqual(mac, keyed(key, `token/${purpose}`, tenantID, ticketID).subarray(0, MAC)) ? ticketID : undefined;
}
