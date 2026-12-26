// Promotions: what a shopper gets off, when, and whether it takes a code. One without a code is
// everybody's, so the code of a new one is made before it starts.
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, Problem, query } from "../api.js";
import { addDays, dayIn, endOfDay, instantIn } from "../dates.js";
import { More } from "../list.js";
import { useMerchant } from "../merchant.js";
import { formatMinor, formatPercent, parseMinor, parsePercent } from "../money.js";
import { MERCHANDISERS, useSession } from "../session.js";
import type { ListedPromotion, Promotion, PromotionCode, PromotionVersion } from "../types.js";
import { ActionError, Button, Empty, ErrorNote, Field, Loading, rowKeys, showMissing, Tag, Time, useAction, useIdempotencyKey, useTitle } from "../ui.js";
import { stacking, versionStatus } from "../words.js";
import { usePriceLists } from "./prices.js";
import { CatalogHead } from "./products.js";

/** What it gives and to whom, as far as this console can say it. `currency` is what a limit without one is in. */
export function describe(v: PromotionVersion, currency: string): string {
  const off = v.scope === "line" ? "each item it is for" : v.scope === "shipping" ? "delivery" : "the order";
  const what =
    v.kind === "percent_off"
      ? `${formatPercent(v.percent ?? "0")}% off ${off}`
      : v.kind === "amount_off"
        ? `${formatMinor(v.amount_minor ?? "0", v.currency ?? currency)} ${v.currency} off ${off}`
        : v.kind === "free_shipping"
          ? "Free delivery"
          : `${v.conditions.get_quantity} free with every ${v.conditions.buy_quantity} bought, the cheapest first`;
  const e = v.conditions.eligibility;
  const min = e !== undefined && Object.keys(e).length === 1 && typeof e.min_subtotal_minor === "string" ? e.min_subtotal_minor : undefined;
  return [what, e === undefined ? "" : min === undefined ? "for carts that meet conditions set through the API" : `from ${formatMinor(min, v.currency ?? currency)} ${v.currency ?? currency}`, v.conditions.applies_to === undefined ? "" : "for some variants only"].filter((x) => x !== "").join(", ");
}

