"use client";
// The account's forms. Each works before its script has loaded, and without one.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useActionState, useEffect, useRef, type ReactNode } from "react";
import { askLink, cancelOrder, changePassword, removeAddress, saveAddress, saveProfile, signIn, useLink as takeLink } from "@/app/account/actions";
import type { Address } from "@/lib/api";
import type { Typed } from "@/lib/form";
import { ADDRESS, Field, PHONE } from "./field";
import { Said, Submit, useGone } from "./forms";

/** What was wrong, where the eye and the screen reader are taken to. */
function Wrong({ state, children }: { state: Typed<string> | null; children?: ReactNode }) {
  const at = useRef<HTMLDivElement>(null);
  const wrong = state !== null && (state.problem !== undefined || Object.keys(state.errors).length > 0);
  useEffect(() => {
    if (wrong) at.current?.focus();
  }, [state, wrong]);
  return wrong ? (
    <div className="alert" role="alert" tabIndex={-1} ref={at}>
      {state.problem ?? "Some of this needs another look. It is marked below."} {children}
    </div>
  ) : null;
}

export function SignIn({ next }: { next: string }) {
  const [state, go] = useActionState(signIn, null);
  return (
    <form action={go} className="fields" noValidate>
      <Wrong state={state} />
      <input type="hidden" name="next" value={next} />
      <Field name="email" label="Email" type="email" autoComplete="username" required maxLength={254} defaultValue={state?.values.email ?? ""} error={state?.errors.email} />
      <Field name="password" label="Password" type="password" autoComplete="current-password" required maxLength={200} error={state?.errors.password} />
      <Submit busy="Signing in…">Sign in</Submit>
    </form>
  );
}

export function AskLink({ children }: { children: ReactNode }) {
  const [state, go] = useActionState(askLink, null);
  const sent = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (state?.sent === true) sent.current?.focus();
  }, [state]);
  if (state?.sent === true) {
    return (
      <>
        <p role="status" tabIndex={-1} ref={sent}>
          We sent an email to <strong>{state.values.email}</strong>. Open the link in it to choose your password. It works once, for half an hour.
        </p>
        <p className="hint">Nothing there? Look in the junk folder, and see that the address is right.</p>
      </>
    );
  }
  return (
    <form action={go} className="fields" noValidate>
      <Wrong state={state} />
      <Field name="email" label="Email" type="email" autoComplete="email" required maxLength={254} defaultValue={state?.values.email ?? ""} error={state?.errors.email} />
      <Submit busy="Sending…">{children}</Submit>
    </form>
  );
}

const LONG = "At least 10 characters. A few words together are easy to remember.";

export function TakeLink({ link, email, isNew }: { link: string; email: string; isNew: boolean }) {
  const [state, go] = useActionState(takeLink, null);
  return (
    <form action={go} className="fields" noValidate>
      <Wrong state={state} />
      <input type="hidden" name="link" value={link} />
      <Field name="email" label="Email" type="email" autoComplete="username" readOnly value={email} />
      {isNew ? <Field name="name" label="Your name" autoComplete="name" required maxLength={200} defaultValue={state?.values.name ?? ""} error={state?.errors.name} /> : null}
      <Field name="password" label={isNew ? "Password" : "New password"} type="password" autoComplete="new-password" required maxLength={200} hint={LONG} error={state?.errors.password} />
      <Submit busy="One moment…">{isNew ? "Create account" : "Save and sign in"}</Submit>
    </form>
  );
}

const PAGES = [
  ["/account", "Orders"],
  ["/account/addresses", "Addresses"],
  ["/account/details", "Your details"],
] as const;

export function AccountNav() {
  const path = usePathname();
  return (
    <nav aria-label="Your account" className="tabs">
      {PAGES.map(([to, name]) => {
        const here = to === "/account" ? path === to || path.startsWith("/account/orders") : path.startsWith(to);
        return (
          <Link key={to} href={to} prefetch={false} {...(here ? { "aria-current": path === to ? ("page" as const) : true } : {})}>
            {name}
          </Link>
        );
      })}
    </nav>
  );
}

