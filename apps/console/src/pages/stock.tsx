// Stock: how many of each variant are where, and why. Quantities only change by what happened to the
// goods (they came, went, moved or were miscounted), and every one of those stays in the item's ledger.
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link, NavLink, useNavigate, useParams, useSearchParams } from "react-router";
import { api, query } from "../api.js";
import { every } from "../cache.js";
import { dayIn } from "../dates.js";
import { More, readAll, usePages } from "../list.js";
import { useMerchant } from "../merchant.js";
import { STOCK_MANAGERS, useMembers, useSession } from "../session.js";
import type { Location, Movement, Product, StockItem } from "../types.js";
import { ActionError, Button, Dialog, Empty, ErrorNote, Field, Loading, rowKeys, showMissing, Tag, Time, useAction, useBase, useIdempotencyKey, useTitle } from "../ui.js";
import { locationKind, movement } from "../words.js";
import { Find } from "./products.js";

function StockHead({ children }: { children: ReactNode }) {
  const m = `/m/${useMerchant().id}/stock`;
  return (
    <>
      <div className="page-head">
        <h1>Stock</h1>
        <p className="quiet">{children}</p>
      </div>
      <nav className="tabs" aria-label="Stock">
        <NavLink end to={m}>
          What there is
        </NavLink>
        <NavLink to={`${m}/locations`}>Places</NavLink>
      </nav>
    </>
  );
}

export function useLocations(merchantID: string) {
  const q = useQuery({
    queryKey: ["locations", merchantID],
    queryFn: async ({ signal }) => (await readAll<Location>(`merchants/${merchantID}/locations`, {}, "locations", signal)).all,
    staleTime: 30_000,
  });
  return { q, name: (id: string) => q.data?.find((l) => l.id === id)?.name ?? "…" };
}

const isLow = (s: StockItem) => s.low_stock_threshold !== null && s.available <= s.low_stock_threshold;
const Level = ({ item }: { item: StockItem }) => (item.available <= 0 ? <Tag tone="bad">Out</Tag> : isLow(item) ? <Tag tone="warn">Low</Tag> : null);

