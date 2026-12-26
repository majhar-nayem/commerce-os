"use client";
import Link from "next/link";
import { startTransition, useActionState, useEffect, useRef, useState, useTransition } from "react";
import { placeOrder, reckon } from "@/app/actions";
import type { Priced } from "@/lib/checkout";
import type { Field } from "@/lib/form";
import { price } from "@/lib/money";
import { Totals } from "@/ui/totals";

interface Props {
  nonce: string;
  version: number;
  currency: string;
  locale: string;
  countries: { code: string; name: string }[];
  first: Priced;
  goods: { id: string; name: string; quantity: number; sum: string }[];
}

const TEXT: [Field, string, Omit<React.InputHTMLAttributes<HTMLInputElement>, "name">][] = [
  ["name", "Full name", { autoComplete: "name", required: true, maxLength: 200 }],
  ["line1", "Street and house number", { autoComplete: "address-line1", required: true, maxLength: 200 }],
  ["line2", "Flat, floor or area (optional)", { autoComplete: "address-line2", maxLength: 200 }],
  ["city", "City or town", { autoComplete: "address-level2", required: true, maxLength: 100 }],
  ["region", "District (optional)", { autoComplete: "address-level1", maxLength: 100 }],
  ["postal_code", "Postcode (optional)", { autoComplete: "postal-code", maxLength: 20 }],
];