export function Profile({ name, phone }: { name: string; phone: string }) {
  const [state, go] = useActionState(saveProfile, null);
  return (
    <form action={go} className="fields" noValidate>
      <Wrong state={state} />
      <Field name="name" label="Your name" autoComplete="name" required maxLength={200} defaultValue={state?.values.name ?? name} error={state?.errors.name} />
      <Field name="phone" label="Phone (optional)" {...PHONE} defaultValue={state?.values.phone ?? phone} error={state?.errors.phone} />
      <Submit busy="Saving…">Save details</Submit>
      <Said told={state?.saved === true ? { ok: true, message: "Saved." } : null} />
    </form>
  );
}

export function Password({ email }: { email: string }) {
  const [told, go] = useActionState(changePassword, null);
  return (
    <form action={go} className="fields">
      <input type="hidden" autoComplete="username" value={email} readOnly />
      <Field name="current" label="Current password" type="password" autoComplete="current-password" required maxLength={200} />
      <Field name="password" label="New password" type="password" autoComplete="new-password" required minLength={10} maxLength={200} hint={LONG} />
      <Submit busy="Changing…">Change password</Submit>
      <Said told={told} />
    </form>
  );
}

export interface Country {
  code: string;
  name: string;
}

export function AddressForm({ address, first, countries }: { address?: Address; first: boolean; countries: Country[] }) {
  const [state, go] = useActionState(saveAddress, null);
  const value = (k: "name" | "phone" | "line1" | "line2" | "city" | "region" | "postal_code" | "country") => state?.values[k] ?? address?.[k] ?? "";
  const isDefault = address?.is_default === true;
  return (
    <form action={go} className="fields" noValidate>
      <Wrong state={state} />
      {address === undefined ? null : <input type="hidden" name="id" value={address.id} />}
      <div className="field">
        <label htmlFor="country">Country</label>
        <select id="country" name="country" autoComplete="country" key={value("country")} defaultValue={value("country") || countries[0]?.code} {...(state?.errors.country === undefined ? {} : { "aria-invalid": true, "aria-describedby": "country-error" })}>
          {countries.map((c) => (
            <option key={c.code} value={c.code}>
              {c.name}
            </option>
          ))}
        </select>
        {state?.errors.country === undefined ? null : (
          <p className="error" id="country-error">
            {state.errors.country}
          </p>
        )}
      </div>
      {ADDRESS.map(([name, label, input]) => (
        <Field key={name} name={name} label={label} {...input} defaultValue={value(name)} error={state?.errors[name]} />
      ))}
      <Field name="phone" label="Phone, for the courier (optional)" {...PHONE} defaultValue={value("phone")} error={state?.errors.phone} />
      {first || isDefault ? null : (
        <label className="tickbox">
          <input type="checkbox" name="is_default" value="yes" key={String(state?.isDefault)} defaultChecked={state?.isDefault === true} /> Use this address first at checkout
        </label>
      )}
      <Submit busy="Saving…">Save address</Submit>
    </form>
  );
}

/** Around the list: an address that is removed takes the focus with it, so it goes to what says so. */
export function Addresses({ lines, children }: { lines: { id: string; name: string }[]; children: ReactNode }) {
  const [gone, said] = useGone(lines);
  return (
    <>
      <p role="status" tabIndex={-1} ref={said} className={gone === undefined ? "said" : "said good"} hidden={gone === undefined}>
        {gone === undefined ? null : `${gone} is out of your account.`}
      </p>
      {children}
    </>
  );
}

export function RemoveAddress({ id, about }: { id: string; about: string }) {
  const [told, go] = useActionState(removeAddress, null);
  return (
    <form action={go}>
      <input type="hidden" name="id" value={id} />
      <Submit busy="Removing…" className="textual" aria-label={`Remove ${about}`}>
        Remove
      </Submit>
      {told === null ? null : <Said told={told} />}
    </form>
  );
}

/** Its answer stays when the order can no longer be cancelled, which is what the answer says. */
export function CancelOrder({ id, open }: { id: string; open: boolean }) {
  const [told, go] = useActionState(cancelOrder, null);
  return (
    <>
      {open ? (
        <details className="sure">
          <summary>Cancel this order</summary>
          <p>Nothing was sent yet, so you can still cancel all of it. What you paid goes back the way it came.</p>
          <form action={go}>
            <input type="hidden" name="id" value={id} />
            <Submit busy="Cancelling…" className="button quiet">
              Yes, cancel it
            </Submit>
          </form>
        </details>
      ) : null}
      <Said told={told} />
    </>
  );
}
