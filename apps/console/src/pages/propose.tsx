import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, query } from "../api.js";
import { addDays, dayIn, endOfDay } from "../dates.js";
import { absolute } from "../money.js";
import { RecordName } from "../records.js";
import type { Exception, Item } from "../types.js";
import { ActionError, Amount, Button, ErrorNote, Field, showMissing } from "../ui.js";
import { useExplanation } from "../why.js";
import { COUNTERPART, KINDS, kindsFor, plain, recordKind } from "../words.js";

/** What the AI investigation suggested, when somebody starts from that. */
export interface Draft {
  key: string;
  kind: string;
  recordIDs: string[];
  investigationID: string;
}

/** The page keeps what outlives this form: the note, and how sending went. Somebody else's decision can close the form at any time. */
interface Props {
  exception: Exception;
  draft: Draft | undefined;
  zone: string;
  note: string;
  setNote: (v: string) => void;
  send: { mutate: (body: Record<string, unknown>) => void; reset: () => void; isPending: boolean; error: Error | null };
}

export function Propose({ exception: e, draft, zone, note, setNote, send }: Props) {
  const kinds = kindsFor(e.type, e.finding_reason);
  const [kind, setKind] = useState(draft?.kind ?? kinds[0] ?? "");
  const [reasonCode, setReason] = useState("");
  const [reference, setReference] = useState("");
  const [until, setUntil] = useState(() => addDays(dayIn(zone), 3));
  const [days, setDays] = useState("90");
  const own = e.subjects.map((s) => s.id);
  const [others, setOthers] = useState<string[]>(() => (draft?.recordIDs ?? []).filter((id) => !own.includes(id)));
  const [tried, setTried] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // It was filled in from a button elsewhere on the page: go to where that ended up.
  useEffect(() => {
    if (draft !== undefined) {
      heading.current?.focus();
    }
  }, [draft]);
  // A suggestion for one kind of decision does not stand behind another.
  const from = draft?.kind === kind ? draft : undefined;
  const k = KINDS[kind];
  const options = draft !== undefined && !kinds.includes(draft.kind) ? [draft.kind, ...kinds] : kinds;
  const records = k?.records === true ? [...own, ...others] : [];

  const missing = {
    reason: reasonCode === "" ? "Choose a reason." : undefined,
    note: k?.note === true && note.trim().length < 10 ? "Explain it in at least 10 characters." : undefined,
    reference: kind === "mark_resolved_externally" && reference.trim() === "" ? "Say where it was settled." : undefined,
    until: kind === "expected_later" && !/^\d{4}-\d{2}-\d{2}$/.test(until) ? "Choose a date." : undefined,
    days: kind === "dismiss_false_positive" && !/^([1-9]\d?|[12]\d\d|3[0-5]\d|36[0-5])$/.test(days) ? "1 to 365 days." : undefined,
    records: k?.records === true && records.length < 2 ? "Choose the record it belongs with." : kind === "unmatch" && records.length !== 2 ? "Undoing a match is about exactly two records." : undefined,
  };
  const shown = (v: string | undefined) => (tried ? v : undefined);

  const submit = () => {
    if (send.isPending) {
      return;
    }
    if (Object.values(missing).some((m) => m !== undefined)) {
      showMissing(form.current as HTMLFormElement, () => setTried(true));
      return;
    }
    send.mutate({
      version: e.version,
      kind,
      reason_code: reasonCode,
      ...(note.trim() === "" ? {} : { note: note.trim() }),
      evidence: [
        { kind: "run", id: e.last_run_id },
        ...e.subjects.slice(0, 10).map((s) => ({ kind: "record", id: s.id })),
        ...(from === undefined ? [] : [{ kind: "investigation", id: from.investigationID }]),
      ],
      parameters: {
        ...(k?.records === true ? { record_ids: records } : {}),
        ...(kind === "mark_resolved_externally" ? { external_reference: reference.trim() } : {}),
        ...(kind === "expected_later" ? { until: endOfDay(until, zone) } : {}),
        ...(kind === "dismiss_false_positive" ? { suppress_days: Number(days) } : {}),
      },
      ...(from === undefined ? {} : { suggested_by: `ai:${from.investigationID}` }),
    });
  };

  return (
    <section aria-labelledby="propose">
      <h2 id="propose" ref={heading} tabIndex={-1}>
        Decide
      </h2>
      {from !== undefined && <p className="note">Filled in from the AI investigation. Check it: the decision is yours.</p>}
      <form
        ref={form}
        noValidate
        onSubmit={(ev) => {
          ev.preventDefault();
          submit();
        }}
      >
        <Field label="What to do" hint={k?.effect}>
          {(f) => (
            <select {...f} value={kind} onChange={(ev) => { setKind(ev.target.value); setReason(""); setTried(false); send.reset(); }}>
              {options.map((x) => (
                <option key={x} value={x}>
                  {KINDS[x]?.label ?? plain(x)}
                </option>
              ))}
            </select>
          )}
        </Field>
        {k?.records === true && <Counterparts exception={e} chosen={others} onChange={setOthers} error={shown(missing.records)} />}
        <Field label="Reason" error={shown(missing.reason)}>
          {(f) => (
            <select {...f} value={reasonCode} onChange={(ev) => setReason(ev.target.value)}>
              <option value="">Choose…</option>
              {k?.reasons.map((r) => (
                <option key={r} value={r}>
                  {plain(r)}
                </option>
              ))}
            </select>
          )}
        </Field>
        {kind === "mark_resolved_externally" && (
          <Field label="Reference" hint="For example the journal entry or the provider's ticket." error={shown(missing.reference)}>
            {(f) => <input {...f} maxLength={200} value={reference} onChange={(ev) => setReference(ev.target.value)} />}
          </Field>
        )}
        {kind === "expected_later" && (
          <Field label="Expected by" hint="At most 90 days ahead." error={shown(missing.until)}>
            {(f) => <input {...f} type="date" min={dayIn(zone)} max={addDays(dayIn(zone), 89)} value={until} onChange={(ev) => setUntil(ev.target.value)} />}
          </Field>
        )}
        {kind === "dismiss_false_positive" && (
          <Field label="Keep quiet for (days)" error={shown(missing.days)}>
            {(f) => <input {...f} inputMode="numeric" value={days} onChange={(ev) => setDays(ev.target.value)} />}
          </Field>
        )}
        <Field label={k?.note === true ? "Note" : "Note (optional)"} hint="Kept for good with the decision." error={shown(missing.note)}>
          {(f) => <textarea {...f} rows={3} maxLength={2000} value={note} onChange={(ev) => setNote(ev.target.value)} />}
        </Field>
        <ActionError error={send.error} />
        <Button type="submit" primary busy={send.isPending}>
          Propose
        </Button>
        <p className="hint">It takes effect at once, or waits for an approver if the amount or the kind of decision asks for one.</p>
      </form>
    </section>
  );
}

