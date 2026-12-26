// One product: what it says, its variants with what they cost and how many there are, and whether it is
// on sale. Prices are pricing's and stock is inventory's; they are read beside it, never kept with it.
import { useQueries, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { api } from "../api.js";
import { every } from "../cache.js";
import { dayIn, instantIn } from "../dates.js";
import { readAll } from "../list.js";
import { useMerchant } from "../merchant.js";
import { MERCHANDISERS, STOCK_MANAGERS, useSession } from "../session.js";
import type { PriceList, PriceRow, Product, StockItem, Variant } from "../types.js";
import { ActionError, Button, Dialog, ErrorNote, Field, Loading, showMissing, Tag, Time, useAction, useBase, useIdempotencyKey, useTitle } from "../ui.js";
import { ATTRIBUTES, plain, productStatus } from "../words.js";
import { trail, useCategories } from "./categories.js";
import { PriceCells, PriceOrNone, productPrices, Upcoming, usePriceEdits, usePriceLists } from "./prices.js";
import { CategoryChoice, productTone } from "./products.js";
import { KeepInStock, useLocations } from "./stock.js";

const nameOf = (v: Variant) => v.option_values.join(" / ") || v.sku;

type Open = "details" | "categories" | "schedule" | "variant" | { edit: Variant } | { prices: PriceList } | { stock: Variant } | undefined;

export function ProductPage() {
  const { id = "" } = useParams();
  const merchant = useMerchant();
  const { can } = useSession();
  const [open, setOpen] = useState<Open>();
  const q = useQuery({ queryKey: ["product", id], queryFn: ({ signal }) => api<Product>(`products/${id}`, { signal }), refetchInterval: every(30_000) });
  const lists = usePriceLists(merchant.id);
  const prices = useQueries({ queries: (lists.data ?? []).map((l) => productPrices(l.id, id)) });
  const stock = useQuery({ queryKey: ["stock", "product", id], queryFn: async ({ signal }) => (await readAll<StockItem>(`merchants/${merchant.id}/stock-items`, { product_id: id }, "stock_items", signal)).all });
  const places = useLocations(merchant.id).q;
  const p = q.data;
  useTitle(p?.title ?? "Product");
  const act = useAction((a: { path: string; body?: object }) => api<Product>(a.path, { method: "POST", body: { version: p?.version, ...a.body } }), { said: "Done" });
  if (q.isPending) {
    return (
      <main>
        <Loading what="the product" />
      </main>
    );
  }
  if (p === undefined || p.merchant_id !== merchant.id) {
    return (
      <main>
        <h1>Product</h1>
        {p === undefined ? <ErrorNote error={q.error} onRetry={() => void q.refetch()} /> : <p>It belongs to another merchant.</p>}
      </main>
    );
  }
  const may = can(MERCHANDISERS, merchant.id);
  const active = p.variants.filter((v) => v.status === "active");
  const priceOf = (list: number, variant: string): PriceRow | undefined => prices[list]?.data?.rows.find((r) => r.variant_id === variant);
  const stocked = (variant: string) => stock.data?.filter((s) => s.variant_id === variant) ?? [];
  // The shop sells from open places only.
  const available = (variant: string) => stocked(variant).filter((s) => places.data?.find((l) => l.id === s.location_id)?.status === "active").reduce((n, s) => n + Math.max(0, s.available), 0);
  const counted = stock.data !== undefined && places.data !== undefined;
  // What keeps it from being bought, as far as the other services have answered.
  const missing = [
    ...(active.length === 0 ? ["It has no variant to buy."] : []),
    ...(lists.data !== undefined && prices.every((x) => x.data !== undefined) ? active.filter((v) => !prices.some((_, i) => (priceOf(i, v.id)?.amount_minor ?? null) !== null)).map((v) => `${nameOf(v)} has no price.`) : []),
    ...(!counted ? [] : active.filter((v) => available(v.id) === 0).map((v) => (stocked(v.id).length === 0 ? `${nameOf(v)} is not kept in stock anywhere.` : `${nameOf(v)} is out of stock.`))),
  ];
  const facts = Object.entries(p.attributes).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "");
  const run = (path: string, body: object = {}) => act.mutate({ path, body });
  return (
    <main>
      <p>
        <Link to="../catalog">← Products</Link>
      </p>
      <div className="page-head">
        <h1>{p.title}</h1>
        <p className="meta">
          <Tag tone={productTone(p.status)}>{productStatus(p.status)}</Tag>
          {p.status === "scheduled" && p.publish_at !== null && (
            <span>
              from <Time at={p.publish_at} zone={merchant.timezone} />
            </span>
          )}
          <span>{p.handle}</span>
          <span>
            Changed <Time at={p.updated_at} zone={merchant.timezone} />
          </span>
        </p>
      </div>
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      <ActionError error={act.error} />
      <div className="columns">
        <div className="main-column">
          <section aria-labelledby="variants">
            <div className="section-head">
              <h2 id="variants">Variants</h2>
              {may && p.variants.length < 100 && <Button onClick={() => setOpen("variant")}>Add a variant…</Button>}
            </div>
            {lists.error !== null && <ErrorNote error={lists.error} onRetry={() => void lists.refetch()} />}
            {prices.map((x, i) => x.error !== null && <ErrorNote key={lists.data?.[i]?.id} error={x.error} onRetry={() => void x.refetch()} />)}
            {stock.error !== null && <ErrorNote error={stock.error} onRetry={() => void stock.refetch()} />}
            {places.error !== null && <ErrorNote error={places.error} onRetry={() => void places.refetch()} />}
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Variants">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{p.options.join(" / ") || "Variant"}</th>
                    {lists.data?.map((l) => (
                      <th key={l.id} scope="col" className="num">
                        {lists.data.length > 1 ? `${l.name}, ` : "Price, "}
                        {l.currency}
                      </th>
                    ))}
                    <th scope="col" className="num">
                      Available
                    </th>
                    {(may || can(STOCK_MANAGERS, merchant.id)) && <th scope="col">Do</th>}
                  </tr>
                </thead>
                <tbody>
                  {p.variants.map((v) => {
                    const at = stocked(v.id);
                    return (
                      <tr key={v.id}>
                        <td>
                          {nameOf(v)} {v.status === "archived" && <Tag tone="bad">Withdrawn</Tag>}
                          <span className="block-line quiet">
                            {v.sku}
                            {v.weight_grams !== null && `, ${v.weight_grams} g`}
                          </span>
                        </td>
                        {lists.data?.map((l, i) => (
                          <td key={l.id} className="num">
                            {prices[i]?.data === undefined ? "…" : <PriceOrNone row={priceOf(i, v.id)} currency={l.currency} />}
                          </td>
                        ))}
                        <td className="num">{!counted ? "…" : at.length === 0 ? <span className="quiet">Not kept</span> : available(v.id)}</td>
                        {(may || can(STOCK_MANAGERS, merchant.id)) && (
                          <td className="row-actions">
                            {may && (
                              <>
                                <Button onClick={() => setOpen({ edit: v })}>
                                  Edit…<span className="sr"> {nameOf(v)}</span>
                                </Button>
                                <Button className="plain" busy={act.isPending} onClick={() => run(`variants/${v.id}/${v.status === "active" ? "archive" : "activate"}`)}>
                                  {v.status === "active" ? "Withdraw" : "Bring back"}
                                  <span className="sr"> {nameOf(v)}</span>
                                </Button>
                              </>
                            )}
                            {can(STOCK_MANAGERS, merchant.id) && v.status === "active" && stock.data !== undefined && at.length === 0 && (
                              <Button onClick={() => setOpen({ stock: v })}>
                                Keep in stock…<span className="sr"> {nameOf(v)}</span>
                              </Button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="actions">
              {may &&
                lists.data?.map((l, i) => (
                  <Button key={l.id} disabled={prices[i]?.data === undefined || p.variants.length === 0} onClick={() => setOpen({ prices: l })}>
                    Change prices{lists.data.length > 1 ? ` in ${l.name}` : ""}…
                  </Button>
                ))}
              {(stock.data?.length ?? 0) > 0 && (
                <Link className="button" to={`../stock?product=${p.id}`}>
                  See its stock
                </Link>
              )}
            </div>
          </section>
          <section aria-labelledby="details">
            <div className="section-head">
              <h2 id="details">What the shop says</h2>
              {may && <Button onClick={() => setOpen("details")}>Edit…</Button>}
            </div>
            <p className="written">{p.description || <span className="quiet">No description.</span>}</p>
            {facts.length > 0 && (
              <dl className="facts">
                {facts.map(([k, v]) => (
                  <div key={k}>
                    <dt>{ATTRIBUTES[k] ?? plain(k)}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            )}
          </section>
          <section aria-labelledby="pictures">
            <h2 id="pictures">Pictures</h2>
            {p.media.length === 0 ? (
              <p className="quiet">None. They are added through the API for now.</p>
            ) : (
              <ul className="plain-list">
                {p.media.map((m) => (
                  <li key={m.id}>{m.alt_text || <span className="quiet">Without a description, so some shoppers cannot tell what it shows ({m.object_key.split("/").at(-1)})</span>}</li>
                ))}
              </ul>
            )}
          </section>
        </div>
        <aside className="side-column" aria-label="On sale">
          <section aria-labelledby="sale">
            <h2 id="sale">{p.status === "published" ? "On sale" : "Not on sale"}</h2>
            {missing.length > 0 && p.status !== "archived" && (
              <div className="note note-warn">
                <div>
                  <p>{p.status === "published" ? "Shoppers see it, but:" : "Before it sells:"}</p>
                  <ul className="bullets">
                    {missing.slice(0, 6).map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                    {missing.length > 6 && <li>And {missing.length - 6} more.</li>}
                  </ul>
                </div>
              </div>
            )}
            {may ? (
              <div className="stack">
                {p.status !== "published" && (
                  <>
                    <Button primary busy={act.isPending} onClick={() => run(`products/${p.id}/publish`)}>
                      Put on sale
                    </Button>
                    <Button onClick={() => setOpen("schedule")}>{p.status === "scheduled" ? "Another time…" : "Put on sale later…"}</Button>
                  </>
                )}
                {p.status !== "draft" && (
                  <Button busy={act.isPending} onClick={() => run(`products/${p.id}/unpublish`)}>
                    Back to a draft
                  </Button>
                )}
                {p.status !== "archived" && (
                  <Button danger busy={act.isPending} onClick={() => run(`products/${p.id}/archive`)}>
                    Withdraw it
                  </Button>
                )}
                <p className="hint">Orders keep what was bought, whatever happens to the product.</p>
              </div>
            ) : (
              <p className="quiet">Changing it needs the merchandiser role.</p>
            )}
          </section>
          <section aria-labelledby="in">
            <h2 id="in">Categories</h2>
            <InCategories product={p} />
            {may && <Button onClick={() => setOpen("categories")}>Change…</Button>}
          </section>
        </aside>
      </div>
      {open === "details" && <Details product={p} onClose={() => setOpen(undefined)} />}
      {open === "categories" && <Filed product={p} onClose={() => setOpen(undefined)} />}
      {open === "schedule" && <Later product={p} onClose={() => setOpen(undefined)} />}
      {open === "variant" && <EditVariant product={p} onClose={() => setOpen(undefined)} />}
      {typeof open === "object" && "edit" in open && <EditVariant product={p} variant={open.edit} onClose={() => setOpen(undefined)} />}
      {typeof open === "object" && "prices" in open && <ProductPrices product={p} list={open.prices} onClose={() => setOpen(undefined)} />}
      {typeof open === "object" && "stock" in open && <KeepInStock variantID={open.stock.id} name={`${p.title}, ${nameOf(open.stock)}`} onClose={() => setOpen(undefined)} />}
    </main>
  );
}

function InCategories({ product }: { product: Product }) {
  const all = useCategories(useMerchant().id).data ?? product.categories;
  return product.categories.length === 0 ? (
    <p className="quiet">None: shoppers find it by searching only.</p>
  ) : (
    <ul className="plain-list">
      {product.categories.map((c) => (
        <li key={c.id}>{trail(c, all)}</li>
      ))}
    </ul>
  );
}

/** Says what a field holds now, where somebody changed it since this form was opened. */
const theirs = (was: string, now: string): string | undefined => (was === now ? undefined : `Somebody changed it to “${now}” meanwhile.`);

function Details({ product, onClose }: { product: Product; onClose: () => void }) {
  const [was] = useState(product); // what the form began with: only what differs from it is sent
  const { base, refused } = useBase(product.version, "current_version");
  const text = (p: Product, k: string) => (typeof p.attributes[k] === "string" ? (p.attributes[k] as string) : "");
  const [form, setForm] = useState(() => ({ title: was.title, handle: was.handle, description: was.description, ...Object.fromEntries(Object.keys(ATTRIBUTES).map((k) => [`a.${k}`, text(was, k)])) }) as Record<string, string>);
  const [tried, setTried] = useState(false);
  const at = (k: string) => form[k] ?? "";
  const put = (k: string) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const save = useAction(
    () => {
      const attributes = Object.fromEntries(Object.keys(ATTRIBUTES).flatMap((k) => (at(`a.${k}`).trim() === text(was, k) ? [] : [[k, at(`a.${k}`).trim()]])));
      return api(`products/${product.id}`, {
        method: "PATCH",
        body: {
          version: base,
          ...(at("title").trim() === was.title ? {} : { title: at("title").trim() }),
          ...(at("handle") === was.handle ? {} : { handle: at("handle") }),
          ...(at("description") === was.description ? {} : { description: at("description") }),
          // Sent whole, so the ones not shown here go along as they are.
          ...(Object.keys(attributes).length === 0 ? {} : { attributes: Object.fromEntries(Object.entries({ ...product.attributes, ...attributes }).filter(([, v]) => v !== "")) }),
        },
      });
    },
    { said: "Saved", done: onClose },
  );
  const wrong = { title: at("title").trim() === "" ? "Give it a title." : undefined, handle: /^[a-z0-9][a-z0-9-]{0,119}$/.test(at("handle")) ? undefined : "Small letters, digits and dashes, starting with a letter or digit." };
  return (
    <Dialog title="What the shop says" onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (wrong.title !== undefined || wrong.handle !== undefined) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!save.isPending) {
            save.mutate(undefined, { onError: refused });
          }
        }}
      >
        <Field label="Title" hint={theirs(was.title, product.title)} error={tried ? wrong.title : undefined}>
          {(p) => <input {...p} value={at("title")} maxLength={255} onChange={put("title")} autoComplete="off" />}
        </Field>
        <Field label="In the address" hint={theirs(was.handle, product.handle) ?? "Links to the old one stop working."} error={tried ? wrong.handle : undefined}>
          {(p) => <input {...p} value={at("handle")} maxLength={120} onChange={put("handle")} autoComplete="off" spellCheck={false} />}
        </Field>
        <Field label="Description" hint={was.description === product.description ? undefined : at("description") === was.description ? "Somebody changed it meanwhile. Theirs stays unless you change this." : "Somebody changed it meanwhile: saving yours replaces theirs."}>
          {(p) => <textarea {...p} rows={6} value={at("description")} maxLength={20_000} onChange={put("description")} />}
        </Field>
        {Object.entries(ATTRIBUTES).map(([k, label]) => (
          <Field key={k} label={label} hint={theirs(text(was, k), text(product, k))}>
            {(p) => <input {...p} value={at(`a.${k}`)} maxLength={300} onChange={put(`a.${k}`)} autoComplete="off" />}
          </Field>
        ))}
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          Save
        </Button>
      </form>
    </Dialog>
  );
}

function Filed({ product, onClose }: { product: Product; onClose: () => void }) {
  const { base, refused } = useBase(product.version, "current_version");
  // Only what was ticked or unticked here: the rest stays as it is by now, whoever changed it.
  const [ticked, tick] = useState<ReadonlyMap<string, boolean>>(new Map());
  const filed = product.categories.map((c) => c.id);
  const chosen = [...filed.filter((id) => ticked.get(id) !== false), ...[...ticked].filter(([id, on]) => on && !filed.includes(id)).map(([id]) => id)];
  const choose = (ids: string[]) => {
    const flipped = [...ids.filter((id) => !chosen.includes(id)).map((id) => [id, true] as const), ...chosen.filter((id) => !ids.includes(id)).map((id) => [id, false] as const)];
    tick(new Map([...ticked, ...flipped]));
  };
  const save = useAction(() => api(`products/${product.id}/categories`, { method: "PUT", body: { version: base, category_ids: chosen } }), { said: "Saved", done: onClose });
  const all = useCategories(useMerchant().id);
  return (
    <Dialog title="Categories" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!save.isPending) {
            save.mutate(undefined, { onError: refused });
          }
        }}
      >
        {all.data?.length === 0 ? (
          <p>There are no categories yet.</p>
        ) : (
          <fieldset className="counterparts">
            <legend>Shoppers find it under</legend>
            <CategoryChoice chosen={chosen} onChange={choose} />
          </fieldset>
        )}
        {chosen.length > 20 && <p className="field-error">At most 20.</p>}
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending} disabled={chosen.length > 20}>
          Save
        </Button>
      </form>
    </Dialog>
  );
}

function Later({ product, onClose }: { product: Product; onClose: () => void }) {
  const { timezone } = useMerchant();
  const { base, refused } = useBase(product.version, "current_version");
  const [day, setDay] = useState("");
  const [time, setTime] = useState("09:00");
  const [wrong, setWrong] = useState<string>();
  const save = useAction((publish_at: string) => api(`products/${product.id}/schedule`, { method: "POST", body: { version: base, publish_at } }), { said: "Planned", done: onClose });
  return (
    <Dialog title="Put on sale later" onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const at = day === "" || time === "" ? undefined : instantIn(timezone, day, time);
          const bad = at === undefined ? "Say on which day and at what time." : Date.parse(at) <= Date.now() ? "That has passed already." : undefined;
          if (bad !== undefined || at === undefined) {
            showMissing(e.currentTarget, () => setWrong(bad));
          } else if (!save.isPending) {
            setWrong(undefined);
            save.mutate(at, { onError: refused });
          }
        }}
      >
        <Field label="Day" error={wrong}>
          {(p) => <input {...p} type="date" min={dayIn(timezone)} value={day} onChange={(e) => setDay(e.target.value)} />}
        </Field>
        <Field label="Time" hint={`As the clock shows in ${timezone.split("/").at(-1)?.replaceAll("_", " ")}.`}>
          {(p) => <input {...p} type="time" value={time} onChange={(e) => setTime(e.target.value)} />}
        </Field>
        <p className="hint">If every variant has been withdrawn by then, it goes back to a draft instead.</p>
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          Plan it
        </Button>
      </form>
    </Dialog>
  );
}

function EditVariant({ product, variant, onClose }: { product: Product; variant?: Variant; onClose: () => void }) {
  const [was] = useState(variant);
  const { base, refused } = useBase(product.version, "current_version");
  const [sku, setSku] = useState(was?.sku ?? "");
  const [values, setValues] = useState(was?.option_values ?? product.options.map(() => ""));
  const [weight, setWeight] = useState(was?.weight_grams == null ? "" : String(was.weight_grams));
  const [barcode, setBarcode] = useState(was?.barcode ?? "");
  const [tax, setTax] = useState(was?.tax_class ?? "standard");
  const [tried, setTried] = useState(false);
  const clean = values.map((v) => v.trim());
  const save = useAction(
    () => {
      const grams = weight.trim() === "" ? {} : { weight_grams: Number(weight) };
      if (was === undefined) {
        return api(`products/${product.id}/variants`, { method: "POST", body: { version: base, sku: sku.trim(), option_values: clean, tax_class: tax, barcode: barcode.trim(), ...grams } });
      }
      return api(`variants/${was.id}`, {
        method: "PATCH",
        body: {
          version: base,
          ...(sku.trim() === was.sku ? {} : { sku: sku.trim() }),
          ...(clean.join("\n") === was.option_values.join("\n") ? {} : { option_values: clean }),
          ...(tax === was.tax_class ? {} : { tax_class: tax }),
          ...(barcode.trim() === (was.barcode ?? "") ? {} : { barcode: barcode.trim() }),
          ...(Number(weight) === was.weight_grams ? {} : grams),
        },
      });
    },
    { said: "Saved", done: onClose },
  );
  const wrong = {
    sku: sku.trim() === "" ? "It needs a SKU." : undefined,
    values: clean.map((v) => (v === "" ? "Say which." : undefined)),
    weight: !/^\d{0,7}$/.test(weight.trim()) ? "Whole grams." : weight.trim() === "" && was?.weight_grams != null ? "A weight can be corrected, not removed." : undefined,
    tax: /^[a-z_]{2,40}$/.test(tax) ? undefined : "Small letters and underscores.",
  };
  return (
    <Dialog title={was === undefined ? "Add a variant" : `Edit ${nameOf(was)}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if ([wrong.sku, wrong.weight, wrong.tax, ...wrong.values].some((x) => x !== undefined)) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!save.isPending) {
            save.mutate(undefined, { onError: refused });
          }
        }}
      >
        {product.options.map((o, i) => (
          <Field key={o} label={o} error={tried ? wrong.values[i] : undefined}>
            {(p) => <input {...p} value={values[i] ?? ""} maxLength={100} onChange={(e) => setValues(values.map((v, n) => (n === i ? e.target.value : v)))} autoComplete="off" />}
          </Field>
        ))}
        <Field label="SKU" hint={was === undefined ? undefined : "Orders keep the SKU they were placed with."} error={tried ? wrong.sku : undefined}>
          {(p) => <input {...p} value={sku} maxLength={64} onChange={(e) => setSku(e.target.value)} autoComplete="off" spellCheck={false} />}
        </Field>
        <Field label="Weight in grams" error={tried ? wrong.weight : undefined}>
          {(p) => <input {...p} inputMode="numeric" value={weight} onChange={(e) => setWeight(e.target.value)} autoComplete="off" />}
        </Field>
        <Field label="Barcode">{(p) => <input {...p} value={barcode} maxLength={64} onChange={(e) => setBarcode(e.target.value)} autoComplete="off" />}</Field>
        <Field label="Tax class" hint="Which of the tax rates applies." error={tried ? wrong.tax : undefined}>
          {(p) => <input {...p} value={tax} maxLength={40} onChange={(e) => setTax(e.target.value)} autoComplete="off" spellCheck={false} />}
        </Field>
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          Save
        </Button>
      </form>
    </Dialog>
  );
}

function ProductPrices({ product, list, onClose }: { product: Product; list: PriceList; onClose: () => void }) {
  const q = useQuery(productPrices(list.id, product.id));
  const edits = usePriceEdits(list, q.data?.version?.id ?? null);
  const names = new Map(product.variants.map((v) => [v.id, nameOf(v)]));
  // A variant made a moment ago is not known to pricing yet.
  const unknown = product.variants.filter((v) => v.status === "active" && q.data?.rows.every((r) => r.variant_id !== v.id) === true);
  return (
    <Dialog title={`Prices in ${list.name}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (edits.bad > 0) {
            e.currentTarget.querySelector<HTMLElement>("[aria-invalid]")?.focus();
          } else if (edits.changes.length === 0) {
            onClose();
          } else if (!edits.busy) {
            edits.publish(edits.changes.map((c) => c.change), onClose);
          }
        }}
      >
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Prices">
          <table>
            <thead>
              <tr>
                <th scope="col">{product.options.join(" / ") || "Variant"}</th>
                <th scope="col" className="num">
                  Price, {list.currency}
                </th>
                <th scope="col" className="num">
                  Before
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data?.rows.map((r) => (
                <tr key={r.variant_id}>
                  <td>{names.get(r.variant_id) ?? r.sku}</td>
                  <PriceCells row={r} edits={edits} currency={list.currency} name={names.get(r.variant_id) ?? r.sku} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {unknown.length > 0 && <p className="note">{unknown.map(nameOf).join(", ")} can be priced in a moment: pricing has not heard of it yet.</p>}
        <p className="hint">A price before is shown struck through. Leave the price empty and it cannot be bought. Shoppers pay the new prices at once.</p>
        <Upcoming at={q.data?.upcoming?.valid_from} />
        <ActionError error={edits.error} />
        <Button type="submit" primary busy={edits.busy}>
          Publish
        </Button>
      </form>
    </Dialog>
  );
}
