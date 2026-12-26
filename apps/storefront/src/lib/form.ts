// The checkout form, checked before anything is asked of the shop.
import { z } from "zod";

const text = (max: number, missing: string) => z.string().trim().min(1, missing).max(max, `Use at most ${String(max)} characters.`);
const maybe = (max: number) => z.string().trim().max(max, `Use at most ${String(max)} characters.`);

export const Form = z.object({
  email: z.string().trim().max(254, "That address is too long.").pipe(z.email("Enter an email address, like name@example.com.")),
  name: text(200, "Enter the name of whoever receives the parcel."),
  phone: z
    .string()
    .trim()
    .refine((s) => s === "" || /^\+?[0-9 ()-]{6,24}$/.test(s), "Enter a phone number with digits only, or leave it empty."),
  line1: text(200, "Enter the street and house number."),
  line2: maybe(200),
  city: text(100, "Enter the city or town."),
  region: maybe(100),
  postal_code: maybe(20),
  country: z.string().regex(/^[A-Z]{2}$/, "Choose a country."),
  rate: z.string().regex(/^[0-9a-f-]{36}$/, "Choose how it should be delivered."),
  code: maybe(64),
});
export type Form = z.infer<typeof Form>;
export type Field = keyof Form;

export const AddressForm = Form.pick({ name: true, phone: true, line1: true, line2: true, city: true, region: true, postal_code: true, country: true });
export const ProfileForm = z.object({ name: text(200, "Enter your name."), phone: Form.shape.phone });
/** One password is long enough or it is not; how it is made up is nobody's business. */
export const newPassword = z.string().min(10, "Use at least 10 characters.").max(200, "Use at most 200 characters.");

type Values<K extends string> = Record<K, string>;
type Errors<K extends string> = Partial<Record<K, string>>;
/** What a form answers when it could not be taken: what was typed, and what is wrong with it. */
export interface Typed<K extends string> {
  values: Values<K>;
  errors: Errors<K>;
  problem?: string;
}

/** What was typed, for showing it again. */
export function typed<S extends z.ZodRawShape>(schema: z.ZodObject<S>, f: FormData): Values<keyof S & string> {
  return Object.fromEntries(Object.keys(schema.shape).map((k) => [k, typeof f.get(k) === "string" ? (f.get(k) as string).slice(0, 400) : ""])) as Values<keyof S & string>;
}

export function check<S extends z.ZodRawShape>(schema: z.ZodObject<S>, values: Values<keyof S & string>): { ok: z.infer<z.ZodObject<S>> } | { errors: Errors<keyof S & string> } {
  const r = schema.safeParse(values);
  if (r.success) return { ok: r.data };
  const errors: Errors<string> = {};
  for (const i of r.error.issues) errors[String(i.path[0])] ??= i.message;
  return { errors: errors as Errors<keyof S & string> };
}
