import type { Quote } from "@/lib/api";
import { price } from "@/lib/money";

/** What an order comes to, line by line, as the shop reckoned it. */
export function Totals({ quote, currency, locale }: { quote: Omit<Quote, "lines" | "not_applied">; currency: string; locale: string }) {
  const p = (minor: string) => price(minor, currency, locale);
  const rows: [string, string][] = [["Goods", p(quote.subtotal_minor)]];
  if (BigInt(quote.discount_minor) !== 0n) rows.push(["Discount", p(quote.discount_minor)]);
  rows.push(["Delivery", BigInt(quote.shipping_minor) === 0n ? "Free" : p(quote.shipping_minor)]);
  if (!quote.tax_inclusive) rows.push(["Tax", p(quote.tax_minor)]);
  return (
    <dl className="totals">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
      <div className="total">
        <dt>Total</dt>
        <dd>{p(quote.total_minor)}</dd>
      </div>
      {quote.tax_inclusive && BigInt(quote.tax_minor) !== 0n ? (
        <div className="aside">
          <dt>Tax in this total</dt>
          <dd>{p(quote.tax_minor)}</dd>
        </div>
      ) : null}
    </dl>
  );
}