/** The run's open records, up to a number a browser can sort at once. */
async function unmatched(runID: string, signal: AbortSignal): Promise<{ items: Item[]; partial: boolean }> {
  const items: Item[] = [];
  let after = "";
  for (let page = 0; page < 5; page++) {
    const r = await api<{ items: Item[]; next_after: string }>(`runs/${runID}/items${query({ outcome: "unmatched", limit: 1000, after })}`, { signal });
    items.push(...r.items);
    after = r.next_after;
    if (after === "") {
      return { items, partial: false };
    }
  }
  return { items, partial: true };
}

/** Records it could belong with: what the run compared it to, then the open ones nearest in amount. */
function Counterparts({ exception: e, chosen, onChange, error }: { exception: Exception; chosen: string[]; onChange: (ids: string[]) => void; error: string | undefined }) {
  const subject = e.subjects.find((s) => s.related !== true) ?? e.subjects[0];
  const own = new Set(e.subjects.map((s) => s.id));
  const why = useExplanation(e.last_run_id, subject?.id ?? "");
  const open = useQuery({
    queryKey: ["unmatched", e.last_run_id],
    queryFn: ({ signal }) => unmatched(e.last_run_id, signal),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const compared = (why.data?.compared ?? []).filter((c) => !own.has(c.record_id));
  const seen = new Set(compared.map((c) => c.record_id));
  const target = absolute(e.amount.amount_minor);
  const far = (i: Item) => absolute(absolute(i.amount_minor) - target);
  const nearest = (open.data?.items ?? [])
    .filter((i) => !own.has(i.record_id) && !seen.has(i.record_id) && i.currency === e.amount.currency && i.kind === COUNTERPART[subject?.kind ?? ""])
    .sort((a, b) => (far(a) < far(b) ? -1 : far(a) > far(b) ? 1 : 0))
    .slice(0, 6);
  const listed = [...compared, ...nearest];
  const extra = chosen.filter((id) => !listed.some((i) => i.record_id === id));
  const toggle = (id: string, on: boolean) => onChange(on ? [...chosen, id] : chosen.filter((x) => x !== id));
  // Said once for the group, and on the first box, which is where a missing choice sends the focus.
  const first = error === undefined ? {} : { "aria-invalid": true as const, "aria-describedby": "counterparts-error" };
  const failed = why.error ?? open.error;
  return (
    <fieldset className="counterparts" {...(error !== undefined && listed.length + extra.length === 0 ? { "data-missing": true, tabIndex: -1, "aria-describedby": "counterparts-error" } : {})}>
      <legend>Belongs with</legend>
      {failed !== null && <ErrorNote error={failed} onRetry={() => void Promise.all([why.refetch(), open.refetch()])} />}
      {listed.length === 0 && extra.length === 0 && failed === null && <p className="hint">{why.isPending || open.isPending ? "Looking for records…" : "The run has no other open record in this currency."}</p>}
      {listed.map((i, n) => (
        <label key={i.record_id}>
          <input type="checkbox" {...(n === 0 ? first : {})} checked={chosen.includes(i.record_id)} onChange={(ev) => toggle(i.record_id, ev.target.checked)} />
          <span>
            <RecordName id={i.record_id} revision={i.revision} /> <span className="quiet">{recordKind(i.kind)}</span>
          </span>
          <Amount minor={i.amount_minor} currency={i.currency} code={false} />
        </label>
      ))}
      {extra.map((id, n) => (
        <label key={id}>
          <input type="checkbox" {...(listed.length + n === 0 ? first : {})} checked onChange={() => toggle(id, false)} />
          <span>
            <RecordName id={id} />
          </span>
        </label>
      ))}
      {open.data?.partial === true && <p className="hint">Only the first {open.data.items.length} open records of the run were searched.</p>}
      {error !== undefined && (
        <p className="field-error" id="counterparts-error">
          {error}
        </p>
      )}
    </fieldset>
  );
}
