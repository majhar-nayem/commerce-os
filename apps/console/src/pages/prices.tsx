// What things cost. A published set of prices never changes: changing one price makes a new set, with the
// rest as they were, that takes over at once. What is typed here is kept apart from what is there, so a
// change somebody else made meanwhile shows up instead of being written over.
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, Problem } from "../api.js";
import { More, readAll, usePages } from "../list.js";
import { useMerchant } from "../merchant.js";
import { isCurrency, parseMinor, typedMinor } from "../money.js";
import { MERCHANDISERS, useSession } from "../session.js";
import type { CurrentPrices, PriceList, PriceListDetail, PriceRow } from "../types.js";
import { ActionError, Amount, Button, Dialog, Empty, ErrorNote, Field, Loading, showMissing, Tag, Time, useAction, useIdempotencyKey, useTitle } from "../ui.js";
import { versionStatus } from "../words.js";
import { CatalogHead, Find } from "./products.js";

export function usePriceLists(merchantID: string) {
  return useQuery({ queryKey: ["price-lists", merchantID], queryFn: ({ signal }) => api<{ items: PriceList[] }>(`merchants/${merchantID}/price-lists`, { signal }).then((r) => r.items), staleTime: 30_000 });
}

/** What one product's variants cost in a list now, and the version that says so. */
export const productPrices = (list: string, product: string) => ({
  queryKey: ["prices", list, "product", product],
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const { all, first } = await readAll<PriceRow, CurrentPrices>(`price-lists/${list}/prices`, { product_id: product }, "items", signal);
    return { rows: all, version: first.version, upcoming: first.upcoming };
  },
});

export interface Typed {
  now: string;
  before: string;
}
/** What was typed of a row. The figure that was not touched stays whatever it is by now. */
interface Edit {
  row: PriceRow;
  typed: Partial<Typed>;
}
/** Kept while the page is away, so looking something up does not cost what was typed. */
type Kept = Map<string, { base: string | null; edits: ReadonlyMap<string, Edit> }>;
const kept: Kept = new Map();
interface Change {
  variant_id: string;
  amount_minor: string | null;
  compare_at_minor: string | null;
}

/** What was typed as a change to a price: the change, nothing when it is the same, or what is wrong with it. */
export function changeOf(row: PriceRow, typed: Typed, currency: string): Change | string | undefined {
  const read = (text: string) => (text.trim() === "" ? null : text.trim().startsWith("-") ? undefined : parseMinor(text, currency));
  const amount = read(typed.now);
  const before = read(typed.before);
  if (amount === undefined || before === undefined) {
    return `Not an amount in ${currency}.`;
  }
  if (amount === null && before !== null) {
    return "A price before needs a price now.";
  }
  if (amount !== null && before !== null && BigInt(before) <= BigInt(amount)) {
    return "The price before has to be the higher one.";
  }
  return amount === row.amount_minor && before === row.compare_at_minor ? undefined : { variant_id: row.variant_id, amount_minor: amount, compare_at_minor: before };
}

