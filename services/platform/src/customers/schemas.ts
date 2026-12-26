// What a shopper sends about themself. The merchant is put there by the edge, from the shop's name.
import { z } from "zod";
import { asciiLower } from "../schemas.js";

const uuid = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
// ASCII only: lower-casing maps look-alikes of other scripts onto plain letters, and a link for "K@…" with a
// Kelvin sign must never open the account of "k@…".
const email = z
  .string()
  .trim()
  .max(254)
  .regex(/^[\x21-\x7e]+$/, "must be plain characters")
  .regex(/^[^\s@,;<>()"]+@[^\s@,;<>()"]+\.[^\s@,;<>()"]+$/, "must be an e-mail address")
  .transform(asciiLower);
const printable = (s: string) => !/[\p{Cc}\p{Cs}]/u.test(s);
const text = (max: number) => z.string().trim().min(1).max(max).refine(printable, "must be printable");
const maybe = (max: number) => z.string().trim().max(max).refine(printable, "must be printable").default("");
const phone = z
  .string()
  .trim()
  .regex(/^(\+?[0-9 ()-]{6,24})?$/, "must be digits")
  .default("");
/** Length is what makes a password hard to guess (NIST SP 800-63B); no rules about signs and capitals. */
const password = z.string().min(10).max(200);
/** One that is only read, so that a rule added later keeps nobody out. */
const typed = z.string().min(1).max(200);
const link = z.string().max(100);

export const Shop = z.strictObject({ merchant_id: uuid });
export const AskLink = z.strictObject({ merchant_id: uuid, email });
export const LookLink = z.strictObject({ merchant_id: uuid, link });
export const UseLink = z.strictObject({ merchant_id: uuid, link, password, name: text(200).optional() });
export const SignIn = z.strictObject({ merchant_id: uuid, email, password: typed });
export const SignOut = z.strictObject({ merchant_id: uuid, token: z.string().max(100) });
export const Profile = z.strictObject({ name: text(200), phone });
export const Password = z.strictObject({ current: typed, password });
export const Address = z.strictObject({
  name: text(200),
  phone,
  line1: text(200),
  line2: maybe(200),
  city: text(100),
  region: maybe(100),
  postal_code: maybe(20),
  country: z.string().regex(/^[A-Z]{2}$/),
  is_default: z.boolean().default(false),
});

export type AskLink = z.infer<typeof AskLink>;
export type LookLink = z.infer<typeof LookLink>;
export type UseLink = z.infer<typeof UseLink>;
export type SignIn = z.infer<typeof SignIn>;
export type SignOut = z.infer<typeof SignOut>;
export type Profile = z.infer<typeof Profile>;
export type Password = z.infer<typeof Password>;
export type Address = z.infer<typeof Address>;
