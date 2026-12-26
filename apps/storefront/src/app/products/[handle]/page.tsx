import Link from "next/link";
import { notFound } from "next/navigation";
import { api } from "@/lib/api";
import { choices, chosen } from "@/lib/choose";
import { clothOf, facts } from "@/lib/cloth";
import { config } from "@/lib/config";
import { price } from "@/lib/money";
import { optional, prices, product, shop } from "@/lib/shop";
import { Cloth } from "@/ui/cloth";
import { AddToBag } from "@/ui/forms";
import { Picture } from "@/ui/picture";

type Props = { params: Promise<{ handle: string }>; searchParams: Promise<{ v?: string | string[] }> };

export async function generateMetadata({ params }: Props) {
  const p = await product((await params).handle);
  if (p === null) return { title: "Not found" };
  return { title: p.seo.title ?? p.title, description: p.seo.description ?? p.description, alternates: { canonical: `/products/${p.handle}` } };
}

export default async function ProductPage({ params, searchParams }: Props) {
  const [p, s, { v }] = await Promise.all([product((await params).handle), shop(), searchParams]);
  if (p === null) notFound();
  const ids = p.variants.map((x) => x.id);
  const [cost, stock] = await Promise.all([optional(prices(ids, s.currency)), optional(api.inStock(ids))]);
  const now = chosen(p, typeof v === "string" ? v : undefined, (x) => stock?.get(x.id) === true && cost?.has(x.id) === true);
  if (now === undefined) notFound();
  const amount = cost?.get(now.id);
  const inStock = stock?.get(now.id);
  const shelf = p.categories.at(-1);
  const { locale } = config();
  return (
    <article className="product">
      <div className="hang">
        <Picture product={p} variant={now} />
      </div>
      <div className="about">
        {shelf === undefined ? null : (
          <p className="shelf">
            <Link href={`/?category=${encodeURIComponent(shelf.path)}`}>{shelf.name}</Link>
          </p>
        )}
        <h1>{p.title}</h1>
        <p className="price">{amount !== undefined ? price(amount, s.currency, locale) : cost === undefined ? "The price is not available right now." : "Not for sale right now."}</p>
        <p className="lead">{p.description}</p>
        {choices(p, now).map((o) => (
          <nav key={o.option} aria-label={o.option} className="options">
            <span aria-hidden="true">{o.option}</span>
            <ul>
              {o.values.map((c) => (
                <li key={c.value}>
                  <Link href={`/products/${p.handle}?v=${encodeURIComponent(c.sku)}`} replace scroll={false} {...(c.current ? { "aria-current": "true" as const } : {})}>
                    {p.options.length > 0 && o.option.toLowerCase().startsWith("colo") ? <Cloth swatch={clothOf(p.attributes, [c.value])} flat /> : null}
                    {c.value}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        ))}
        {amount === undefined ? null : inStock === false ? (
          <p className="sold-out">Sold out{now.option_values.length === 0 ? "" : ` in ${now.option_values.join(", ")}`}.</p>
        ) : (
          <AddToBag key={now.id} variant={now.id} label={`Add to bag: ${[p.title, ...now.option_values].join(", ")}`} />
        )}
        <dl className="facts">
          {facts(p.attributes).map(([k, x]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{x}</dd>
            </div>
          ))}
        </dl>
      </div>
    </article>
  );
}