/** Prices being typed for one list. They survive a search, a longer list and a refused try; with `keep`, another page too. */
export function usePriceEdits(list: { id: string; currency: string }, version: string | null, keep = false) {
  const [{ edits, base }, setState] = useState(() => (keep ? kept.get(list.id) : undefined) ?? { edits: new Map<string, Edit>() as ReadonlyMap<string, Edit>, base: version });
  const set = (next: { edits: ReadonlyMap<string, Edit>; base: string | null }) => {
    if (keep && next.edits.size > 0) {
      kept.set(list.id, next);
    } else if (keep) {
      kept.delete(list.id);
    }
    setState(next);
  };
  const latest = useRef(edits); // more may be typed while an answer is on its way
  latest.current = edits;
  const key = useIdempotencyKey();
  const clear = () => set({ edits: new Map(), base });
  const sent = useRef(edits);
  const typedOf = ({ row, typed }: Edit): Typed => ({ now: typed.now ?? typedMinor(row.amount_minor, list.currency), before: typed.before ?? typedMinor(row.compare_at_minor, list.currency) });
  const action = useAction(
    (changes: Change[]) => {
      sent.current = latest.current;
      const body = { base_version_id: base, changes };
      return api<{ id: string }>(`price-lists/${list.id}/changes`, { method: "POST", body, idempotencyKey: key(body) });
    },
    {
      said: "Prices changed",
      // What was typed since is not published: it goes on, over the prices that now are.
      done: (made, changes) => {
        const now = new Map(changes.map((c) => [c.variant_id, c]));
        const left = [...latest.current].filter(([id, x]) => sent.current.get(id) !== x);
        set({ base: made.id, edits: new Map(left.map(([id, x]) => [id, { ...x, row: { ...x.row, ...now.get(id) } }])) });
      },
    },
  );
  const isChange = (e: Edit) => changeOf(e.row, typedOf(e), list.currency) !== undefined;
  const read = [...edits.values()].map((e) => ({ ...e, change: changeOf(e.row, typedOf(e), list.currency) }));
  return {
    typed: (row: PriceRow): Typed => typedOf(edits.get(row.variant_id) ?? { row, typed: {} }),
    /** The row a price is typed over, where one is. */
    over: (row: PriceRow): PriceRow | undefined => read.find((e) => e.row.variant_id === row.variant_id && e.change !== undefined)?.row,
    wrong: (row: PriceRow): string | undefined => {
      const c = read.find((e) => e.row.variant_id === row.variant_id)?.change;
      return typeof c === "string" ? c : undefined;
    },
    type: (row: PriceRow, typed: Partial<Typed>) => {
      const had = edits.get(row.variant_id);
      const over = had?.row ?? row;
      const next = { ...had?.typed, ...typed };
      const was = typedOf({ row: over, typed: {} });
      const edit: Edit = { row: over, typed: { ...(next.now === undefined || next.now === was.now ? {} : { now: next.now }), ...(next.before === undefined || next.before === was.before ? {} : { before: next.before }) } };
      const all = new Map(edits);
      if (Object.keys(edit.typed).length === 0) {
        all.delete(row.variant_id); // put back as it was: nobody's change
      } else {
        all.set(row.variant_id, edit);
      }
      // The version is the one on screen as the first figure is typed.
      set({ base: edits.size === 0 ? version : base, edits: all });
    },
    changes: read.flatMap((e) => (typeof e.change === "object" ? [{ row: e.row, change: e.change }] : [])),
    bad: read.filter((e) => typeof e.change === "string").length,
    wrongs: read.flatMap((e) => (typeof e.change === "string" ? [{ sku: e.row.sku, why: e.change }] : [])),
    clear,
    error: action.error,
    busy: action.isPending,
    publish: (changes: Change[], done?: () => void) =>
      action.mutate(changes, {
        onSuccess: () => done?.(),
        onError: async (e) => {
          if (!(e instanceof Problem) || e.code !== "version_conflict") {
            return;
          }
          // Somebody else's prices came first: what is typed is now a change to those, also where they are not on screen.
          const now = e.extra.current_version_id as string | null;
          const prices = now === null ? [] : await api<{ prices: PriceRow[] }>(`price-list-versions/${now}`).then((v) => v.prices, () => undefined);
          if (prices === undefined) {
            return; // the next try is refused again, and looks again
          }
          const at = new Map(prices.map((p) => [p.variant_id, p]));
          // A figure typed as it was is not a change, and must not become one against the new prices.
          set({ base: now, edits: new Map([...latest.current].filter(([, x]) => isChange(x)).map(([id, x]) => [id, { ...x, row: { ...x.row, amount_minor: at.get(id)?.amount_minor ?? null, compare_at_minor: at.get(id)?.compare_at_minor ?? null } }])) });
        },
      }),
  };
}
type Edits = ReturnType<typeof usePriceEdits>;

