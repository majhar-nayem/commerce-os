// Amounts for shoppers. They stay integers in minor units, as strings or bigint, up to the text.
import { exponent, format as plain } from "@commerceos/money";

const formats = new Map<string, Intl.NumberFormat>();

/** "125000", "BDT" → "৳1,250.00": exact at any size, because NumberFormat is given a decimal string. */
export function price(minor: string | bigint, currency: string, locale: string): string {
  const key = `${locale} ${currency}`;
  let f = formats.get(key);
  if (f === undefined) {
    const places = exponent(currency);
    f = new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol", minimumFractionDigits: places, maximumFractionDigits: places });
    formats.set(key, f);
  }
  return f.format(plain({ minor: BigInt(minor), currency }) as Intl.StringNumericLiteral).replace("-", "\u2212");
}
