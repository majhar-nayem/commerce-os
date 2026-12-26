// What this browser holds: a bag, a checkout under way, the last order. Each is an id with the token
// that opens it, in a cookie no script can read. There is no session store: the cookie is the key.
// A signed-in customer's session is one more of them; it opens what is theirs, so that needs no token.
import "server-only";
import { cookies } from "next/headers";
import { z } from "zod";
import { config } from "./config";

const UUID = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const TOKEN = z.string().regex(/^[A-Za-z0-9._~-]{16,512}$/); // it becomes a header
const Held = z.object({ id: UUID, token: TOKEN.optional() });

const Bag = Held.extend({ count: z.int().min(0) });
/** The checkout, the bag it was started from, and the choices that priced it: nothing personal. */
const CheckoutRef = Held.extend({ bag: Held, country: z.string().regex(/^[A-Z]{2}$/), rate: UUID, codes: z.array(z.string().max(64)).max(10) });

const Customer = z.object({ token: TOKEN });

export type Bag = z.infer<typeof Bag>;
export type CheckoutRef = z.infer<typeof CheckoutRef>;

const KINDS = { bag: Bag, checkout: CheckoutRef, order: CheckoutRef, customer: Customer } as const;
type Kind = keyof typeof KINDS;
const DAYS: Record<Kind, number> = { bag: 30, checkout: 1, order: 7, customer: 30 };

export const encode = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
/** Undefined when it is not one of ours: a broken cookie is an empty bag, not an error page. */
export function decode<K extends Kind>(kind: K, raw: string | undefined): z.infer<(typeof KINDS)[K]> | undefined {
  if (raw === undefined || raw.length > 4_000) return undefined;
  try {
    const r = KINDS[kind].safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    return r.success ? (r.data as z.infer<(typeof KINDS)[K]>) : undefined;
  } catch {
    return undefined;
  }
}

/** __Host-: over https no other host of the domain can plant one of these. */
const nameOf = (kind: Kind): string => (config().secure ? `__Host-${kind}` : kind);

export const held = async <K extends Kind>(kind: K) => decode(kind, (await cookies()).get(nameOf(kind))?.value);

export async function hold<K extends Kind>(kind: K, v: z.infer<(typeof KINDS)[K]>, seconds = DAYS[kind] * 86_400): Promise<void> {
  (await cookies()).set(nameOf(kind), encode(v), { httpOnly: true, secure: config().secure, sameSite: "lax", path: "/", maxAge: seconds });
}

export async function drop(kind: Kind): Promise<void> {
  (await cookies()).set(nameOf(kind), "", { httpOnly: true, secure: config().secure, sameSite: "lax", path: "/", maxAge: 0 });
}