/** The two figures of a row, as cells. */
export function PriceCells({ row, edits, currency, name = row.sku }: { row: PriceRow; edits: Edits; currency: string; name?: string }) {
  const typed = edits.typed(row);
  const wrong = edits.wrong(row);
  const over = edits.over(row);
  const said = wrong === undefined ? {} : { "aria-invalid": true as const, "aria-describedby": `wrong-${row.variant_id}` };
  return (
    <>
      <td className="num">
        <input className="amount-input" inputMode="decimal" aria-label={`Price of ${name}`} value={typed.now} onChange={(e) => edits.type(row, { now: e.target.value })} autoComplete="off" {...said} />
        {wrong !== undefined && (
          <p className="field-error" id={`wrong-${row.variant_id}`}>
            {wrong}
          </p>
        )}
        {over !== undefined && (
          <span className="block-line quiet">
            Now: <PriceOrNone row={over} currency={currency} />
          </span>
        )}
      </td>
      <td className="num">
        <input className="amount-input" inputMode="decimal" aria-label={`Price of ${name} before`} value={typed.before} onChange={(e) => edits.type(row, { before: e.target.value })} autoComplete="off" {...said} />
      </td>
    </>
  );
}

export function PriceOrNone({ row, currency }: { row: Pick<PriceRow, "amount_minor" | "compare_at_minor"> | undefined; currency: string }) {
  return row === undefined || row.amount_minor === null ? (
    <span className="quiet">No price</span>
  ) : (
    <>
      <Amount minor={row.amount_minor} currency={currency} code={false} />
      {row.compare_at_minor !== null && (
        <span className="block-line quiet">
          before <Amount minor={row.compare_at_minor} currency={currency} code={false} />
        </span>
      )}
    </>
  );
}

/** Said wherever prices are changed: the ones that wait do not know of the change. */
export function Upcoming({ at }: { at: string | undefined }) {
  const { timezone } = useMerchant();
  return at === undefined ? null : (
    <p className="note note-warn">
      Prices prepared earlier take over on <Time at={at} zone={timezone} />, without the changes you make now.
    </p>
  );
}

export function Prices() {
  const merchant = useMerchant();
  const { can } = useSession();
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState(false);
  useTitle("Prices");
  const q = usePriceLists(merchant.id);
  const list = q.data?.find((l) => l.id === params.get("list")) ?? q.data?.[0];
  return (
    <main>
      <CatalogHead>What shoppers pay from the moment you publish it. A cart that is being paid for keeps the price it was shown.</CatalogHead>
      <div className="filters">
        {(q.data?.length ?? 0) > 1 && (
          <label>
            Price list
            <select value={list?.id} onChange={(e) => setParams({ list: e.target.value }, { replace: true })}>
              {q.data?.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name} ({l.currency})
                </option>
              ))}
            </select>
          </label>
        )}
        {can(MERCHANDISERS, merchant.id) && <Button onClick={() => setAdding(true)}>New price list…</Button>}
      </div>
      {q.isPending && <Loading what="price lists" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined && list === undefined && (
        <Empty title="No price list yet.">
          <p>Nothing can be bought without one.</p>
        </Empty>
      )}
      {list !== undefined && <List key={list.id} list={list} />}
      {adding && (
        <NewList
          onClose={() => setAdding(false)}
          onMade={(id) => {
            setAdding(false);
            setParams({ list: id }, { replace: true });
          }}
        />
      )}
    </main>
  );
}

