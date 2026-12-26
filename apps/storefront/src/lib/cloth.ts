// A product without photographs says in its attributes what cloth it is, and it is drawn.
import { z } from "zod";

export const PATTERNS = ["gamcha", "check", "stripe", "border", "temple", "jamdani", "kantha", "block", "slub", "jute", "plait"] as const;
export type Pattern = (typeof PATTERNS)[number];
const HEX = z.string().regex(/^#[0-9a-f]{6}$/i); // it goes into the page's markup
const Colours = z.tuple([HEX, HEX, HEX]);
export type Colours = z.infer<typeof Colours>;
const Cloth = z.object({ pattern: z.enum(PATTERNS), colours: z.record(z.string(), Colours) });

export interface Swatch {
  pattern: Pattern;
  colours: Colours;
}
const PLAIN: Swatch = { pattern: "slub", colours: ["#7d8794", "#98a2ae", "#dfe3e8"] };

/** The cloth of a variant: by the option value that has colours, else the product's first. */
export function clothOf(attributes: Record<string, unknown>, optionValues: readonly string[] = []): Swatch {
  const r = Cloth.safeParse(attributes.cloth);
  if (!r.success) return PLAIN;
  const colours = optionValues.filter((v) => Object.hasOwn(r.data.colours, v)).map((v) => r.data.colours[v])[0] ?? Object.values(r.data.colours)[0];
  return colours === undefined ? PLAIN : { pattern: r.data.pattern, colours };
}

const LABELS: Record<string, string> = { material: "Material", made_in: "Made in", care: "Care", size: "Size", brand: "Brand" };

/** The attributes worth reading, in a fixed order, the shop's own after the usual ones. */
export function facts(attributes: Record<string, unknown>): [string, string][] {
  const said = Object.entries(attributes).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "");
  const rank = (k: string) => (Object.hasOwn(LABELS, k) ? Object.keys(LABELS).indexOf(k) : 99);
  return said.sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)).map(([k, v]) => [(Object.hasOwn(LABELS, k) ? LABELS[k] : undefined) ?? k.charAt(0).toUpperCase() + k.slice(1).replaceAll("_", " "), v]);
}
