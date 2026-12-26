// The forms that give something back: used on an order, where orders carries them out at once, and on a
// ticket, where support passes them on in the same person's name. Orders checks everything again.
import { useState, type ReactNode } from "react";
import { api, Problem } from "../api.js";
import { formatMinor, parseMinor } from "../money.js";
import { APPROVERS, useSession } from "../session.js";
import type { OrderLine, OrderReturn, Refund } from "../types.js";
import { ActionError, Button, Field, showMissing, useAction } from "../ui.js";
import { CANCEL_REASONS, reasonCode, returnMethod } from "../words.js";

/** Why, in words where the text stays with the order, as a code where it travels in an event. */
type Why = "text" | { codes: string[] };
function WhyField({ why, value, onChange, error }: { why: Why; value: string; onChange: (v: string) => void; error: string | undefined }) {
  return why === "text" ? (
    <Field label="Reason" hint="Kept for good. No card numbers." error={error}>
      {(f) => <textarea {...f} rows={3} maxLength={500} value={value} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  ) : (
    <Field label="Reason" error={error}>
      {(f) => (
        <select {...f} value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose…</option>
          {why.codes.map((c) => (
            <option key={c} value={c}>
              {reasonCode(c)}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}
const whyMissing = (why: Why, v: string): string | undefined => (why === "text" ? (v.trim().length < 3 ? "Say why, in a few words." : undefined) : v === "" ? "Choose a reason." : undefined);

/** Orders names its limits in minor units; people type and read amounts. */
export function limitSaid(error: Error | null, currency: string): Error | null {
  const max = error instanceof Problem && (error.code === "exceeds_refundable" || error.code === "exceeds_returned") ? (error.extra.refundable_minor ?? error.extra.max_minor) : undefined;
  return typeof max === "string" ? new Error(`At most ${formatMinor(max, currency)} ${currency} can be given back.`) : error;
}

interface FormProps<V> {
  why: Why;
  busy: boolean;
  error: Error | null;
  onSend: (v: V) => void;
}

export function RefundForm({ currency, atMost, limit, why, busy, error, onSend }: FormProps<{ amount_minor: string; goodwill: boolean; reason: string }> & { currency: string; atMost?: string | undefined; limit: ReactNode }) {
  const [amount, setAmount] = useState("");
  const [goodwill, setGoodwill] = useState(false);
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const minor = parseMinor(amount, currency);
  const missing = {
    amount: minor === undefined || BigInt(minor) <= 0n ? `Enter an amount, like ${formatMinor("125000", currency)}.` : atMost !== undefined && BigInt(minor) > BigInt(atMost) ? `At most ${formatMinor(atMost, currency)} ${currency} is left to refund.` : undefined,
    reason: whyMissing(why, reason),
  };
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (missing.amount !== undefined || missing.reason !== undefined || minor === undefined) {
          showMissing(e.currentTarget, () => setTried(true));
        } else if (!busy) {
          onSend({ amount_minor: minor, goodwill, reason: reason.trim() });
        }
      }}
    >
      <Field label={`Amount (${currency})`} hint={limit} error={tried ? missing.amount : undefined}>
        {(f) => <input {...f} inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} />}
      </Field>
      <label className="check">
        <input type="checkbox" checked={goodwill} onChange={(e) => setGoodwill(e.target.checked)} /> <span>Goodwill: nothing is owed, we want to be kind. A second person always approves it.</span>
      </label>
      <WhyField why={why} value={reason} onChange={setReason} error={tried ? missing.reason : undefined} />
      <ActionError error={limitSaid(error, currency)} />
      <Button type="submit" primary busy={busy}>
        Ask for the refund
      </Button>
      <p className="hint">A large one waits for a second person. The rest goes back the way it was paid, at once.</p>
    </form>
  );
}

/** Units of a line that a return holds: what was asked back until it arrives, then what did arrive. */
const held = (r: Pick<OrderReturn, "status" | "lines">, line: number): number => {
  const l = r.lines.find((x) => x.line_no === line);
  return l === undefined || r.status === "rejected" ? 0 : ["requested", "approved", "in_transit"].includes(r.status) ? l.quantity : l.received_qty;
};
export const returnable = (o: { lines: OrderLine[]; returns?: Pick<OrderReturn, "status" | "lines">[] | undefined }) =>
  o.lines.map((l) => ({ line_no: l.line_no, title: l.title, left: l.fulfilled_qty - (o.returns ?? []).reduce((n, r) => n + held(r, l.line_no), 0) })).filter((l) => l.left > 0);

export function ReturnForm({ lines, why, busy, error, onSend }: FormProps<{ lines: { line_no: number; quantity: number }[]; method: string; reason: string }> & { lines: ReturnType<typeof returnable> }) {
  const [units, setUnits] = useState<Record<number, string>>({});
  const [method, setMethod] = useState("ship_back");
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const wrong = (l: (typeof lines)[number]) => (/^\d{0,3}$/.test((units[l.line_no] ?? "").trim()) && Number(units[l.line_no] ?? 0) <= l.left ? undefined : `A whole number, at most ${l.left}.`);
  const chosen = lines.map((l) => ({ line_no: l.line_no, quantity: Number(units[l.line_no] ?? 0) })).filter((l) => l.quantity > 0);
  const missing = { lines: lines.some((l) => wrong(l) !== undefined), none: chosen.length === 0, reason: whyMissing(why, reason) };
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (missing.lines || missing.none || missing.reason !== undefined) {
          showMissing(e.currentTarget, () => setTried(true));
        } else if (!busy) {
          onSend({ lines: chosen, method, reason: reason.trim() });
        }
      }}
    >
      {lines.map((l, i) => (
        <Field key={l.line_no} label={`How many of ${l.title}`} hint={`${l.left} can come back.`} error={tried ? (wrong(l) ?? (missing.none && i === 0 ? "Say how many of something come back." : undefined)) : undefined}>
          {(f) => <input {...f} inputMode="numeric" autoComplete="off" value={units[l.line_no] ?? ""} onChange={(e) => setUnits((u) => ({ ...u, [l.line_no]: e.target.value }))} />}
        </Field>
      ))}
      <Field label="How it comes back">
        {(f) => (
          <select {...f} value={method} onChange={(e) => setMethod(e.target.value)}>
            {["ship_back", "drop_off"].map((m) => (
              <option key={m} value={m}>
                {returnMethod(m)}
              </option>
            ))}
          </select>
        )}
      </Field>
      <WhyField why={why} value={reason} onChange={setReason} error={tried ? missing.reason : undefined} />
      <ActionError error={error} />
      <Button type="submit" primary busy={busy}>
        Open the return
      </Button>
      <p className="hint">No money moves until the goods are back and inspected.</p>
    </form>
  );
}

