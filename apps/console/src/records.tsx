// Records as people know them: an order by its number, a bank line by what the statement says.
import { useQuery } from "@tanstack/react-query";
import { api, query } from "./api.js";
import { Amount, Time } from "./ui.js";
import type { LedgerRecord, RecordView } from "./types.js";
import { plain, recordKind } from "./words.js";

export function useRecord(id: string, revision?: number) {
  return useQuery({
    queryKey: ["record", id, revision ?? null],
    queryFn: ({ signal }) => api<RecordView>(`records/${id}${query({ revision })}`, { signal }),
    staleTime: 60_000,
  });
}

/** The name on a record: its own number, or for one without (identified by its content) its description. */
export function recordName(r: Pick<LedgerRecord, "external_id" | "identity" | "bank_statement_line">): string {
  return r.identity === "synthetic" ? (r.bank_statement_line?.description ?? "No number") : r.external_id;
}
/** The same from a subject, which carries the number only. */
export const subjectName = (externalID: string): string => (externalID.startsWith("syn_") ? "" : externalID);

export function RecordName({ id, revision, fallback }: { id: string; revision?: number | undefined; fallback?: string }) {
  const q = useRecord(id, revision);
  return <>{q.data === undefined ? (fallback ?? (q.isError ? `Record ${id.slice(-8)}` : "…")) : recordName(q.data.record)}</>;
}

type Row = [string, React.ReactNode];

export function recordRows(r: LedgerRecord, zone: string | undefined): Row[] {
  const rows: (Row | undefined)[] = [];
  const text = (label: string, v: string | undefined): Row | undefined => (v === undefined || v === "" ? undefined : [label, v]);
  const day = (label: string, v: string | undefined): Row | undefined => (v === undefined ? undefined : [label, <Time key={label} at={v} zone={zone} />]);
  const money = (label: string, v: string): Row => [label, <Amount key={label} minor={v} currency={r.currency} />];
  if (r.order !== undefined) {
    const o = r.order;
    rows.push(money("Amount", o.amount_minor), day("Ordered", o.ordered_at), text("Status at the shop", plain(o.merchant_status)), text("Payment reference", o.payment_reference));
  }
  if (r.provider_transaction !== undefined) {
    const t = r.provider_transaction;
    rows.push(
      money("Amount", t.amount_minor),
      day("Happened", t.occurred_at),
      text("Kind", plain(t.kind)),
      money("Fee", t.fee_minor),
      money("Net", t.net_minor),
      text("Order reference", t.order_reference),
      text("Payout", t.payout_external_id),
      day("Settles", t.settlement_date),
      text("Payment reference", t.payment_reference),
      text("Description", t.description),
    );
  }
  if (r.payout !== undefined) {
    const p = r.payout;
    rows.push(money("Amount", p.amount_minor), day("Sent", p.initiated_at), text("Status at the provider", plain(p.status)), day("Arrives", p.arrival_date), text("Transactions, says the provider", p.reported_member_count?.toString()));
  }
  if (r.bank_statement_line !== undefined) {
    const b = r.bank_statement_line;
    rows.push(money("Amount", b.amount_minor), day("Booked", b.booked_date), text("Description", b.description), text("From or to", b.counterparty_name), text("Bank reference", b.bank_reference));
  }
  return rows.filter((x): x is Row => x !== undefined);
}

export function RecordCard({ id, revision, zone, heading, account }: { id: string; revision?: number | undefined; zone: string | undefined; heading?: string; account?: string | undefined }) {
  const q = useRecord(id, revision);
  if (q.data === undefined) {
    return (
      <div className="record">
        <p className="quiet">{q.isPending ? "Loading the record…" : "This record could not be read."}</p>
      </div>
    );
  }
  const { record: r, current_revision: current } = q.data;
  return (
    <article className="record">
      <p className="record-kind">{heading ?? recordKind(r.kind)}</p>
      <h3>{recordName(r)}</h3>
      {account !== undefined && <p className="quiet">{account}</p>}
      <dl>
        {recordRows(r, zone).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {current > r.revision && (
        <p className="note note-warn">
          This is version {r.revision}. The source has sent version {current} since.
        </p>
      )}
    </article>
  );
}
