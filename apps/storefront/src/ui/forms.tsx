"use client";
import { useActionState, useEffect, useRef, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { accept, addToBag, cancelCheckout, setQuantity, type Told } from "@/app/actions";

export function Submit({ children, busy, className = "button", disabled = false, ...rest }: { children: ReactNode; busy: string; className?: string; disabled?: boolean; name?: string; value?: string; "aria-label"?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={disabled} aria-disabled={pending} onClick={(e) => pending && e.preventDefault()} {...rest}>
      {pending ? busy : children}
    </button>
  );
}

/** Always there, so that what appears in it is read out. */
export const Said = ({ told, children }: { told: Told | null; children?: ReactNode }) => (
  <p role="status" className={told === null ? "said" : told.ok ? "said good" : "said bad"}>
    {told?.message}
    {told?.ok === true ? children : null}
  </p>
);

export function AddToBag({ variant, label }: { variant: string; label: string }) {
  const [told, add] = useActionState(addToBag, null);
  return (
    <form action={add} className="add">
      <input type="hidden" name="variant" value={variant} />
      <label>
        Quantity
        <input name="quantity" type="number" inputMode="numeric" min={1} max={99} defaultValue={1} required />
      </label>
      <Submit busy="Adding…" aria-label={label}>
        Add to bag
      </Submit>
      <Said told={told}>
        {" "}
        <a href="/bag">See your bag</a>
      </Said>
    </form>
  );
}

/** The name of what just left a list, and where the focus goes then: it went with the line. */
export function useGone(lines: { id: string; name: string }[]) {
  const [gone, setGone] = useState<{ names: string }>(); // a new object each time: two lines may have one name
  const before = useRef(lines);
  const said = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const missing = before.current.filter((b) => !lines.some((l) => l.id === b.id));
    before.current = lines;
    if (missing.length === 0) return;
    setGone({ names: missing.map((m) => m.name).join("; ") });
  }, [lines]);
  useEffect(() => {
    if (gone !== undefined) said.current?.focus();
  }, [gone]);
  return [gone?.names, said] as const;
}

/** Around the bag's lines: one that is taken out takes its own message with it, so that goes here. */
export function Bag({ lines, children }: { lines: { id: string; name: string }[]; children: ReactNode }) {
  const [gone, said] = useGone(lines);
  return (
    <div className="bag-page">
      <p role="status" tabIndex={-1} ref={said} className={gone === undefined ? "said" : "said good"}>
        {gone === undefined ? null : `${gone} is out of your bag.`}
      </p>
      {children}
    </div>
  );
}

export function Quantity({ variant, quantity, name, fixed }: { variant: string; quantity: number; name: string; fixed: boolean }) {
  const [told, set] = useActionState(setQuantity, null);
  return (
    <div className="quantity">
      {fixed ? null : (
        <form action={set}>
          <input type="hidden" name="variant" value={variant} />
          <input name="quantity" type="number" inputMode="numeric" min={0} max={99} defaultValue={quantity} required aria-label={`Quantity of ${name}`} />
          <Submit busy="…" className="button quiet" aria-label={`Update ${name}`}>
            Update
          </Submit>
        </form>
      )}
      <form action={set}>
        <input type="hidden" name="variant" value={variant} />
        <Submit busy="…" className="textual" name="quantity" value="0" aria-label={`Remove ${name}`}>
          Remove
        </Submit>
      </form>
      <Said told={told} />
    </div>
  );
}

export function Cancel({ children }: { children: ReactNode }) {
  const [told, go] = useActionState(cancelCheckout, null);
  return (
    <form action={go}>
      <Submit busy="Cancelling…" className="textual">
        {children}
      </Submit>
      <Said told={told} />
    </form>
  );
}

export function Accept({ quote, children }: { quote: string; children: ReactNode }) {
  const [told, go] = useActionState(accept, null);
  return (
    <form action={go}>
      <input type="hidden" name="quote" value={quote} />
      <Submit busy="One moment…">{children}</Submit>
      <Said told={told} />
    </form>
  );
}