export function Promotions() {
  const merchant = useMerchant();
  const { can } = useSession();
  useTitle("Promotions");
  const q = useQuery({ queryKey: ["promotions", merchant.id], queryFn: ({ signal }) => api<{ items: ListedPromotion[] }>(`merchants/${merchant.id}/promotions`, { signal }).then((r) => r.items) });
  return (
    <main>
      <CatalogHead>What shoppers get off, with a code or without.</CatalogHead>
      {can(MERCHANDISERS, merchant.id) && (
        <div className="actions">
          <Link className="button" to="new">
            New promotion
          </Link>
        </div>
      )}
      {q.isPending && <Loading what="promotions" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (q.data.length === 0 ? (
          <Empty title="No promotions yet." />
        ) : (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Promotions" onKeyDown={rowKeys}>
            <table>
              <thead>
                <tr>
                  <th scope="col">Promotion</th>
                  <th scope="col">Now</th>
                  <th scope="col">Who gets it</th>
                  <th scope="col" className="num">
                    Used
                  </th>
                </tr>
              </thead>
              <tbody>
                {q.data.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link data-row to={p.id}>
                        {p.name}
                      </Link>
                    </td>
                    <td className="subject">{p.in_force === null ? <span className="quiet">Not running</span> : describe(p.in_force, merchant.reporting_currency)}</td>
                    <td>{!p.automatic ? "With a code" : p.in_force !== null ? "Everybody" : <span className="quiet">Everybody, if it runs</span>}</td>
                    <td className="num">
                      {p.used_count}
                      {p.total_usage_limit !== null && ` of ${p.total_usage_limit}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </main>
  );
}

const CODE = /^[A-Za-z0-9_-]{3,40}$/;
const badCode = "3 to 40 letters, digits, dashes and underscores.";
const COUNT = /^[1-9]\d{0,7}$/;

export function NewPromotion() {
  const merchant = useMerchant();
  const { can } = useSession();
  const navigate = useNavigate();
  const lists = usePriceLists(merchant.id);
  const currencies = [...new Set([merchant.reporting_currency, ...(lists.data ?? []).map((l) => l.currency)])];
  const [f, setF] = useState({ name: "", kind: "percent_off", percent: "", amount: "", currency: merchant.reporting_currency, buy: "2", get: "1", min: "", who: "code", code: "", stacking: "stackable", from: "", until: "", total: "", each: "" });
  const [tried, setTried] = useState(false);
  /** What is there already when a later step failed: trying again goes on with it. */
  const [made, setMade] = useState<{ promotion: Promotion; code?: string; coded?: boolean; started?: boolean }>();
  const keys = { promotion: useIdempotencyKey(), code: useIdempotencyKey(), version: useIdempotencyKey(), publish: useIdempotencyKey() };
  useTitle("New promotion");
  const put = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const today = dayIn(merchant.timezone);
  const count = (t: string) => (t.trim() === "" || COUNT.test(t.trim()) ? undefined : "A whole number, or empty.");
  const amount = parseMinor(f.amount, f.currency);
  // A minimum is a bare number to the pricing engine: without a currency of its own it would hold for carts in any.
  const mayMin = f.kind === "amount_off" || (lists.data !== undefined && currencies.length === 1);
  const min = !mayMin || f.min.trim() === "" ? null : parseMinor(f.min, f.currency);
  const wrong = {
    name: f.name.trim() === "" ? "Give it a name." : undefined,
    percent: f.kind === "percent_off" && parsePercent(f.percent) === undefined ? "More than 0 and at most 100." : undefined,
    amount: f.kind === "amount_off" && (amount === undefined || BigInt(amount) <= 0n) ? `An amount in ${f.currency}, more than 0.` : undefined,
    buy: f.kind === "buy_x_get_y" && !(COUNT.test(f.buy) && Number(f.buy) <= 100) ? "1 to 100." : undefined,
    get: f.kind === "buy_x_get_y" && !(COUNT.test(f.get) && Number(f.get) <= 100) ? "1 to 100." : undefined,
    min: min === undefined || (min !== null && BigInt(min) < 0n) ? `An amount in ${f.currency}, or empty.` : undefined,
    code: f.who === "code" && !CODE.test(f.code.trim()) ? badCode : undefined,
    from: f.from !== "" && f.from < today ? "That day has passed." : undefined,
    until: f.until !== "" && f.until < (f.from || today) ? "It would end before it starts." : undefined,
    total: count(f.total),
    each: count(f.each),
  };
  const start = useAction(
    async () => {
      // Four steps, each with a key of its own: trying again after a broken connection goes on where it
      // stopped. The code comes before the start, as without one it would be everybody's for a moment.
      const promotion = { name: f.name.trim(), stacking_class: f.stacking, ...(f.total.trim() === "" ? {} : { total_usage_limit: Number(f.total) }), ...(f.each.trim() === "" ? {} : { per_customer_limit: Number(f.each) }) };
      const p = made?.promotion ?? (await api<Promotion>(`merchants/${merchant.id}/promotions`, { method: "POST", body: promotion, idempotencyKey: keys.promotion(promotion) }));
      setMade((had) => had ?? { promotion: p });
      if (f.who === "code" && made?.coded !== true) {
        const code = { code: f.code.trim(), single_use: false };
        setMade({ promotion: p, code: code.code }); // from here on it may be there, whatever is answered
        try {
          await api(`promotions/${p.id}/codes`, { method: "POST", body: code, idempotencyKey: keys.code([p.id, code]) });
        } catch (e) {
          if (e instanceof Problem && e.status < 500) {
            setMade({ promotion: p }); // refused: another one can be chosen
          }
          throw e;
        }
        setMade({ promotion: p, code: code.code, coded: true });
      }
      const version = {
        kind: f.kind,
        scope: f.kind === "free_shipping" ? "shipping" : f.kind === "buy_x_get_y" ? "line" : "order",
        ...(f.kind === "percent_off" ? { percent: parsePercent(f.percent) } : f.kind === "amount_off" ? { amount_minor: amount, currency: f.currency } : {}),
        conditions: { ...(min === null ? {} : { eligibility: { min_subtotal_minor: min } }), ...(f.kind === "buy_x_get_y" ? { buy_quantity: Number(f.buy), get_quantity: Number(f.get) } : {}) },
        // Without a day it starts now, by the server's clock.
        ...(f.from === "" || f.from === today ? {} : { valid_from: instantIn(merchant.timezone, f.from) }),
        ...(f.until === "" ? {} : { valid_until: endOfDay(f.until, merchant.timezone) }),
      };
      const v = await api<PromotionVersion>(`promotions/${p.id}/versions`, { method: "POST", body: version, idempotencyKey: keys.version([p.id, version]) });
      setMade((had) => (had === undefined ? had : { ...had, started: true }));
      await api(`promotion-versions/${v.id}/publish`, { method: "POST", body: {}, idempotencyKey: keys.publish(v.id) });
      return p;
    },
    { said: "Promotion made", done: (p) => void navigate(`../catalog/promotions/${p.id}`) },
  );
  if (!can(MERCHANDISERS, merchant.id)) {
    return (
      <main>
        <h1>New promotion</h1>
        <p className="note">That needs the merchandiser role.</p>
      </main>
    );
  }
  const err = (k: keyof typeof wrong) => (tried ? wrong[k] : undefined);
  return (
    <main>
      <p>
        <Link to="../catalog/promotions">← Promotions</Link>
      </p>
      <h1>New promotion</h1>
      <form
        className="wide-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (Object.values(wrong).some((x) => x !== undefined)) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!start.isPending) {
            start.mutate(undefined);
          }
        }}
      >
        {made !== undefined && start.error !== null && (
          <p className="note note-warn">
            <Link to={`../catalog/promotions/${made.promotion.id}`}>{made.promotion.name}</Link> is there already{made.code !== undefined && `, with the code ${made.code}`}.{" "}
            {made.started === true ? "It may have started too: look at it, or try again as it is." : "It gives nothing yet. Trying again goes on with it."}
          </p>
        )}
        <fieldset className="plain-group" disabled={made?.started === true || start.isPending}>
          <Field label="Name" hint="Shoppers see it beside what they save." error={err("name")}>
            {(p) => <input {...p} disabled={made !== undefined} value={f.name} maxLength={120} onChange={put("name")} autoComplete="off" />}
          </Field>
          <Field label="What they get">
            {(p) => (
              <select {...p} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value, currency: merchant.reporting_currency })}>
                <option value="percent_off">A share off the order</option>
                <option value="amount_off">An amount off the order</option>
                <option value="free_shipping">Free delivery</option>
                <option value="buy_x_get_y">Some free with every few bought</option>
              </select>
            )}
          </Field>
          {f.kind === "percent_off" && (
            <Field label="Percent off" error={err("percent")}>
              {(p) => <input {...p} inputMode="decimal" value={f.percent} onChange={put("percent")} autoComplete="off" />}
            </Field>
          )}
          {f.kind === "amount_off" && (
            <Field label={`Amount off, in ${f.currency}`} error={err("amount")}>
              {(p) => <input {...p} inputMode="decimal" value={f.amount} onChange={put("amount")} autoComplete="off" />}
            </Field>
          )}
          {f.kind === "buy_x_get_y" && (
            <>
              <Field label="With every" hint="How many pieces they pay for, of any kind." error={err("buy")}>
                {(p) => <input {...p} inputMode="numeric" value={f.buy} onChange={put("buy")} autoComplete="off" />}
              </Field>
              <Field label="Free" hint="The cheapest of what is in the bag." error={err("get")}>
                {(p) => <input {...p} inputMode="numeric" value={f.get} onChange={put("get")} autoComplete="off" />}
              </Field>
            </>
          )}
          {mayMin ? (
            <Field label={`Only for orders from, in ${f.currency}`} hint="Before anything is taken off. Leave it empty for every order." error={err("min")}>
              {(p) => <input {...p} inputMode="decimal" value={f.min} onChange={put("min")} autoComplete="off" />}
            </Field>
          ) : (
            lists.data !== undefined && <p className="hint">This shop sells in several currencies, so only an amount off can ask for a smallest order.</p>
          )}
          {f.kind === "amount_off" && currencies.length > 1 && (
            <Field label="Currency">
              {(p) => (
                <select {...p} value={f.currency} onChange={put("currency")}>
                  {currencies.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              )}
            </Field>
          )}
          <fieldset className="either">
            <legend>Who gets it</legend>
            <label>
              <input type="radio" name="who" disabled={made?.code !== undefined} checked={f.who === "code"} onChange={() => setF({ ...f, who: "code" })} /> Whoever enters a code
            </label>
            <label>
              <input type="radio" name="who" disabled={made?.code !== undefined} checked={f.who === "all"} onChange={() => setF({ ...f, who: "all" })} /> Everybody
            </label>
          </fieldset>
          {f.who === "code" ? (
            <Field label="Code" hint="Small and capital letters are the same." error={err("code")}>
              {(p) => <input {...p} disabled={made?.code !== undefined} value={f.code} maxLength={40} onChange={put("code")} autoComplete="off" spellCheck={false} />}
            </Field>
          ) : (
            <p className="note note-warn">Every order it fits gets it, from the moment it starts.</p>
          )}
          <Field label="With other promotions">
            {(p) => (
              <select {...p} disabled={made !== undefined} value={f.stacking} onChange={put("stacking")}>
                {["stackable", "best_of", "exclusive"].map((s) => (
                  <option key={s} value={s}>
                    {stacking(s)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="From" hint="Empty for now." error={err("from")}>
            {(p) => <input {...p} type="date" min={today} value={f.from} onChange={put("from")} />}
          </Field>
          <Field label="Until the end of" hint="Empty for no end. It can be ended at any time." error={err("until")}>
            {(p) => <input {...p} type="date" min={f.from || today} max={addDays(today, 3650)} value={f.until} onChange={put("until")} />}
          </Field>
          <Field label="At most, in all" hint="How many orders may use it. Empty for any number." error={err("total")}>
            {(p) => <input {...p} disabled={made !== undefined} inputMode="numeric" value={f.total} onChange={put("total")} autoComplete="off" />}
          </Field>
          <Field label="At most, per customer" hint="Empty for any number." error={err("each")}>
            {(p) => <input {...p} disabled={made !== undefined} inputMode="numeric" value={f.each} onChange={put("each")} autoComplete="off" />}
          </Field>
        </fieldset>
        <ActionError error={start.error} />
        <Button type="submit" primary busy={start.isPending}>
          {f.from === "" || f.from === today ? "Start it" : "Plan it"}
        </Button>
      </form>
    </main>
  );
}

export function PromotionPage() {
  const { id = "" } = useParams();
  const merchant = useMerchant();
  const { can } = useSession();
  const q = useQuery({ queryKey: ["promotion", id], queryFn: ({ signal }) => api<Promotion & { merchant_id: string }>(`promotions/${id}`, { signal }) });
  const act = useAction((v: { id: string; to: "publish" | "retire" }) => api(`promotion-versions/${v.id}/${v.to}`, { method: "POST", ...(v.to === "publish" ? { body: {} } : {}) }), { said: "Done" });
  const p = q.data;
  useTitle(p?.name ?? "Promotion");
  if (q.isPending) {
    return (
      <main>
        <Loading what="the promotion" />
      </main>
    );
  }
  if (p === undefined || p.merchant_id !== merchant.id) {
    return (
      <main>
        <h1>Promotion</h1>
        {p === undefined ? <ErrorNote error={q.error} onRetry={() => void q.refetch()} /> : <p>It belongs to another merchant.</p>}
      </main>
    );
  }
  const may = can(MERCHANDISERS, merchant.id);
  const now = Date.now();
  const phase = (v: PromotionVersion) => (v.status === "retired" ? "Ended" : v.status === "draft" ? versionStatus("draft") : Date.parse(v.valid_from) > now ? "Planned" : v.valid_until !== null && Date.parse(v.valid_until) <= now ? "Over" : "Running");
  return (
    <main>
      <p>
        <Link to="../catalog/promotions">← Promotions</Link>
      </p>
      <div className="page-head">
        <h1>{p.name}</h1>
        <p className="meta">
          <span>{p.automatic ? "Everybody gets it" : "Takes a code"}</span>
          <span>{stacking(p.stacking_class)}</span>
          <span>
            Used {p.used_count === 1 ? "once" : `${p.used_count} times`}
            {p.total_usage_limit !== null && `, at most ${p.total_usage_limit}`}
          </span>
          {p.per_customer_limit !== null && <span>At most {p.per_customer_limit} per customer</span>}
        </p>
      </div>
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      <section aria-labelledby="gives">
        <h2 id="gives">What it gives</h2>
        <ActionError error={act.error} />
        {p.versions.length === 0 ? (
          <Empty title="Nothing yet: it was never started." />
        ) : (
          <ul className="cards">
            {[...p.versions].reverse().map((v) => (
              <li key={v.id} className="record">
                <h3>
                  {describe(v, merchant.reporting_currency)} <Tag tone={phase(v) === "Running" ? "good" : phase(v) === "Planned" ? "info" : undefined}>{phase(v)}</Tag>
                </h3>
                <p className="meta">
                  <span>
                    From <Time at={v.valid_from} zone={merchant.timezone} />
                  </span>
                  <span>{v.valid_until === null ? "without an end" : <>until <Time at={v.valid_until} zone={merchant.timezone} /></>}</span>
                </p>
                {may && v.status === "published" && phase(v) !== "Over" && (
                  <Button danger busy={act.isPending} onClick={() => act.mutate({ id: v.id, to: "retire" })}>
                    {phase(v) === "Planned" ? "Call it off" : "End it now"}
                  </Button>
                )}
                {may && v.status === "draft" && (
                  <>
                    {p.automatic && <p className="note note-warn">It has no code, so every order it fits gets it.</p>}
                    <Button busy={act.isPending} onClick={() => act.mutate({ id: v.id, to: "publish" })}>
                      Publish the draft
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="hint">Who is paying already keeps what they were promised. What it gives cannot be changed: end it, and make another.</p>
      </section>
      {may && <Codes promotion={p} />}
    </main>
  );
}

function Codes({ promotion }: { promotion: Promotion }) {
  const q = useInfiniteQuery({
    queryKey: ["promotion", promotion.id, "codes"],
    queryFn: ({ pageParam, signal }) => api<{ codes: PromotionCode[]; next_after: string | null }>(`promotions/${promotion.id}/codes${query({ after: pageParam })}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_after ?? undefined,
  });
  const [code, setCode] = useState("");
  const [once, setOnce] = useState(false);
  const [wrong, setWrong] = useState(false);
  const key = useIdempotencyKey();
  const add = useAction(
    () => {
      const body = { code: code.trim(), single_use: once };
      return api(`promotions/${promotion.id}/codes`, { method: "POST", body, idempotencyKey: key(body) });
    },
    {
      said: "Code added",
      done: () => {
        key.spent();
        setCode("");
      },
    },
  );
  const disable = useAction((id: string) => api(`promotion-codes/${id}/disable`, { method: "POST" }), { said: "Code turned off" });
  const codes = q.data?.pages.flatMap((p) => p.codes) ?? [];
  return (
    <section aria-labelledby="codes">
      <h2 id="codes">Codes</h2>
      {q.isPending && <Loading what="codes" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      <ActionError error={disable.error} />
      {codes.length > 0 && (
        <>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Codes">
            <table>
              <thead>
                <tr>
                  <th scope="col">Code</th>
                  <th scope="col">Works</th>
                  <th scope="col">Do</th>
                </tr>
              </thead>
              <tbody>
                {codes.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <code>{c.code}</code>
                    </td>
                    <td>{c.status === "active" ? (c.single_use ? "Once" : "Any number of times") : <Tag tone="warn">Turned off</Tag>}</td>
                    <td className="row-actions">
                      {c.status === "active" && (
                        <Button busy={disable.isPending} onClick={() => disable.mutate(c.id)}>
                          Turn off<span className="sr"> {c.code}</span>
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <More q={q} n={codes.length} />
        </>
      )}
      {q.data !== undefined && codes.length === 0 && <p className="note note-warn">It has no code, so everybody gets it while it runs. Once you add one, only those who enter it do.</p>}
      <form
        className="narrow"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!CODE.test(code.trim())) {
            showMissing(e.currentTarget, () => setWrong(true));
          } else if (!add.isPending) {
            setWrong(false);
            add.mutate(undefined);
          }
        }}
      >
        <Field label="Another code" error={wrong ? badCode : undefined}>
          {(p) => <input {...p} value={code} maxLength={40} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} />}
        </Field>
        <label className="check">
          <input type="checkbox" checked={once} onChange={(e) => setOnce(e.target.checked)} />
          Works once only
        </label>
        <ActionError error={add.error} />
        <Button type="submit" busy={add.isPending}>
          Add it
        </Button>
      </form>
    </section>
  );
}
