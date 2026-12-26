import type { InputHTMLAttributes } from "react";

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, "name" | "id"> {
  name: string;
  label: string;
  error?: string | undefined;
  hint?: string;
}

/** A labelled input with what is wrong with it. */
export function Field({ name, label, error, hint, ...input }: Props) {
  const about = [hint === undefined ? undefined : `${name}-hint`, error === undefined ? undefined : `${name}-error`].filter((x) => x !== undefined).join(" ");
  return (
    <div className="field">
      <label htmlFor={name}>{label}</label>
      <input id={name} name={name} aria-invalid={error !== undefined} {...(about === "" ? {} : { "aria-describedby": about })} {...input} />
      {hint === undefined ? null : (
        <p className="hint" id={`${name}-hint`}>
          {hint}
        </p>
      )}
      {error === undefined ? null : (
        <p className="error" id={`${name}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

export type Input = Omit<InputHTMLAttributes<HTMLInputElement>, "name">;
export const PHONE: Input = { type: "tel", autoComplete: "tel", maxLength: 24 };
/** Name and address, apart from the country, which has a list. */
export const ADDRESS: ["name" | "line1" | "line2" | "city" | "region" | "postal_code", string, Input][] = [
  ["name", "Full name", { autoComplete: "name", required: true, maxLength: 200 }],
  ["line1", "Street and house number", { autoComplete: "address-line1", required: true, maxLength: 200 }],
  ["line2", "Flat, floor or area (optional)", { autoComplete: "address-line2", maxLength: 200 }],
  ["city", "City or town", { autoComplete: "address-level2", required: true, maxLength: 100 }],
  ["region", "District (optional)", { autoComplete: "address-level1", maxLength: 100 }],
  ["postal_code", "Postcode (optional)", { autoComplete: "postal-code", maxLength: 20 }],
];
