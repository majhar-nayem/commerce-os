import type { Product } from "./api";

type Variant = Product["variants"][number];

/** The variant the address names, else the first that can be bought, else the first. */
export function chosen(p: Product, sku: string | undefined, buyable: (v: Variant) => boolean): Variant | undefined {
  return p.variants.find((v) => v.sku === sku) ?? p.variants.find(buyable) ?? p.variants[0];
}

export interface Choice {
  value: string;
  sku: string;
  current: boolean;
}

/** For each option, its values, each leading to the variant closest to the one on show. */
export function choices(p: Product, now: Variant): { option: string; values: Choice[] }[] {
  return p.options.map((option, i) => ({
    option,
    values: [...new Set(p.variants.map((v) => v.option_values[i] ?? ""))].map((value) => {
      const same = (v: Variant) => v.option_values.filter((x, j) => j !== i && x === now.option_values[j]).length;
      const best = p.variants.filter((v) => v.option_values[i] === value).reduce((a, v) => (same(v) > same(a) ? v : a));
      return { value, sku: best.sku, current: now.option_values[i] === value };
    }),
  }));
}
