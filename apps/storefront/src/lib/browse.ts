// The listing's address: what is searched, filtered and sorted is all in it, so it can be shared.
export const SORTS = { newest: "Newest", price_asc: "Price, low to high", price_desc: "Price, high to low" } as const;
export type Sort = keyof typeof SORTS;
export const PAGE = 24;
/** The search service looks no further than this. */
const LAST_PAGE = Math.floor(1_000 / PAGE);

export interface Browse {
  q: string;
  category: string;
  inStock: boolean;
  /** Empty: best match when searching, else the newest first. */
  sort: Sort | "";
  page: number;
}
type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] : v) ?? "";

/** Whatever the address says that makes no sense is left out rather than refused. */
export function parse(p: Params): Browse {
  const sort = one(p.sort);
  const page = Number(one(p.page));
  return {
    q: [...one(p.q).trim()].slice(0, 200).join(""),
    category: /^[a-z0-9_.-]{1,600}$/i.test(one(p.category)) ? one(p.category) : "",
    inStock: one(p.in_stock) === "1",
    sort: Object.hasOwn(SORTS, sort) ? (sort as Sort) : "",
    page: Number.isInteger(page) && page >= 1 ? Math.min(page, LAST_PAGE + 1) : 1,
  };
}

export function toQuery(b: Browse): Record<string, string> {
  return {
    limit: String(PAGE),
    offset: String((b.page - 1) * PAGE),
    sort: b.sort !== "" ? b.sort : b.q === "" ? "newest" : "relevance",
    ...(b.q === "" ? {} : { q: b.q }),
    ...(b.category === "" ? {} : { category: b.category }),
    ...(b.inStock ? { in_stock: "true" } : {}),
  };
}

/** A link to the listing with something changed. Anything but turning the page goes back to the first. */
export function href(b: Browse, change: Partial<Browse>): string {
  const n = { ...b, page: 1, ...change };
  const q = new URLSearchParams();
  if (n.q !== "") q.set("q", n.q);
  if (n.category !== "") q.set("category", n.category);
  if (n.inStock) q.set("in_stock", "1");
  if (n.sort !== "") q.set("sort", n.sort);
  if (n.page > 1) q.set("page", String(n.page));
  return q.size === 0 ? "/" : `/?${q.toString()}`;
}

export const pages = (total: number): number => Math.min(Math.max(1, Math.ceil(total / PAGE)), LAST_PAGE + 1);