export function CancelForm({ busy, error, onSend }: Omit<FormProps<{ reason_code: string }>, "why">) {
  const [reason, setReason] = useState(CANCEL_REASONS[0] as string);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) {
          onSend({ reason_code: reason });
        }
      }}
    >
      <p>The goods go back on the shelf, and all the money goes back the way it was paid. It works only while nothing has shipped, and cannot be undone.</p>
      <Field label="Reason">
        {(f) => (
          <select {...f} value={reason} onChange={(e) => setReason(e.target.value)}>
            {CANCEL_REASONS.map((c) => (
              <option key={c} value={c}>
                {reasonCode(c)}
              </option>
            ))}
          </select>
        )}
      </Field>
      <ActionError error={error} />
      <Button type="submit" danger busy={busy}>
        Cancel the order
      </Button>
    </form>
  );
}

/** Approve or reject, for somebody who may and did not ask for it. */
export function RefundDecision({ refund: r, merchantID, about }: { refund: Refund; merchantID: string; about: string }) {
  const { me, can } = useSession();
  const [refusing, setRefusing] = useState(false);
  const [why, setWhy] = useState("");
  const [tried, setTried] = useState(false);
  const act = useAction((a: { action: "approve" } | { action: "reject"; reason: string }) => api(`refunds/${r.id}/${a.action}`, { method: "POST", ...(a.action === "reject" ? { body: { reason: a.reason } } : {}) }), {
    done: () => setRefusing(false),
    said: "Decided",
  });
  if (r.requested_by === me.principal.id) {
    return <p className="quiet">You asked for this, so somebody else has to approve it.</p>;
  }
  if (!can(APPROVERS, merchantID)) {
    return null;
  }
  return refusing ? (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (why.trim().length < 3) {
          showMissing(e.currentTarget, () => setTried(true));
        } else if (!act.isPending) {
          act.mutate({ action: "reject", reason: why.trim() });
        }
      }}
    >
      <Field label="Why it is rejected" hint="Kept with the order." error={tried && why.trim().length < 3 ? "Say why, in a few words." : undefined}>
        {(f) => <textarea {...f} rows={2} maxLength={500} value={why} onChange={(e) => setWhy(e.target.value)} autoFocus />}
      </Field>
      <ActionError error={act.error} />
      <div className="actions">
        <Button type="submit" danger busy={act.isPending}>
          Reject
        </Button>
        <Button onClick={() => setRefusing(false)}>Cancel</Button>
      </div>
    </form>
  ) : (
    <>
      <ActionError error={act.error} />
      <div className="actions">
        <Button primary busy={act.isPending} onClick={() => act.mutate({ action: "approve" })}>
          Approve<span className="sr"> the refund for {about}</span>
        </Button>
        {/* The database refuses it too: a cancelled order's money has to go back. */}
        {r.source !== "cancellation" && (
          <Button onClick={() => setRefusing(true)}>
            Reject…<span className="sr"> the refund for {about}</span>
          </Button>
        )}
      </div>
    </>
  );
}