export function Stock() {
  const merchant = useMerchant();
  const [params, setParams] = useSearchParams();
  const at = (k: string) => params.get(k) ?? "";
  const filter = { sku: at("sku"), level: at("level"), location_id: at("location"), product_id: at("product") };
  const locations = useLocations(merchant.id);
  const product = useQuery({ queryKey: ["product", filter.product_id], queryFn: ({ signal }) => api<Product>(`products/${filter.product_id}`, { signal }), enabled: filter.product_id !== "" });
  useTitle("Stock");
  const { q, rows } = usePages<StockItem>(["stock"], `merchants/${merchant.id}/stock-items`, filter, "stock_items");
  const go = (next: Record<string, string>) => setParams(Object.entries({ sku: at("sku"), level: at("level"), location: at("location"), product: at("product"), ...next }).filter(([, v]) => v !== ""), { replace: true });
  const filtered = Object.values(filter).some((v) => v !== "");
  return (
    <main>
      <StockHead>What can still be sold is what is there, less what is held for orders.</StockHead>
      <div className="filters">
        <label>
          Level
          <select value={at("level")} onChange={(e) => go({ level: e.target.value })}>
            <option value="">Any</option>
            <option value="low">Low</option>
            <option value="out">Out of stock</option>
          </select>
        </label>
        {(locations.q.data?.length ?? 0) > 1 && (
          <label>
            Place
            <select value={at("location")} onChange={(e) => go({ location: e.target.value })}>
              <option value="">Any</option>
              {locations.q.data?.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <Find label="SKU" value={at("sku")} onFind={(sku) => go({ sku })} />
        {filtered && (
          <Button className="plain" onClick={() => setParams({}, { replace: true })}>
            Clear filters
          </Button>
        )}
      </div>
      {filter.product_id !== "" && (
        <p>
          Only <Link to={`../catalog/products/${filter.product_id}`}>{product.data?.title ?? "one product"}</Link>.
        </p>
      )}
      {locations.q.error !== null && <ErrorNote error={locations.q.error} onRetry={() => void locations.q.refetch()} />}
      {q.isPending && <Loading what="stock" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (rows.length === 0 ? (
          <Empty title={filtered ? "Nothing matches." : "Nothing is kept in stock yet."}>{!filtered && <p>Open a product, and keep its variants in stock from there.</p>}</Empty>
        ) : (
          <>
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Stock" onKeyDown={rowKeys}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">SKU</th>
                    <th scope="col">Place</th>
                    <th scope="col" className="num">
                      There
                    </th>
                    <th scope="col" className="num">
                      Held
                    </th>
                    <th scope="col" className="num">
                      Can be sold
                    </th>
                    <th scope="col">Level</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <Link data-row to={s.id}>
                          {s.sku}
                        </Link>{" "}
                        {s.variant_status === "archived" && <Tag>Withdrawn</Tag>}
                      </td>
                      <td>{locations.name(s.location_id)}</td>
                      <td className="num">{s.on_hand}</td>
                      <td className="num">{s.reserved}</td>
                      <td className="num">{s.available}</td>
                      <td>
                        <Level item={s} />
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

const WHOLE = /^[1-9]\d{0,8}$/;
const signed = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : "0");

export function StockItemPage() {
  const { id = "" } = useParams();
  const merchant = useMerchant();
  const { can } = useSession();
  const { name } = useMembers(merchant.id);
  const locations = useLocations(merchant.id);
  const [open, setOpen] = useState<"receive" | "correct" | "move" | "settings">();
  const q = useQuery({ queryKey: ["stock", id], queryFn: ({ signal }) => api<StockItem & { merchant_id: string }>(`stock-items/${id}`, { signal }), refetchInterval: every(30_000) });
  const product = useQuery({ queryKey: ["product", q.data?.product_id], queryFn: ({ signal }) => api<Product>(`products/${q.data?.product_id}`, { signal }), enabled: q.data !== undefined });
  const ledger = usePages<Movement>(["stock", id, "movements"], `stock-items/${id}/movements`, { order: "newest" }, "movements");
  const s = q.data;
  useTitle(s === undefined ? "Stock" : `Stock of ${s.sku}`);
  if (q.isPending) {
    return (
      <main>
        <Loading what="the stock" />
      </main>
    );
  }
  if (s === undefined || s.merchant_id !== merchant.id) {
    return (
      <main>
        <h1>Stock</h1>
        {s === undefined ? <ErrorNote error={q.error} onRetry={() => void q.refetch()} /> : <p>It belongs to another merchant.</p>}
      </main>
    );
  }
  const variant = product.data?.variants.find((v) => v.id === s.variant_id);
  const close = () => setOpen(undefined);
  return (
    <main>
      <p>
        <Link to="../stock">← Stock</Link>
      </p>
      <div className="page-head">
        <h1>
          {s.sku}, {locations.name(s.location_id)}
        </h1>
        <p className="meta">
          <Link to={`../catalog/products/${s.product_id}`}>{product.data?.title ?? "The product"}</Link>
          {(variant?.option_values.length ?? 0) > 0 && <span>{variant?.option_values.join(" / ")}</span>}
          {s.variant_status === "archived" && <Tag>Withdrawn</Tag>}
          <Level item={s} />
        </p>
      </div>
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      <div className="columns">
        <div className="main-column">
          <section aria-labelledby="ledger">
            <h2 id="ledger">What happened to it</h2>
            {ledger.q.isPending && <Loading what="the ledger" />}
            {ledger.q.error !== null && <ErrorNote error={ledger.q.error} onRetry={() => void ledger.q.refetch()} />}
            {ledger.q.data !== undefined &&
              (ledger.rows.length === 0 ? (
                <Empty title="Nothing yet. Receive the first goods." />
              ) : (
                <>
                  <div className="table-wrap" tabIndex={0} role="region" aria-label="What happened to it">
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">When</th>
                          <th scope="col">What</th>
                          <th scope="col" className="num">
                            There
                          </th>
                          <th scope="col" className="num">
                            Held
                          </th>
                          <th scope="col">Who</th>
                        </tr>
                      </thead>
                      <tbody>
                        {ledger.rows.map((m) => (
                          <tr key={m.id}>
                            <td>
                              <Time at={m.recorded_at} zone={merchant.timezone} />
                            </td>
                            <td className="subject">
                              {movement(m.kind)}
                              {(m.reason ?? m.reference) !== null && <span className="block-line quiet">{[m.reason, m.reference].filter((x) => x !== null && x !== "").join(", ")}</span>}
                            </td>
                            <td className="num">
                              {m.on_hand_after}
                              {m.delta_on_hand !== 0 && <span className="block-line quiet">{signed(m.delta_on_hand)}</span>}
                            </td>
                            <td className="num">
                              {m.reserved_after}
                              {m.delta_reserved !== 0 && <span className="block-line quiet">{signed(m.delta_reserved)}</span>}
                            </td>
                            <td>{name(m.actor)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <More q={ledger.q} n={ledger.rows.length} />
                </>
              ))}
          </section>
        </div>
        <aside className="side-column" aria-label="Now">
          <section aria-labelledby="now">
            <h2 id="now">Now</h2>
            <dl className="facts">
              <div>
                <dt>There</dt>
                <dd className="count">{s.on_hand}</dd>
              </div>
              <div>
                <dt>Held for orders</dt>
                <dd>{s.reserved}</dd>
              </div>
              {s.backorder_limit > 0 && (
                <div>
                  <dt>Sold before it comes</dt>
                  <dd>up to {s.backorder_limit}</dd>
                </div>
              )}
              <div>
                <dt>Can be sold</dt>
                <dd>{s.available}</dd>
              </div>
              <div>
                <dt>Low at</dt>
                <dd>{s.low_stock_threshold ?? "Not set"}</dd>
              </div>
            </dl>
            {can(STOCK_MANAGERS, merchant.id) ? (
              <div className="stack">
                <Button primary onClick={() => setOpen("receive")}>
                  Goods came in…
                </Button>
                <Button onClick={() => setOpen("correct")}>Correct the count…</Button>
                <Button onClick={() => setOpen("move")}>Move to another place…</Button>
                <Button onClick={() => setOpen("settings")}>Limits…</Button>
              </div>
            ) : (
              <p className="quiet">Changing it needs the inventory manager role.</p>
            )}
          </section>
        </aside>
      </div>
      {open === "receive" && <Receive item={s} onClose={close} />}
      {open === "correct" && <Correct item={s} onClose={close} />}
      {open === "move" && <Move item={s} locations={locations.q.data ?? []} onClose={close} />}
      {open === "settings" && <Limits item={s} onClose={close} />}
    </main>
  );
}

const REFERENCE = /^[\x21-\x7e]{1,100}$/;
const badReference = "Without spaces: letters, digits and signs, such as PO-1042.";

function Receive({ item, onClose }: { item: StockItem; onClose: () => void }) {
  const [quantity, setQuantity] = useState("");
  const [reference, setReference] = useState("");
  const [tried, setTried] = useState(false);
  const key = useIdempotencyKey();
  const save = useAction(
    () => {
      const body = { kind: "receive", quantity: Number(quantity), ...(reference.trim() === "" ? {} : { reference: reference.trim() }) };
      return api(`stock-items/${item.id}/movements`, { method: "POST", body, idempotencyKey: key(body) });
    },
    { said: "Received", done: onClose },
  );
  const wrong = { quantity: WHOLE.test(quantity.trim()) ? undefined : "A whole number, 1 or more.", reference: reference.trim() === "" || REFERENCE.test(reference.trim()) ? undefined : badReference };
  return (
    <Dialog title={`Goods came in: ${item.sku}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (wrong.quantity !== undefined || wrong.reference !== undefined) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!save.isPending) {
            save.mutate(undefined);
          }
        }}
      >
        <Field label="How many" error={tried ? wrong.quantity : undefined}>
          {(p) => <input {...p} inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} autoComplete="off" />}
        </Field>
        <Field label="Delivery or purchase order" hint="So it can be found again." error={tried ? wrong.reference : undefined}>
          {(p) => <input {...p} value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} autoComplete="off" />}
        </Field>
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          {WHOLE.test(quantity.trim()) ? `Put ${quantity.trim()} on the shelf` : "Put them on the shelf"}
        </Button>
      </form>
    </Dialog>
  );
}

function Correct({ item, onClose }: { item: StockItem; onClose: () => void }) {
  const [more, setMore] = useState(false);
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const key = useIdempotencyKey();
  const n = WHOLE.test(quantity.trim()) ? Number(quantity) * (more ? 1 : -1) : undefined;
  const save = useAction(
    () => {
      const body = { kind: "adjust", quantity: n, reason: reason.trim() };
      return api(`stock-items/${item.id}/movements`, { method: "POST", body, idempotencyKey: key(body) });
    },
    { said: "Corrected", done: onClose },
  );
  const wrong = { quantity: n === undefined ? "A whole number, 1 or more." : item.on_hand + n < 0 ? `There are only ${item.on_hand}.` : undefined, reason: reason.trim().length < 5 ? "Say why, in a few words." : undefined };
  return (
    <Dialog title={`Correct the count: ${item.sku}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (wrong.quantity !== undefined || wrong.reason !== undefined) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!save.isPending) {
            save.mutate(undefined);
          }
        }}
      >
        <fieldset className="either">
          <legend className="sr">Fewer or more</legend>
          <label>
            <input type="radio" name="way" checked={!more} onChange={() => setMore(false)} /> There are fewer
          </label>
          <label>
            <input type="radio" name="way" checked={more} onChange={() => setMore(true)} /> There are more
          </label>
        </fieldset>
        <Field label={more ? "How many more" : "How many fewer"} hint={n === undefined || wrong.quantity !== undefined ? `The books say ${item.on_hand}.` : `The books say ${item.on_hand}; this makes it ${item.on_hand + n}.`} error={tried ? wrong.quantity : undefined}>
          {(p) => <input {...p} inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} autoComplete="off" />}
        </Field>
        <Field label="Why" hint="It stays in the ledger, under your name." error={tried ? wrong.reason : undefined}>
          {(p) => <input {...p} value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} autoComplete="off" />}
        </Field>
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          Correct it
        </Button>
      </form>
    </Dialog>
  );
}

function Move({ item, locations, onClose }: { item: StockItem; locations: Location[]; onClose: () => void }) {
  const merchant = useMerchant();
  const [quantity, setQuantity] = useState("");
  const [to, setTo] = useState("");
  const [reference, setReference] = useState(`transfer-${dayIn(merchant.timezone)}`);
  const [tried, setTried] = useState(false);
  const key = useIdempotencyKey();
  const others = useQuery({
    queryKey: ["stock", "variant", item.variant_id],
    queryFn: async ({ signal }) => (await readAll<StockItem>(`merchants/${merchant.id}/stock-items`, { variant_id: item.variant_id }, "stock_items", signal)).all.filter((s) => s.id !== item.id),
  });
  // Only what is not held can leave, and only what is really there.
  const free = Math.max(0, item.on_hand - item.reserved);
  const places = locations.filter((l) => l.id !== item.location_id && l.status === "active");
  const save = useAction(
    async () => {
      // A place that never had it starts with none. If this fails after it was made, the next try finds it in the list.
      const there = others.data?.find((s) => s.location_id === to) ?? (await api<StockItem>(`merchants/${merchant.id}/stock-items`, { method: "POST", body: { variant_id: item.variant_id, location_id: to, backorder_limit: 0 } }));
      const body = { from_stock_item_id: item.id, to_stock_item_id: there.id, quantity: Number(quantity), reference: reference.trim() };
      return api(`merchants/${merchant.id}/transfers`, { method: "POST", body, idempotencyKey: key(body) });
    },
    { said: "Moved", done: onClose },
  );
  const wrong = {
    to: to === "" ? "Say where to." : undefined,
    quantity: !WHOLE.test(quantity.trim()) ? "A whole number, 1 or more." : Number(quantity) > free ? `Only ${free} can leave: the rest is held for orders.` : undefined,
    reference: REFERENCE.test(reference.trim()) ? undefined : badReference,
  };
  return (
    <Dialog title={`Move ${item.sku}`} onClose={onClose}>
      {places.length === 0 ? (
        <p>
          There is no other place. <Link to="../stock/locations">Add one</Link> first.
        </p>
      ) : (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (Object.values(wrong).some((x) => x !== undefined)) {
              showMissing(e.currentTarget, () => setTried(true));
            } else if (!save.isPending && others.data !== undefined) {
              save.mutate(undefined);
            }
          }}
        >
          <Field label="Where to" error={tried ? wrong.to : undefined}>
            {(p) => (
              <select {...p} value={to} onChange={(e) => setTo(e.target.value)}>
                <option value="">Choose</option>
                {places.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                    {others.data !== undefined && ` (${others.data.find((s) => s.location_id === l.id)?.on_hand ?? 0} there)`}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="How many" hint={`${free} can leave.`} error={tried ? wrong.quantity : undefined}>
            {(p) => <input {...p} inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} autoComplete="off" />}
          </Field>
          <Field label="Reference" hint="Both places' ledgers show it." error={tried ? wrong.reference : undefined}>
            {(p) => <input {...p} value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} autoComplete="off" />}
          </Field>
          {others.error !== null && <ErrorNote error={others.error} onRetry={() => void others.refetch()} />}
          <ActionError error={save.error} />
          <Button type="submit" primary busy={save.isPending || others.isPending}>
            Move them
          </Button>
        </form>
      )}
    </Dialog>
  );
}

/** Two numbers somebody may leave empty, or 0 where there is no such thing. */
function useLimits(low: number | null, backorder: number) {
  // A field that was not touched stays whatever it is by now.
  const [typed, setTyped] = useState<{ low?: string; backorder?: string }>({});
  const form = { low: low === null ? "" : String(low), backorder: String(backorder), ...typed };
  const setForm = (o: typeof typed) => setTyped({ ...typed, ...o });
  const [tried, setTried] = useState(false);
  const ok = (t: string) => /^\d{1,9}$/.test(t.trim());
  const wrong = { low: form.low.trim() === "" || ok(form.low) ? undefined : "A whole number, or empty.", backorder: ok(form.backorder) ? undefined : "A whole number, 0 or more." };
  return {
    low: form.low.trim() === "" ? null : Number(form.low),
    backorder: Number(form.backorder),
    bad: wrong.low !== undefined || wrong.backorder !== undefined,
    show: () => setTried(true),
    fields: (
      <>
        <Field label="Low at" hint="It is listed as low from this many. Leave it empty for never." error={tried ? wrong.low : undefined}>
          {(p) => <input {...p} inputMode="numeric" value={form.low} onChange={(e) => setForm({ low: e.target.value })} autoComplete="off" />}
        </Field>
        <Field label="Sell before it comes" hint="How many more than there are may be sold. 0 for none." error={tried ? wrong.backorder : undefined}>
          {(p) => <input {...p} inputMode="numeric" value={form.backorder} onChange={(e) => setForm({ backorder: e.target.value })} autoComplete="off" />}
        </Field>
      </>
    ),
  };
}

function Limits({ item, onClose }: { item: StockItem; onClose: () => void }) {
  const { base, refused } = useBase(item.settings_version, "current_settings_version");
  const limits = useLimits(item.low_stock_threshold, item.backorder_limit);
  const save = useAction(
    () =>
      api(`stock-items/${item.id}`, {
        method: "PATCH",
        body: {
          settings_version: base,
          ...(limits.backorder === item.backorder_limit ? {} : { backorder_limit: limits.backorder }),
          ...(limits.low === item.low_stock_threshold ? {} : limits.low === null ? { clear_low_stock_threshold: true } : { low_stock_threshold: limits.low }),
        },
      }),
    { said: "Saved", done: onClose },
  );
  return (
    <Dialog title={`Limits of ${item.sku}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (limits.bad) {
            showMissing(e.currentTarget, limits.show);
          } else if (limits.backorder === item.backorder_limit && limits.low === item.low_stock_threshold) {
            onClose();
          } else if (!save.isPending) {
            save.mutate(undefined, { onError: refused });
          }
        }}
      >
        {limits.fields}
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          Save
        </Button>
      </form>
    </Dialog>
  );
}

/** Begins to keep a variant at a place. Goods arrive afterwards, through the ledger. */
export function KeepInStock({ variantID, name, onClose }: { variantID: string; name: string; onClose: () => void }) {
  const merchant = useMerchant();
  const navigate = useNavigate();
  const { q } = useLocations(merchant.id);
  const places = q.data?.filter((l) => l.status === "active") ?? [];
  const [chosen, choose] = useState("");
  const at = chosen === "" ? (places[0]?.id ?? "") : chosen;
  const limits = useLimits(null, 0);
  const save = useAction(() => api<StockItem>(`merchants/${merchant.id}/stock-items`, { method: "POST", body: { variant_id: variantID, location_id: at, backorder_limit: limits.backorder, ...(limits.low === null ? {} : { low_stock_threshold: limits.low }) } }), {
    said: "Kept in stock",
    done: (s) => void navigate(`../stock/${s.id}`),
  });
  return (
    <Dialog title={`Keep in stock: ${name}`} onClose={onClose}>
      {q.isPending && <Loading what="places" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (places.length === 0 ? (
          <p>
            There is no place to keep it. <Link to="../stock/locations">Add one</Link> first.
          </p>
        ) : (
          <form
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (limits.bad) {
                showMissing(e.currentTarget, limits.show);
              } else if (!save.isPending) {
                save.mutate(undefined);
              }
            }}
          >
            <Field label="Where">
              {(p) => (
                <select {...p} value={at} onChange={(e) => choose(e.target.value)}>
                  {places.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {limits.fields}
            <ActionError error={save.error} />
            <Button type="submit" primary busy={save.isPending}>
              Keep it there
            </Button>
          </form>
        ))}
    </Dialog>
  );
}

export function Places() {
  const merchant = useMerchant();
  const { can } = useSession();
  const { q } = useLocations(merchant.id);
  const [open, setOpen] = useState<Location | "new">();
  useTitle("Places");
  const may = can(STOCK_MANAGERS, merchant.id);
  return (
    <main>
      <StockHead>Where goods are kept, and where shoppers can collect them.</StockHead>
      {may && (
        <div className="actions">
          <Button onClick={() => setOpen("new")}>New place…</Button>
        </div>
      )}
      {q.isPending && <Loading what="places" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data?.length === 0 && <Empty title="No place yet." />}
      <ul className="cards">
        {q.data?.map((l) => (
          <li key={l.id} className="record">
            <h2>
              {l.name} {l.status === "inactive" && <Tag tone="warn">Closed</Tag>}
            </h2>
            <p className="meta">
              <span>{l.code}</span>
              <span>
                {locationKind(l.kind)} in {l.country}
              </span>
              {l.pickup_enabled && <span>Shoppers can collect here</span>}
              <Link to={`../stock${query({ location: l.id })}`}>
                What is there<span className="sr"> in {l.name}</span>
              </Link>
            </p>
            {may && (
              <Button onClick={() => setOpen(l)}>
                Change…<span className="sr"> {l.name}</span>
              </Button>
            )}
          </li>
        ))}
      </ul>
      {open !== undefined && <EditPlace place={open === "new" ? undefined : open} country={q.data?.[0]?.country ?? ""} onClose={() => setOpen(undefined)} />}
    </main>
  );
}

function EditPlace({ place, country: usual, onClose }: { place: Location | undefined; country: string; onClose: () => void }) {
  const merchant = useMerchant();
  const [name, setName] = useState(place?.name ?? "");
  const [code, setCode] = useState(place?.code ?? "");
  const [kind, setKind] = useState<Location["kind"]>(place?.kind ?? "warehouse");
  const [country, setCountry] = useState(place?.country ?? usual);
  const [pickup, setPickup] = useState(place?.pickup_enabled ?? false);
  const [open, setOpen] = useState(place?.status !== "inactive");
  const [tried, setTried] = useState(false);
  const key = useIdempotencyKey();
  const save = useAction(
    () => {
      if (place === undefined) {
        const body = { name: name.trim(), code: code.trim(), kind, country, pickup_enabled: kind === "store" && pickup };
        return api(`merchants/${merchant.id}/locations`, { method: "POST", body, idempotencyKey: key(body) });
      }
      return api(`locations/${place.id}`, {
        method: "PATCH",
        body: { ...(name.trim() === place.name ? {} : { name: name.trim() }), ...(pickup === place.pickup_enabled ? {} : { pickup_enabled: pickup }), ...(open === (place.status === "active") ? {} : { status: open ? "active" : "inactive" }) },
      });
    },
    { said: "Saved", done: onClose },
  );
  const wrong = {
    name: name.trim() === "" ? "Give it a name." : undefined,
    code: /^[A-Z0-9-]{2,20}$/.test(code.trim()) ? undefined : "2 to 20 capitals, digits and dashes.",
    country: /^[A-Z]{2}$/.test(country) ? undefined : "Two letters, such as BD.",
  };
  return (
    <Dialog title={place === undefined ? "New place" : `Change ${place.name}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (Object.values(wrong).some((x) => x !== undefined)) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (place !== undefined && name.trim() === place.name && pickup === place.pickup_enabled && open === (place.status === "active")) {
            onClose();
          } else if (!save.isPending) {
            save.mutate(undefined);
          }
        }}
      >
        <Field label="Name" error={tried ? wrong.name : undefined}>
          {(p) => <input {...p} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} autoComplete="off" />}
        </Field>
        {place === undefined && (
          <>
            <Field label="Code" hint="Short, for labels and lists. It cannot be changed later." error={tried ? wrong.code : undefined}>
              {(p) => <input {...p} value={code} maxLength={20} onChange={(e) => setCode(e.target.value.toUpperCase())} autoComplete="off" />}
            </Field>
            <Field label="Kind">
              {(p) => (
                <select {...p} value={kind} onChange={(e) => setKind(e.target.value as Location["kind"])}>
                  <option value="warehouse">{locationKind("warehouse")}</option>
                  <option value="store">{locationKind("store")}</option>
                </select>
              )}
            </Field>
            <Field label="Country" error={tried ? wrong.country : undefined}>
              {(p) => <input {...p} value={country} maxLength={2} onChange={(e) => setCountry(e.target.value.toUpperCase())} autoComplete="off" />}
            </Field>
          </>
        )}
        {kind === "store" && (
          <label className="check">
            <input type="checkbox" checked={pickup} onChange={(e) => setPickup(e.target.checked)} />
            Shoppers can collect their orders here
          </label>
        )}
        {place !== undefined && (
          <label className="check">
            <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} />
            Open: new orders can take goods from here
          </label>
        )}
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          Save
        </Button>
      </form>
    </Dialog>
  );
}
