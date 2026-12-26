// Why a run decided as it did: the record, what it was compared with, and the check that failed.
import { useQuery } from "@tanstack/react-query";
import { api, Problem } from "./api.js";
import { absolute } from "./money.js";
import { RecordCard } from "./records.js";
import type { Candidate, Decomposition, Explanation } from "./types.js";
import { Amount, ErrorNote, Loading, Tag } from "./ui.js";
import { component, failedCheck, plain, reason } from "./words.js";

export function useExplanation(runID: string, recordID: string) {
  return useQuery({
    queryKey: ["why", runID, recordID],
    queryFn: ({ signal }) => api<Explanation>(`runs/${runID}/items/${recordID}`, { signal }),
    staleTime: Number.POSITIVE_INFINITY, // a completed run never changes
  });
}

const gap = (hours: number): string => (hours === 0 ? "less than an hour between them" : hours < 48 ? `${hours} hours between them` : `${Math.floor(hours / 24)} days between them`);

export function Why({ runID, recordID, revision, zone, accountName }: { runID: string; recordID: string; revision?: number | undefined; zone: string; accountName: (id: string) => string | undefined }) {
  const q = useExplanation(runID, recordID);
  if (q.isPending) {
    return <Loading what="the comparison" />;
  }
  if (q.error !== null) {
    return q.error instanceof Problem && q.error.status === 404 ? (
      <p className="note">The run that found this no longer lists the record.</p>
    ) : (
      <ErrorNote error={q.error} onRetry={() => void q.refetch()} />
    );
  }
  const { item, trace, group, compared } = q.data;
  const detail = trace?.detail ?? {};
  const candidates = new Map((detail.candidates ?? []).map((c) => [c.record_id, c]));
  const variance = group?.variance_minor ?? "0";
  return (
    <section className="why" aria-label="Why">
      <p className="why-reason">{trace === undefined ? "This run kept no explanation for the record." : reason(trace.reason)}</p>
      {trace?.rule_key !== undefined && trace.rule_key !== "" && (
        <p className="quiet">
          Rule: <code>{trace.rule_key}</code>
        </p>
      )}
      {detail.note !== undefined && <p>{plain(detail.note)}.</p>}
      {group !== undefined && variance !== "0" && (
        <p>
          Matched with a difference of <Amount minor={variance} currency={group.currency} />.
        </p>
      )}
      {detail.tender !== undefined && (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="The order and the provider">
          <table className="compact">
            <thead>
              <tr>
                <th />
                <th scope="col" className="num">
                  The order says
                </th>
                <th scope="col" className="num">
                  The provider reports
                </th>
              </tr>
            </thead>
            <tbody>
              {(["captured", "refunded"] as const).map((k) => {
                const t = detail.tender as NonNullable<typeof detail.tender>;
                const [order, provider] = k === "captured" ? [t.captured_minor, t.captures_seen_minor] : [t.refunded_minor, t.refunds_seen_minor];
                return (
                  <tr key={k} className={order === provider ? undefined : "differs"}>
                    <th scope="row">{plain(k)}</th>
                    <td className="num">
                      <Amount minor={order} currency={item.currency} />
                    </td>
                    <td className="num">
                      <Amount minor={provider} currency={item.currency} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="versus">
        <RecordCard id={item.record_id} revision={revision ?? item.revision} zone={zone} account={accountName(item.account_id)} />
        {compared.length > 0 && (
          <ul className="against">
            {compared.map((c) => (
              <li key={c.record_id}>
                <Verdict candidate={candidates.get(c.record_id)} currency={item.currency} matched={group !== undefined} />
                <RecordCard id={c.record_id} revision={c.revision} zone={zone} account={accountName(c.account_id)} />
              </li>
            ))}
          </ul>
        )}
      </div>
      {q.data.counterpart_count > compared.length && <p className="quiet">Matched with {q.data.counterpart_count} records; the first {compared.length} are shown.</p>}
    </section>
  );
}

function Verdict({ candidate: c, currency, matched }: { candidate: Candidate | undefined; currency: string; matched: boolean }) {
  if (c === undefined) {
    return <p className="verdict">{matched ? "Matched with" : "Compared with"}</p>;
  }
  return (
    <p className={`verdict${c.failed === undefined || c.failed === "" ? "" : " verdict-bad"}`}>
      <strong>{c.failed === undefined || c.failed === "" ? "Fits, but another record fits better" : failedCheck(c.failed)}</strong>
      <span>
        {c.amount_gap_minor !== undefined && (
          <>
            <Amount minor={absolute(c.amount_gap_minor)} currency={currency} /> difference,{" "}
          </>
        )}
        {gap(c.date_gap_hours)}
      </span>
    </p>
  );
}

export function useDecompositions(runID: string, enabled = true) {
  return useQuery({
    queryKey: ["payouts", runID],
    queryFn: ({ signal }) => api<{ payout_decompositions: Decomposition[] }>(`runs/${runID}/payout-decompositions`, { signal }),
    staleTime: Number.POSITIVE_INFINITY,
    enabled,
  });
}

const STATUS = { balanced: ["good", "Adds up"], residual: ["bad", "Does not add up"], awaiting_deposit: ["warn", "Not in the bank yet"] } as const;
export const DecompositionStatus = ({ status }: { status: Decomposition["status"] }) => <Tag tone={STATUS[status][0]}>{STATUS[status][1]}</Tag>;

/** From the payments collected down to the amount paid out, one bar per step on one scale. */
export function Waterfall({ d }: { d: Decomposition }) {
  let running = 0n;
  const steps = d.components.map((c) => {
    const from = running;
    running += BigInt(c.amount_minor);
    return { label: component(c.component), count: c.record_count, amount: BigInt(c.amount_minor), from, to: running, total: false };
  });
  const paid = -BigInt(d.payout_amount_minor); // the payout leaves the provider's account
  const residual = BigInt(d.residual_minor);
  const rows = [
    ...steps,
    { label: "Should have been paid out", count: 0, amount: running, from: 0n, to: running, total: true },
    { label: "Was paid out", count: 0, amount: paid, from: 0n, to: paid, total: true },
  ];
  const ends = rows.flatMap((r) => [r.from, r.to]);
  const low = ends.reduce((a, b) => (b < a ? b : a), 0n);
  const high = ends.reduce((a, b) => (b > a ? b : a), 1n);
  // Positions only: the numbers beside the bars are the exact ones.
  const at = (v: bigint) => Number(((v - low) * 10_000n) / (high - low)) / 100;
  return (
    <div className="waterfall" tabIndex={0} role="region" aria-label="How the payout was made up">
      <table>
        <caption className="sr">How the payout was made up</caption>
        <tbody>
          {rows.map((r) => {
            const [a, b] = r.from < r.to ? [at(r.from), at(r.to)] : [at(r.to), at(r.from)];
            return (
              <tr key={r.label} className={r.total ? "total" : undefined}>
                <th scope="row">
                  {r.label} {r.count > 0 && <span className="quiet">
                      {r.count}
                      <span className="sr"> {r.count === 1 ? "record" : "records"}</span>
                    </span>}
                </th>
                <td className="bar" aria-hidden="true">
                  <svg viewBox="0 0 100 10" preserveAspectRatio="none">
                    <rect className={r.total ? "bar-total" : r.amount < 0n ? "bar-out" : "bar-in"} x={a} width={Math.max(b - a, 0.4)} y="0" height="10" />
                  </svg>
                </td>
                <td className="num">
                  <Amount minor={r.amount} currency={d.currency} code={false} />
                </td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr className={residual === 0n ? undefined : "differs"}>
            <th scope="row">Difference</th>
            <td />
            <td className="num">
              <Amount minor={residual} currency={d.currency} />
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
