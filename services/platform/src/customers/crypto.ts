// What protects shoppers' data in this database. A name, a phone number or a postal address is sealed with
// AES-256-GCM under a key of that customer's own, which is itself kept only wrapped by a key from the
// configuration: destroying one wrapped key makes everything of that customer unreadable (CU-1). The
// associated data binds a value to its tenant, customer and field, so it opens nowhere else.
//
// The wrapping key stands where a KMS key would: `kms_key_ref` names it, and it can rotate.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { UUID_RE } from "../model.js";

export interface WrappingKey {
  ref: string;
  key: Buffer;
}

const VERSION = 1;
const IV = 12;
const TAG = 16;

/** version (1) | iv (12) | ciphertext | tag (16) */
function encrypt(key: Buffer, aad: string, plain: Buffer): Buffer {
  const iv = randomBytes(IV);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, body, c.getAuthTag()]);
}

function decrypt(key: Buffer, aad: string, sealed: Buffer): Buffer {
  if (sealed.length < 1 + IV + TAG || sealed[0] !== VERSION) {
    throw new Error("sealed value is malformed");
  }
  const d = createDecipheriv("aes-256-gcm", key, sealed.subarray(1, 1 + IV));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([d.update(sealed.subarray(1 + IV, sealed.length - TAG)), d.final()]);
}

const keyAAD = (tenantID: string, customerID: string) => `platform/customer-key/v1\n${tenantID}\n${customerID}`;

/** One customer's data: opens and seals their fields. */
export class CustomerSeal {
  private constructor(
    private readonly tenantID: string,
    private readonly customerID: string,
    private readonly key: Buffer,
  ) {}

  /** A new customer's key, and how it is to be stored. */
  static create(keys: readonly WrappingKey[], tenantID: string, customerID: string): { seal: CustomerSeal; ref: string; wrapped: Buffer } {
    const k = keys[0];
    if (k === undefined) {
      throw new Error("no customer wrapping key configured");
    }
    const key = randomBytes(32);
    return { seal: new CustomerSeal(tenantID, customerID, key), ref: k.ref, wrapped: encrypt(k.key, keyAAD(tenantID, customerID), key) };
  }

  static unwrap(keys: readonly WrappingKey[], ref: string, tenantID: string, customerID: string, wrapped: Buffer): CustomerSeal {
    const k = keys.find((x) => x.ref === ref);
    if (k === undefined) {
      throw new Error(`customer wrapping key ${ref} is not configured`);
    }
    return new CustomerSeal(tenantID, customerID, decrypt(k.key, keyAAD(tenantID, customerID), wrapped));
  }

  seal(field: string, value: unknown): Buffer {
    return encrypt(this.key, this.aad(field), Buffer.from(JSON.stringify(value), "utf8"));
  }

  open(field: string, sealed: Buffer): unknown {
    return JSON.parse(decrypt(this.key, this.aad(field), sealed).toString("utf8")) as unknown;
  }

  private aad(field: string): string {
    return `platform/customer/v1\n${this.tenantID}\n${this.customerID}\n${field}`;
  }
}

const mac = (key: Buffer, what: string, ...parts: string[]): Buffer => createHmac("sha256", key).update([`platform/${what}/v1`, ...parts].join("\n"), "utf8").digest();

/** Which address is being tried, without keeping it. */
export const emailMAC = (key: Buffer, tenantID: string, merchantID: string, email: string): Buffer => mac(key, "attempts", tenantID, merchantID, email);

/**
 * What an emailed link carries. It is worked out from the link's id, so it is stored nowhere and in no
 * event, and a message that is sent again holds the same one.
 */
export const linkToken = (key: Buffer, tenantID: string, id: string): string => `${id}.${mac(key, "link", tenantID, id).toString("base64url")}`;

/** The id of the link a token belongs to; undefined for one we did not make. */
export function linkOf(key: Buffer, tenantID: string, token: string): string | undefined {
  const id = token.slice(0, 36);
  if (!UUID_RE.test(id)) {
    return undefined;
  }
  const [got, want] = [Buffer.from(token), Buffer.from(linkToken(key, tenantID, id))];
  return got.length === want.length && timingSafeEqual(got, want) ? id : undefined;
}
