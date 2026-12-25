// Personal data at rest. An order's contact (email, name, phone, address) is sealed with AES-256-GCM before
// it reaches the database. The associated data binds it to its tenant and order, so a sealed value copied
// to another row or tenant fails to open instead of decrypting into the wrong order.
//
// The key is the service's, named by key_ref so it can rotate. A key per customer, which platform can
// destroy to erase them everywhere at once (CU-1), waits for platform's customer keys [OPEN]; until then
// erasure clears the sealed value (order_details, 0002).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Key } from "./config.js";

const VERSION = 1;
const IV = 12;
const TAG = 16;

const aad = (tenantID: string, orderID: string) => Buffer.from(`orders/v${VERSION}\n${tenantID}\n${orderID}\ncontact`, "utf8");

/** version (1) | iv (12) | ciphertext | tag (16), under the current key. */
export function seal(keys: readonly Key[], tenantID: string, orderID: string, value: unknown): { keyRef: string; sealed: Buffer } {
  const k = keys[0];
  if (k === undefined) {
    throw new Error("no sealing key configured");
  }
  const iv = randomBytes(IV);
  const c = createCipheriv("aes-256-gcm", k.key, iv);
  c.setAAD(aad(tenantID, orderID));
  const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return { keyRef: k.ref, sealed: Buffer.concat([Buffer.from([VERSION]), iv, body, c.getAuthTag()]) };
}

/** Opens what seal produced, with the key it names; throws when the key is gone or anything was altered. */
export function open(keys: readonly Key[], keyRef: string, tenantID: string, orderID: string, sealed: Buffer): unknown {
  const k = keys.find((x) => x.ref === keyRef);
  if (k === undefined) {
    throw new Error(`sealing key ${keyRef} is not configured`);
  }
  if (sealed.length < 1 + IV + 1 + TAG || sealed[0] !== VERSION) {
    throw new Error("sealed value is malformed");
  }
  const d = createDecipheriv("aes-256-gcm", k.key, sealed.subarray(1, 1 + IV));
  d.setAAD(aad(tenantID, orderID));
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  const text = Buffer.concat([d.update(sealed.subarray(1 + IV, sealed.length - TAG)), d.final()]).toString("utf8");
  return JSON.parse(text) as unknown;
}
