// What a shop sells: the list, and a new product with its variants.
import { useState, type ReactNode } from "react";
import { Link, NavLink, useNavigate, useSearchParams } from "react-router";
import { api } from "../api.js";
import { More, usePages } from "../list.js";
import { useMerchant } from "../merchant.js";
import { MERCHANDISERS, useSession } from "../session.js";
import type { Product, ProductRow } from "../types.js";
import { ActionError, Button, Empty, ErrorNote, Field, Loading, rowKeys, showMissing, Tag, Time, useAction, useIdempotencyKey, useTitle } from "../ui.js";
import { PRODUCT_STATUSES, productStatus } from "../words.js";
import { trail, useCategories, wordFrom } from "./categories.js";

export const productTone = (s: string) => ({ published: "good", scheduled: "info", archived: "bad" })[s] as "good" | "info" | "bad" | undefined;

export function CatalogHead({ children }: { children: ReactNode }) {
  const m = `/m/${useMerchant().id}/catalog`;
  return (
    <>
      <div className="page-head">
        <h1>Catalog</h1>
        <p className="quiet">{children}</p>
      </div>
      <nav className="tabs" aria-label="Catalog">
        <NavLink end to={m}>
          Products
        </NavLink>
        <NavLink to={`${m}/categories`}>Categories</NavLink>
        <NavLink to={`${m}/prices`}>Prices</NavLink>
        <NavLink to={`${m}/promotions`}>Promotions</NavLink>
      </nav>
    </>
  );
}

/** A search box that follows the address, and changes it only when asked to. */
export function Find({ label, value, onFind }: { label: string; value: string; onFind: (text: string) => void }) {
  const [text, setText] = useState(value);
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setText(value);
  }
  return (
    <form
      className="find"
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        onFind(text.trim());
      }}
    >
      <label>
        {label}
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} maxLength={100} autoComplete="off" />
      </label>
      <Button type="submit">Find</Button>
    </form>
  );
}

export function Products() {
  const merchant = useMerchant();
  const { can } = useSession();
  const [params, setParams] = useSearchParams();
  const status = params.get("status") ?? "";
  const text = params.get("q") ?? "";
  useTitle("Products");
  const { q, rows } = usePages<ProductRow>(["products"], `merchants/${merchant.id}/products`, { status, q: text, order: "newest" }, "products");
  const go = (next: { status: string; q: string }) => setParams(Object.entries(next).filter(([, v]) => v !== ""), { replace: true });
  return (
    <main>
      <CatalogHead>Everything this shop sells, sold or is about to sell, the newest first.</CatalogHead>
      <div className="filters">
        <label>
          Status
          <select value={status} onChange={(e) => go({ status: e.target.value, q: text })}>
            <option value="">Any</option>
            {PRODUCT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {productStatus(s)}
              </option>
            ))}
          </select>
        </label>
        <Find label="Title, address or SKU" value={text} onFind={(t) => go({ status, q: t })} />
        {(status !== "" || text !== "") && (
          <Button className="plain" onClick={() => go({ status: "", q: "" })}>
            Clear filters
          </Button>
        )}
        {can(MERCHANDISERS, merchant.id) && (
          <Link className="button" to="new">
            New product
          </Link>
        )}
      </div>
      {q.isPending && <Loading what="products" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (rows.length === 0 ? (
          <Empty title={status === "" && text === "" ? "No products yet." : "Nothing matches."} />
        ) : (
          <>
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Products" onKeyDown={rowKeys}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col">Status</th>
                    <th scope="col">Changed</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.id}>
                      <td className="subject">
                        <Link data-row to={`products/${p.id}`}>
                          {p.title}
                        </Link>
                        <span className="block-line quiet">{p.handle}</span>
                      </td>
                      <td>
                        <Tag tone={productTone(p.status)}>{productStatus(p.status)}</Tag>
                      </td>
                      <td>
                        <Time at={p.updated_at} zone={merchant.timezone} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <More q={q} n={rows.length} />
          </>
        ))}
    </main>
  );
}

const MOST = 100;
/** Every combination of the options' values, the last option turning fastest. */
export const combinations = (values: string[][]): string[][] => values.reduce<string[][]>((all, v) => all.flatMap((c) => v.map((x) => [...c, x])), [[]]);
/** "Red, Blue , Red" → Red, Blue */
export const valuesOf = (text: string): string[] => [...new Set(text.split(",").map((v) => v.trim()))].filter((v) => v !== "");

