"use client";
// The payment provider's own form, in its own frame: a card number never passes through this page.
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { paymentSecret } from "@/app/actions";

interface Element {
  mount(target: HTMLElement): void;
  destroy(): void;
  on(event: "ready" | "loaderror", then: () => void): unknown;
}
interface Elements {
  create(kind: "payment"): Element;
}
interface Stripe {
  elements(o: { clientSecret: string }): Elements;
  confirmPayment(o: { elements: Elements; confirmParams: { return_url: string } }): Promise<{ error?: { message?: string } }>;
}
declare global {
  interface Window {
    Stripe?: (key: string) => Stripe;
  }
}

let loading: Promise<void> | undefined;
/** Once per page, however often the form is shown; after a failure it may be tried again. */
const load = (src: string): Promise<void> =>
  (loading ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => {
      loading = undefined;
      s.remove();
      reject(new Error("the payment script did not load"));
    };
    document.head.append(s);
  }));

const NO_FORM = "The payment form did not open. Nothing was charged.";

interface Props {
  script: string;
  publishableKey: string;
  returnURL: string;
  total: string;
  /** The shopper is back from a payment that did not go through. */
  again: boolean;
}

export function Payment({ script, publishableKey, returnURL, total, again }: Props) {
  const router = useRouter();
  const place = useRef<HTMLDivElement>(null);
  const open = useRef<{ stripe: Stripe; elements: Elements }>(undefined);
  const [ready, setReady] = useState(false);
  const [paying, setPaying] = useState(false);
  const [problem, setProblem] = useState(again ? "The payment did not go through, and nothing was charged. You can try again." : undefined);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let gone = false;
    let element: Element | undefined;
    const fail = (message: string) => {
      if (gone) return;
      setFailed(true);
      setProblem(message);
    };
    (async () => {
      const [{ secret, problem: refused }] = await Promise.all([paymentSecret(), load(script)]);
      if (gone) return;
      if (secret === undefined || window.Stripe === undefined || place.current === null) {
        if (refused === undefined && secret === undefined) router.refresh(); // no payment is due any more: the page knows why
        return fail(refused ?? NO_FORM);
      }
      const stripe = window.Stripe(publishableKey);
      const elements = stripe.elements({ clientSecret: secret });
      element = elements.create("payment");
      element.on("ready", () => {
        if (!gone) setReady(true);
      });
      element.on("loaderror", () => fail(NO_FORM));
      element.mount(place.current);
      open.current = { stripe, elements };
    })().catch(() => fail(NO_FORM));
    return () => {
      gone = true;
      element?.destroy();
      open.current = undefined;
    };
  }, [script, publishableKey, attempt, router]);

  const pay = async () => {
    if (open.current === undefined || paying) return;
    setPaying(true);
    setProblem(undefined);
    try {
      // It leaves the page when it works; it comes back here only with a reason why not.
      const { error } = await open.current.stripe.confirmPayment({ elements: open.current.elements, confirmParams: { return_url: returnURL } });
      if (error !== undefined) {
        setProblem(error.message ?? "The payment did not go through. Try again, or choose another way to pay.");
        setPaying(false);
        router.refresh(); // it may have been the checkout that ran out of time
      }
    } catch {
      setProblem("The payment provider did not answer. Try again.");
      setPaying(false);
    }
  };

  return (
    <div className="payment">
      <div role="alert" className={problem === undefined ? undefined : "alert"}>
        {problem}
      </div>
      {ready || failed ? null : <p className="hint">Opening the payment form…</p>}
      {/* The provider's to fill: nothing of ours goes in it. */}
      <div ref={place} className="provider" aria-busy={!ready && !failed} />
      {failed ? (
        <button
          type="button"
          className="button quiet"
          onClick={() => {
            setFailed(false);
            setProblem(undefined);
            setAttempt(attempt + 1);
          }}
        >
          Try again
        </button>
      ) : (
        <button type="button" className="button" disabled={!ready} aria-disabled={paying} onClick={() => void pay()}>
          {paying ? "Paying…" : `Pay ${total}`}
        </button>
      )}
    </div>
  );
}