export function CheckoutForm({ nonce, version, currency, locale, countries, first, goods }: Props) {
  const [state, place, placing] = useActionState(placeOrder, null);
  const [country, setCountry] = useState(countries[0]?.code ?? "");
  const [priced, setPriced] = useState(first);
  const [code, setCode] = useState("");
  /** The code the amounts on the page were reckoned with. */
  const [applied, setApplied] = useState("");
  /** The code last asked about, whether or not it counted. */
  const [tried, setTried] = useState("");
  const [nudge, setNudge] = useState(false);
  const [problem, setProblem] = useState<string>();
  const asked = useRef<[string, string, string]>(["", "", ""]);
  const [reckoning, startReckoning] = useTransition();
  const latest = useRef(0);
  const top = useRef<HTMLDivElement>(null);

  const again = (c: string, rate: string, withCode: string) => {
    const mine = ++latest.current;
    asked.current = [c, rate, withCode];
    setNudge(false);
    startReckoning(async () => {
      const r = await reckon(c, rate, withCode).catch(() => ({ priced: undefined, problem: "The new total did not arrive. Try again." }));
      if (mine !== latest.current) return; // something was changed since: that answer is on its way
      setProblem(r.problem);
      if (r.priced !== undefined) {
        setPriced(r.priced);
        setTried(withCode.trim());
        setApplied(r.priced.codeProblem === undefined ? withCode.trim() : "");
      }
    });
  };

  const errors = state?.errors ?? {};
  const wrong = Object.keys(errors).length > 0 || state?.problem !== undefined;
  useEffect(() => {
    if (wrong) top.current?.focus();
  }, [state, wrong]);

  const field = (name: Field, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <div className="field" key={name}>
      <label htmlFor={name}>{label}</label>
      <input id={name} name={name} defaultValue={state?.values[name] ?? ""} aria-invalid={errors[name] !== undefined} {...(errors[name] === undefined ? {} : { "aria-describedby": `${name}-error` })} {...props} />
      {errors[name] === undefined ? null : (
        <p className="error" id={`${name}-error`}>
          {errors[name]}
        </p>
      )}
    </div>
  );

  const total = priced.quote?.total_minor;
  return (
    <form
      action={place}
      className="split"
      noValidate
      onSubmit={(e) => {
        // Sent by hand: a form action resets the form afterwards, and with it the country and the delivery.
        e.preventDefault();
        if (code.trim() !== tried) {
          // A code that was typed and not applied: its total is shown before anything is agreed to.
          again(country, priced.rate, code);
          setNudge(true);
          return;
        }
        const f = new FormData(e.currentTarget);
        if (!placing) startTransition(() => place(f));
      }}
    >
      <input type="hidden" name="nonce" value={nonce} />
      <input type="hidden" name="version" value={version} />
      <input type="hidden" name="seen_total" value={total ?? ""} />
      <input type="hidden" name="code" value={applied} />
      <div className="fields">
        {wrong ? (
          <div className="alert" role="alert" tabIndex={-1} ref={top}>
            {state?.problem ?? "Some of this needs another look. It is marked below."}{" "}
            {state?.problem === undefined ? null : <Link href="/bag">Go to your bag</Link>}
          </div>
        ) : null}
        <fieldset>
          <legend>How can we reach you?</legend>
          {field("email", "Email", { type: "email", autoComplete: "email", required: true, maxLength: 254 })}
          {field("phone", "Phone, for the courier (optional)", { type: "tel", autoComplete: "tel", maxLength: 24 })}
        </fieldset>
        <fieldset>
          <legend>Where should it go?</legend>
          <div className="field">
            <label htmlFor="country">Country</label>
            <select
              id="country"
              name="country"
              value={country}
              autoComplete="country"
              onChange={(e) => {
                setCountry(e.target.value);
                again(e.target.value, "", applied);
              }}
            >
              {countries.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name}
                </option>
              ))}
            </select>
            {errors.country === undefined ? null : <p className="error">{errors.country}</p>}
          </div>
          {TEXT.map(([name, label, props]) => field(name, label, props))}
        </fieldset>
        <fieldset>
          <legend>How should it travel?</legend>
          {priced.rates.length === 0 ? <p>We do not deliver this bag to that country.</p> : null}
          {priced.rates.map((r) => (
            <label key={r.id} className="choice">
              <input type="radio" name="rate" value={r.id} checked={priced.rate === r.id} onChange={() => {
                setPriced({ ...priced, rate: r.id });
                again(country, r.id, applied);
              }} />
              <span>{r.name}</span>
              <span className="cost">
                {BigInt(r.amount_minor) === 0n ? "Free" : price(r.amount_minor, currency, locale)}
                {r.free_over_minor === null ? null : <small>free from {price(r.free_over_minor, currency, locale)}</small>}
              </span>
            </label>
          ))}
          {errors.rate === undefined ? null : <p className="error">{errors.rate}</p>}
        </fieldset>
      </div>
      <aside className="summary" aria-label="Your order">
        <h2>Your order</h2>
        <ul>
          {goods.map((g) => (
            <li key={g.id}>
              <span>
                {g.quantity} × {g.name}
              </span>
              <span>{g.sum}</span>
            </li>
          ))}
        </ul>
        <div className="code">
          <label htmlFor="code-entry">Discount code</label>
          <div>
            <input
              id="code-entry"
              value={code}
              maxLength={64}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault(); // it applies the code, it does not place the order
                again(country, priced.rate, code);
              }}
            />
            <button type="button" className="button quiet" onClick={() => again(country, priced.rate, code)}>
              Apply
            </button>
          </div>
          <p role="status" className={priced.codeProblem === undefined ? "said good" : "said bad"}>
            {priced.codeProblem ?? (applied === "" ? "" : `${applied} is applied.`)}
            {nudge && !reckoning && problem === undefined ? " Look at the total, then go on." : null}
          </p>
        </div>
        <div aria-live="polite" aria-busy={reckoning} className={reckoning ? "reckoning" : undefined}>
          {priced.quote === undefined ? null : <Totals quote={priced.quote} currency={currency} locale={locale} />}
          {problem === undefined ? null : (
            <p className="error">
              {problem}{" "}
              <button type="button" className="textual" onClick={() => again(...asked.current)}>
                Ask again
              </button>
            </p>
          )}
        </div>
        <button type="submit" className="button" disabled={total === undefined || reckoning || problem !== undefined} aria-disabled={placing}>
          {placing ? "Putting it aside for you…" : "Continue to payment"}
        </button>
        <p className="hint">Your goods are put aside for you while you pay.</p>
      </aside>
    </form>
  );
}
