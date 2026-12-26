"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { settle } from "@/app/actions";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** After this many answers of "not yet", the shopper is told what they can do meanwhile. */
const LONG = 8;

/** Asks how the payment went until it is known. What the address says is only a hint: the shop asks the provider. */
export function Settling({ refused }: { refused: boolean }) {
  const router = useRouter();
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    let gone = false;
    void (async () => {
      history.replaceState(null, "", "/checkout/return"); // the payment's secret came in the address
      for (let n = 1; !gone; n++) {
        const s = await settle().catch(() => "waiting" as const);
        if (gone) return;
        if (s === "ordered") return router.replace("/order");
        if (s === "none") return router.replace("/bag");
        if (s === "over") return router.replace("/checkout/pay");
        if (s === "unpaid" && refused) return router.replace("/checkout/pay?again=1");
        setAsked(n);
        await wait(Math.min(1_000 * 1.3 ** Math.min(n, 10), 8_000));
      }
    })();
    return () => {
      gone = true;
    };
  }, [refused, router]);

  return (
    <>
      <h1>{asked < LONG ? "Checking your payment…" : "Still checking your payment"}</h1>
      <p role="status">
        {asked < LONG
          ? "This takes a moment. Please keep this page open."
          : "The bank has not answered yet. This page goes on asking. If you never finished paying, you can go back to the payment."}
      </p>
      {asked < LONG ? null : (
        <p>
          <Link href="/checkout/pay">Back to the payment</Link>
        </p>
      )}
    </>
  );
}