function List({ list }: { list: PriceList }) {
  const merchant = useMerchant();
  const { can } = useSession();
  const [params, setParams] = useSearchParams();
  const [reviewing, setReviewing] = useState(false);
  const sku = params.get("sku") ?? "";
  const unpriced = params.get("unpriced") === "true";
  const { q, rows, first } = usePages<PriceRow, CurrentPrices>(["prices"], `price-lists/${list.id}/prices`, { sku, ...(unpriced ? { unpriced: "true" } : {}) });
  const edits = usePriceEdits(list, first?.version?.id ?? null, true);
  const may = can(MERCHANDISERS, merchant.id);
  const go = (next: { sku: string; unpriced: boolean }) => setParams({ ...(params.has("list") ? { list: list.id } : {}), ...(next.sku === "" ? {} : { sku: next.sku }), ...(next.unpriced ? { unpriced: "true" } : {}) }, { replace: true });
  const n = edits.changes.length;
  return (
    <>
      <section aria-labelledby="list-name">
        <h2 id="list-name">
          {list.name}, in {list.currency}
        </h2>
        <p className="meta">
          <span>{list.prices_include_tax ? "Tax is in the prices" : "Tax is added to the prices"}</span>
          {first?.version != null && (
            <span>
              In force since <Time at={first.version.valid_from} zone={merchant.timezone} />
              {first.version.valid_until !== null && (
                <>
                  , until <Time at={first.version.valid_until} zone={merchant.timezone} />
                </>
              )}
            </span>
          )}
        </p>
        <Upcoming at={first?.upcoming?.valid_from} />
        <div className="filters">
          <Find label="SKU" value={sku} onFind={(t) => go({ sku: t, unpriced })} />
          <label className="check">
            <input type="checkbox" checked={unpriced} onChange={(e) => go({ sku, unpriced: e.target.checked })} />
            Only what has no price
          </label>
        </div>
        {q.isPending && <Loading what="prices" />}
        {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
        {q.data !== undefined && rows.length === 0 && <Empty title={unpriced && sku === "" ? "Everything on offer has a price here." : sku !== "" ? "No SKU matches." : "There is nothing to price yet."} />}
        {rows.length > 0 && (
          <>
            <div className="table-wrap" tabIndex={0} role="region" aria-label={`Prices in ${list.name}`}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">SKU</th>
                    <th scope="col" className="num">
                      Price, {list.currency}
                    </th>
                    <th scope="col" className="num">
                      Before, struck through
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.variant_id}>
                      <td>
                        <Link to={`../catalog/products/${r.product_id}`}>{r.sku}</Link> {r.variant_status === "archived" && <Tag tone="bad">Withdrawn</Tag>}
                      </td>
                      {may ? (
                        <PriceCells row={r} edits={edits} currency={list.currency} />
                      ) : (
                        <>
                          <td className="num">
                            <PriceOrNone row={{ amount_minor: r.amount_minor, compare_at_minor: null }} currency={list.currency} />
                          </td>
                          <td className="num">{r.compare_at_minor !== null && <Amount minor={r.compare_at_minor} currency={list.currency} code={false} />}</td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <More q={q} n={rows.length} />
          </>
        )}
        {(n > 0 || edits.bad > 0) && (
          <div className="pending" role="group" aria-label="Changes not published yet">
            <p>
              {n === 1 ? "1 price" : `${n} prices`} changed, not published yet.{edits.bad > 0 && ` ${edits.bad} cannot be read.`}
            </p>
            <div className="actions">
              <Button primary disabled={n === 0 || edits.bad > 0} onClick={() => setReviewing(true)}>
                Look over and publish…
              </Button>
              <Button onClick={edits.clear}>Drop them</Button>
            </div>
          </div>
        )}
      </section>
      <History list={list} />
      {reviewing && (
        <Dialog title="Publish these prices?" onClose={() => setReviewing(false)}>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="What changes">
            <table>
              <thead>
                <tr>
                  <th scope="col">SKU</th>
                  <th scope="col" className="num">
                    Now
                  </th>
                  <th scope="col" className="num">
                    Then
                  </th>
                </tr>
              </thead>
              <tbody>
                {edits.changes.map(({ row, change }) => (
                  <tr key={row.variant_id}>
                    <td>{row.sku}</td>
                    <td className="num">
                      <PriceOrNone row={row} currency={list.currency} />
                    </td>
                    <td className="num">
                      <PriceOrNone row={change} currency={list.currency} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {edits.changes.some((c) => c.change.amount_minor === null) && <p className="note note-warn">What has no price cannot be bought.</p>}
          <p>Shoppers pay the new prices at once.</p>
          <Upcoming at={first?.upcoming?.valid_from} />
          {edits.wrongs.length > 0 && (
            <ul className="bullets field-error">
              {edits.wrongs.map((w) => (
                <li key={w.sku}>
                  {w.sku}: {w.why}
                </li>
              ))}
            </ul>
          )}
          <ActionError error={edits.error} />
          <div className="actions">
            <Button primary busy={edits.busy} disabled={n === 0 || edits.bad > 0} onClick={() => edits.publish(edits.changes.map((c) => c.change), () => setReviewing(false))}>
              Publish {n === 1 ? "1 price" : `${n} prices`}
            </Button>
            <Button onClick={() => setReviewing(false)}>Not yet</Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

function History({ list }: { list: PriceList }) {
  const merchant = useMerchant();
  const q = useQuery({ queryKey: ["price-list", list.id], queryFn: ({ signal }) => api<PriceListDetail>(`price-lists/${list.id}`, { signal }) });
  const versions = [...(q.data?.versions ?? [])].reverse();
  if (q.error !== null) {
    return <ErrorNote error={q.error} onRetry={() => void q.refetch()} />;
  }
  return versions.length === 0 ? null : (
    <details className="timeline">
      <summary>
        <h2>The sets of prices so far</h2>
      </summary>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="The sets of prices so far">
        <table>
          <thead>
            <tr>
              <th scope="col">From</th>
              <th scope="col">Until</th>
              <th scope="col" className="num">
                Prices
              </th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {versions.map((v) => (
              <tr key={v.id}>
                <td>
                  <Time at={v.valid_from} zone={merchant.timezone} />
                </td>
                <td>{v.valid_until === null ? "No end" : <Time at={v.valid_until} zone={merchant.timezone} />}</td>
                <td className="num">{v.price_count}</td>
                <td>
                  <Tag tone={v.status === "published" ? "good" : undefined}>{versionStatus(v.status)}</Tag>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function NewList({ onClose, onMade }: { onClose: () => void; onMade: (id: string) => void }) {
  const merchant = useMerchant();
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState(merchant.reporting_currency);
  const [tax, setTax] = useState(true);
  const [tried, setTried] = useState(false);
  const key = useIdempotencyKey();
  const make = useAction(
    () => {
      const body = { name: name.trim(), currency, prices_include_tax: tax };
      return api<PriceList>(`merchants/${merchant.id}/price-lists`, { method: "POST", body, idempotencyKey: key(body) });
    },
    { said: "Price list made", done: (l) => onMade(l.id) },
  );
  const wrong = { name: name.trim() === "" ? "Give it a name." : undefined, currency: isCurrency(currency) ? undefined : "A currency code, such as BDT." };
  return (
    <Dialog title="New price list" onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (wrong.name !== undefined || wrong.currency !== undefined) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!make.isPending) {
            make.mutate(undefined);
          }
        }}
      >
        <Field label="Name" error={tried ? wrong.name : undefined}>
          {(p) => <input {...p} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} autoComplete="off" />}
        </Field>
        <Field label="Currency" hint="A shopper who pays in it gets these prices. It cannot be changed later." error={tried ? wrong.currency : undefined}>
          {(p) => <input {...p} value={currency} maxLength={3} onChange={(e) => setCurrency(e.target.value.toUpperCase())} autoComplete="off" />}
        </Field>
        <fieldset className="either">
          <legend className="sr">Tax</legend>
          <label>
            <input type="radio" name="tax" checked={tax} onChange={() => setTax(true)} /> Tax is in the prices
          </label>
          <label>
            <input type="radio" name="tax" checked={!tax} onChange={() => setTax(false)} /> Tax is added
          </label>
        </fieldset>
        <ActionError error={make.error} />
        <Button type="submit" primary busy={make.isPending}>
          Make it
        </Button>
      </form>
    </Dialog>
  );
}
