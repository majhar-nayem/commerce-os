import Link from "next/link";
import { api, type Hit } from "@/lib/api";
import { href, pages, parse, SORTS, toQuery, type Browse } from "@/lib/browse";
import { config } from "@/lib/config";
import { price } from "@/lib/money";
import { categories, optional, pictured, shop } from "@/lib/shop";
import { Cloth } from "@/ui/cloth";
import { clothOf } from "@/lib/cloth";
import { Picture } from "@/ui/picture";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

async function heading(b: Browse): Promise<string> {
  if (b.q !== "") return `Results for “${b.q}”`;
  if (b.category === "") return "Everything in the shop";
  return (await optional(categories()))?.find((c) => c.path === b.category)?.name ?? "Nothing here";
}

export async function generateMetadata({ searchParams }: Props) {
  const b = parse(await searchParams);
  if (b.q === "" && b.category === "") return {};
  return { title: await heading(b), ...(b.q === "" ? {} : { robots: { index: false } }) };
}

function from(h: Hit, locale: string): string {
  if (h.price_min_minor === null || h.currency === undefined) return "See the price inside";
  const least = price(h.price_min_minor, h.currency, locale);
  return h.price_max_minor !== null && h.price_max_minor !== h.price_min_minor ? `From ${least}` : least;
}

export default async function Listing({ searchParams }: Props) {
  const b = parse(await searchParams);
  const { locale, tagline } = config();
  const [found, s, title] = await Promise.all([api.search(toQuery(b)), shop(), heading(b)]);
  const looks = await pictured(found);
  const last = pages(found.total);
  const home = b.q === "" && b.category === "" && !b.inStock && b.sort === "" && b.page === 1;
  return (
    <>
      {home ? (
        <section className="rail" aria-label={s.name}>
          <h1>{tagline ?? s.name}</h1>
          <div className="lengths" aria-hidden="true">
            {[...looks.values()].slice(0, 7).map((p) => (
              <Cloth key={p.id} swatch={clothOf(p.attributes)} />
            ))}
          </div>
        </section>
      ) : null}
      <div className="listing">
        <div className="tools">
          {home ? <h2>{title}</h2> : <h1>{title}</h1>}
          <p className="total-found">{found.total === 1 ? "1 product" : `${String(found.total)} products`}</p>
          <form action="/" className="sort">
            {b.q === "" ? null : <input type="hidden" name="q" value={b.q} />}
            {b.category === "" ? null : <input type="hidden" name="category" value={b.category} />}
            <label className="tick">
              <input type="checkbox" name="in_stock" value="1" defaultChecked={b.inStock} /> In stock only
            </label>
            <label>
              Sort by
              <select name="sort" defaultValue={b.sort !== "" ? b.sort : b.q === "" ? "newest" : ""}>
                {b.q === "" ? null : <option value="">Best match</option>}
                {Object.entries(SORTS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="button quiet">
              Show
            </button>
          </form>
        </div>
        {found.products.length === 0 ? (
          <div className="nothing">
            <p>{b.q === "" ? "Nothing here matches that." : `We have nothing that matches “${b.q}”.`}</p>
            <p>
              <Link href="/">See everything in the shop</Link>
            </p>
          </div>
        ) : (
          <ul className="grid">
            {found.products.map((h) => {
              const p = looks.get(h.handle);
              return (
                <li key={h.product_id}>
                  <Link href={`/products/${h.handle}`} prefetch={false}>
                    <span className={h.in_stock ? "hang" : "hang gone"}>{p === undefined ? <Cloth swatch={clothOf({})} /> : <Picture product={p} decorative />}</span>
                    <span className="name">{h.title}</span>
                  </Link>
                  <span className="price">{from(h, locale)}</span>
                  {h.in_stock ? null : <span className="tag">Sold out</span>}
                </li>
              );
            })}
          </ul>
        )}
        {last > 1 ? (
          <nav className="pages" aria-label="Pages">
            {b.page > 1 ? <Link href={href(b, { page: b.page - 1 })}>Previous</Link> : null}
            <span>
              Page {b.page} of {last}
            </span>
            {b.page < last ? <Link href={href(b, { page: b.page + 1 })}>Next</Link> : null}
          </nav>
        ) : null}
      </div>
    </>
  );
}
