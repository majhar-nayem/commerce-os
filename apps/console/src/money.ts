// Amounts for people. Values stay integers in minor units, as strings or bigint, all the way to the
// text; how many decimals a currency has comes from the shared money library.
import { exponent, format as plain, parse } from "@commerceos/money";

const digits = new Map<string, Intl.NumberFormat>();

export function isCurrency(code: string): boolean {
  try {
    exponent(code);
    return true;
  } catch {
    return false;
  }
}

/** "-1250050", "BDT" → "−12,500.50". The code is shown beside it, once, not repeated per amount. */
export function formatMinor(minor: string | bigint, currency: string): string {
  if (!isCurrency(currency)) {
    return `${String(minor)} minor units`; // how many decimals is not known, so none are claimed
  }
  let nf = digits.get(currency);
  if (nf === undefined) {
    const places = exponent(currency);
    nf = new Intl.NumberFormat("en", { minimumFractionDigits: places, maximumFractionDigits: places });
    digits.set(currency, nf);
  }
  // Given a decimal string, NumberFormat is exact at any size; given a number it would not be.
  return nf.format(plain({ minor: BigInt(minor), currency }) as Intl.StringNumericLiteral).replace("-", "\u2212");
}

export const absolute = (minor: string | bigint): bigint => {
  const v = BigInt(minor);
  return v < 0n ? -v : v;
};

/** Commas where thousands or lakhs are parted: 1,000.00 and 12,50,000, but not 12,50. */
const GROUPED = /^-?\d{1,3}(,\d{2,3})*,\d{3}(\.\d*)?$/;

/** What somebody typed as an amount, in minor units; undefined when it is not one in this currency. */
export function parseMinor(text: string, currency: string): string | undefined {
  if (text.includes(",") && !GROUPED.test(text.trim())) {
    return undefined; // a decimal comma, most likely: guessing would be a hundred times off
  }
  try {
    return parse(text.trim().replaceAll(",", ""), currency).minor.toString();
  } catch {
    return undefined;
  }
}

/** An amount as somebody would type it: "1250.50". */
export const typedMinor = (minor: string | null, currency: string): string => (minor === null ? "" : plain({ minor: BigInt(minor), currency }));

/** "12.5" (percent) → "0.125", exactly; undefined when it is not above 0 and at most 100. */
export function parsePercent(text: string): string | undefined {
  const m = /^(\d{1,3})(?:\.(\d{1,4}))?$/.exec(text.trim().replace(/\s*%$/, ""));
  if (m === null) {
    return undefined;
  }
  const units = BigInt(m[1] as string) * 10_000n + BigInt((m[2] ?? "").padEnd(4, "0")); // millionths
  return units <= 0n || units > 1_000_000n ? undefined : units === 1_000_000n ? "1" : `0.${units.toString().padStart(6, "0").replace(/0+$/, "")}`;
}

/** "0.125" → "12.5". */
export function formatPercent(share: string): string {
  const [whole = "0", part = ""] = share.split(".");
  const digits = part.padEnd(6, "0");
  const n = (BigInt(whole) * 100n + BigInt(digits.slice(0, 2))).toString();
  const rest = digits.slice(2).replace(/0+$/, "");
  return rest === "" ? n : `${n}.${rest}`;
}
