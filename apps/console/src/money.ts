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

/** What somebody typed as an amount, in minor units; undefined when it is not one in this currency. */
export function parseMinor(text: string, currency: string): string | undefined {
  try {
    return parse(text.trim().replaceAll(",", ""), currency).minor.toString();
  } catch {
    return undefined;
  }
}