const HANDLE = /^[a-z0-9][a-z0-9-]{0,119}$/;

export function NewProduct() {
  const merchant = useMerchant();
  const { can } = useSession();
  const navigate = useNavigate();
  const categories = useCategories(merchant.id);
  const [title, setTitle] = useState("");
  const [handle, setHandle] = useState<string>();
  const [description, setDescription] = useState("");
  const [options, setOptions] = useState<{ name: string; values: string }[]>([]);
  const [skus, setSkus] = useState<Record<string, string>>({});
  const [weight, setWeight] = useState("");
  const [chosen, choose] = useState<string[]>([]);
  const [tried, setTried] = useState(false);
  const key = useIdempotencyKey();
  useTitle("New product");

  const address = handle ?? wordFrom(title).slice(0, 120);
  const named = options.filter((o) => o.name.trim() !== "" || o.values.trim() !== "");
  const values = named.map((o) => valuesOf(o.values));
  const many = values.reduce((n, v) => n * v.length, 1);
  const rows = many > MOST ? [] : combinations(values);
  const keyOf = (c: string[]) => JSON.stringify(c);
  const skuOf = (c: string[]) => skus[keyOf(c)] ?? [address, ...c.map(wordFrom)].filter((x) => x !== "").join("-").toUpperCase().slice(0, 64);
  const twice = (sku: string) => rows.filter((c) => skuOf(c).trim().toLowerCase() === sku.trim().toLowerCase()).length > 1;

  const wrong = {
    title: title.trim() === "" ? "Give it a title." : undefined,
    handle: HANDLE.test(address) ? undefined : "Small letters, digits and dashes, starting with a letter or digit.",
    weight: /^\d{0,7}$/.test(weight.trim()) ? undefined : "Whole grams.",
    options: named.map((o, i) =>
      o.name.trim() === "" ? "Say what it is, such as Colour." : values[i]?.length === 0 ? "Say what there is to choose from." : named.findIndex((x) => x.name.trim() === o.name.trim()) !== i ? "This is there already." : undefined,
    ),
    many: many > MOST ? `That makes ${many} variants, and a product has at most ${MOST}.` : undefined,
    skus: rows.some((c) => skuOf(c).trim() === "" || twice(skuOf(c))),
  };
  const create = useAction(
    () => {
      const body = {
        title: title.trim(),
        handle: address,
        description: description.trim(),
        options: named.map((o) => o.name.trim()),
        variants: rows.map((c) => ({ sku: skuOf(c).trim(), option_values: c, ...(weight.trim() === "" ? {} : { weight_grams: Number(weight) }) })),
        category_ids: chosen,
      };
      return api<Product>(`merchants/${merchant.id}/products`, { method: "POST", body, idempotencyKey: key(body) });
    },
    { said: "Draft made", done: (p) => void navigate(`../catalog/products/${p.id}`) },
  );
  if (!can(MERCHANDISERS, merchant.id)) {
    return (
      <main>
        <h1>New product</h1>
        <p className="note">That needs the merchandiser role.</p>
      </main>
    );
  }
  const set = (i: number, o: Partial<{ name: string; values: string }>) => setOptions(options.map((x, n) => (n === i ? { ...x, ...o } : x)));
  return (
    <main>
      <p>
        <Link to="../catalog">← Products</Link>
      </p>
      <div className="page-head">
        <h1>New product</h1>
        <p className="quiet">It starts as a draft: nobody sees it until you put it on sale.</p>
      </div>
      <form
        className="wide-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const bad = wrong.title ?? wrong.handle ?? wrong.weight ?? wrong.many ?? wrong.options.find((x) => x !== undefined);
          if (bad !== undefined || wrong.skus) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!create.isPending) {
            create.mutate(undefined);
          }
        }}
      >
        <Field label="Title" error={tried ? wrong.title : undefined}>
          {(p) => <input {...p} value={title} maxLength={255} onChange={(e) => setTitle(e.target.value)} autoComplete="off" />}
        </Field>
        <Field label="In the address" hint="The last part of the product's link in the shop." error={tried ? wrong.handle : undefined}>
          {(p) => <input {...p} value={address} maxLength={120} onChange={(e) => setHandle(e.target.value)} autoComplete="off" spellCheck={false} />}
        </Field>
        <Field label="Description">{(p) => <textarea {...p} rows={5} value={description} maxLength={20_000} onChange={(e) => setDescription(e.target.value)} />}</Field>
        <Field label="Weight in grams" hint="Of one, for delivery. The same for every variant to begin with." error={tried ? wrong.weight : undefined}>
          {(p) => <input {...p} inputMode="numeric" value={weight} onChange={(e) => setWeight(e.target.value)} autoComplete="off" />}
        </Field>

        <fieldset className="counterparts">
          <legend>What a shopper chooses</legend>
          <p className="hint">Such as a colour or a size, with commas between. Leave it empty when there is one kind only. It cannot be changed later.</p>
          <div className="stack">
            {options.map((o, i) => {
              const at = named.indexOf(o);
              return (
                <div key={i} className="pair">
                  <Field label={`Choice ${i + 1}`} error={tried && at >= 0 && values[at]?.length !== 0 ? wrong.options[at] : undefined}>
                    {(p) => <input {...p} value={o.name} maxLength={50} placeholder="Colour" onChange={(e) => set(i, { name: e.target.value })} autoComplete="off" />}
                  </Field>
                  <Field label={`Values of choice ${i + 1}`} error={tried && at >= 0 && values[at]?.length === 0 ? "Say what there is to choose from." : undefined}>{(p) => <input {...p} value={o.values} maxLength={2000} placeholder="Red, Indigo, Green" onChange={(e) => set(i, { values: e.target.value })} autoComplete="off" />}</Field>
                  <Button className="plain" onClick={() => setOptions(options.filter((_, n) => n !== i))}>
                    Remove<span className="sr"> choice {i + 1}</span>
                  </Button>
                </div>
              );
            })}
            {options.length < 3 && <Button onClick={() => setOptions([...options, { name: "", values: "" }])}>{options.length === 0 ? "Add a choice" : "Add another choice"}</Button>}
          </div>
        </fieldset>
        {wrong.many !== undefined && (
          <p className="field-error" data-missing tabIndex={-1} role="alert">
            {wrong.many}
          </p>
        )}
        {rows.length > 0 && (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Variants">
            <table>
              <caption>{rows.length === 1 ? "Its SKU" : `Its ${rows.length} variants`}</caption>
              <thead>
                <tr>
                  <th scope="col">Variant</th>
                  <th scope="col">SKU</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c, i) => {
                  const sku = skuOf(c);
                  const bad = tried && (sku.trim() === "" || twice(sku));
                  return (
                    <tr key={keyOf(c)}>
                      <td>{c.join(" / ") || "The only one"}</td>
                      <td>
                        <input aria-label={`SKU of ${c.join(" / ") || "the product"}`} value={sku} maxLength={64} onChange={(e) => setSkus({ ...skus, [keyOf(c)]: e.target.value })} autoComplete="off" spellCheck={false} {...(bad ? { "aria-invalid": true, "aria-describedby": `sku-${i}` } : {})} />
                        {bad && <p className="field-error" id={`sku-${i}`}>{sku.trim() === "" ? "It needs a SKU." : "Two variants cannot share a SKU."}</p>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {(categories.data?.length ?? 0) > 0 && (
          <fieldset className="counterparts">
            <legend>Categories</legend>
            <CategoryChoice chosen={chosen} onChange={choose} />
          </fieldset>
        )}
        <ActionError error={create.error} />
        <Button type="submit" primary busy={create.isPending}>
          Make the draft
        </Button>
      </form>
    </main>
  );
}

export function CategoryChoice({ chosen, onChange }: { chosen: string[]; onChange: (ids: string[]) => void }) {
  const all = useCategories(useMerchant().id).data ?? [];
  return (
    <>
      {all.map((c) => (
        <label key={c.id}>
          <input type="checkbox" checked={chosen.includes(c.id)} onChange={(e) => onChange(e.target.checked ? [...chosen, c.id] : chosen.filter((x) => x !== c.id))} />
          {trail(c, all)}
        </label>
      ))}
    </>
  );
}
