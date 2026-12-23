// Canonical JSON for quote hashing (INV-P-2). Equal values must give equal bytes in every process
// and after a round trip through the database's jsonb, which reorders keys: object keys are sorted
// by UTF-16 code unit, bigints become decimal strings (M2.3), and anything that is not exact
// (a non-integer or unsafe number, undefined, a function) is refused, so a float can never reach a
// hash on a money path (M2.1).
import { createHash } from "node:crypto";

export type Json = null | boolean | number | string | bigint | readonly Json[] | { readonly [k: string]: Json | undefined };

export class CanonicalError extends Error {}

export function canonical(v: Json): string {
  if (v === null || typeof v === "boolean") {
    return JSON.stringify(v);
  }
  if (typeof v === "string") {
    return JSON.stringify(v);
  }
  if (typeof v === "bigint") {
    return JSON.stringify(v.toString());
  }
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) {
      throw new CanonicalError(`not an exact integer: ${v}`);
    }
    return String(v);
  }
  if (Array.isArray(v)) {
    return `[${v.map((x: Json) => canonical(x)).join(",")}]`;
  }
  if (typeof v === "object") {
    const obj = v as { readonly [k: string]: Json | undefined };
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const x = obj[k];
      if (x === undefined) {
        throw new CanonicalError(`undefined value at ${JSON.stringify(k)}`);
      }
      parts.push(`${JSON.stringify(k)}:${canonical(x)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new CanonicalError(`not JSON: ${typeof v}`);
}

/** SHA-256 of the canonical form. */
export function digest(v: Json): Buffer {
  return createHash("sha256").update(canonical(v), "utf8").digest();
}
