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
export const FIELDS = Object.keys(Form.shape) as Field[];

/** What was typed, for showing it again. */
export function typed(f: FormData): Record<Field, string> {
  return Object.fromEntries(FIELDS.map((k) => [k, typeof f.get(k) === "string" ? (f.get(k) as string).slice(0, 400) : ""])) as Record<Field, string>;
}

export function check(values: Record<Field, string>): { ok: Form } | { errors: Partial<Record<Field, string>> } {
  const r = Form.safeParse(values);
  if (r.success) return { ok: r.data };
  const errors: Partial<Record<Field, string>> = {};
  for (const i of r.error.issues) errors[i.path[0] as Field] ??= i.message;
  return { errors };
}
