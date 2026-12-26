import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router";
import { useSaid } from "../announce.js";
import { api, query } from "../api.js";
import { every } from "../cache.js";
import { useAccounts, useMerchant } from "../merchant.js";
import { RecordName } from "../records.js";
import { useSession, WORKERS } from "../session.js";
import type { Item, Run } from "../types.js";
import { ActionError, Amount, Button, Dialog, Empty, ErrorNote, Loading, rowKeys, Tag, Time, useAction, useTitle } from "../ui.js";
import { DecompositionStatus, useDecompositions, Waterfall, Why } from "../why.js";
import { outcome, OUTCOMES, plain, recordKind } from "../words.js";
import { running, runTone } from "./runs.js";

const COUNT: Record<string, keyof NonNullable<Run["counts"]>> = { unmatched: "Unmatched", matched_with_variance: "Variance", proposed: "Proposed", duplicate: "Duplicate", excluded: "Excluded", matched: "Matched" };

export function RunPage() {
  const { id = "" } = useParams();
  const merchant = useMerchant();
  const { can } = useSession();
  const [params, setParams] = useSearchParams();
  const tab = params.get("show") ?? "unmatched";
  const record = params.get("record");
  useTitle("Run");
  const q = useQuery({
    queryKey: ["run", id],
    queryFn: ({ signal }) => api<Run>(`runs/${id}`, { signal }),
    refetchInterval: every<Run>((d) => (running(d) ? 2_000 : false)),
  });
  const cancel = useAction(() => api(`runs/${id}/cancel`, { method: "POST", body: {} }));
  const r = q.data;
  useSaid(r === undefined ? undefined : `Run ${plain(r.status).toLowerCase()}`);
  const show = (next: Record<string, string>) => setParams(next, { replace: true });
  return (
    <main>
      <p>
        <Link to={`/m/${merchant.id}/reconciliation`}>← Reconciliation</Link>
      </p>
      {q.isPending && <Loading what="the run" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {r !== undefined && (
        <>
          <header className="page-head">
            <h1>
              Run of <Time at={r.requested_at} zone={merchant.timezone} />
            </h1>
            <p className="meta">
              <Tag tone={runTone(r.status)}>{plain(r.status)}</Tag>
              <span>
                {r.input_snapshots === 1 ? "1 new file" : `${r.input_snapshots} new files`}, engine {r.engine_version}
              </span>
            </p>
          </header>
          {running(r) && (
            <div className="note">
              <p>Comparing. The results appear here all at once when it is done.</p>
              {can(WORKERS, merchant.id) && (
                <Button busy={cancel.isPending} onClick={() => cancel.mutate(undefined)}>
                  Cancel the run
                </Button>
              )}
            </div>
          )}
          <ActionError error={cancel.error} />
          {r.failure_code !== null && r.failure_code !== "" && <p className="note note-bad">It failed: {plain(r.failure_code).toLowerCase()}. Nothing was changed by it.</p>}
          {r.counts !== undefined && r.status === "completed" && (
            <>
              <nav className="counts" aria-label="Results">
                {OUTCOMES.map((o) => (
                  <button key={o} type="button" aria-pressed={tab === o} onClick={() => show({ show: o })}>
                    <span className="count">{r.counts?.[COUNT[o] as keyof NonNullable<Run["counts"]>]}</span>
                    {outcome(o)}
                  </button>
                ))}
                <button type="button" aria-pressed={tab === "payouts"} onClick={() => show({ show: "payouts" })}>
                  <span className="count" aria-hidden="true">
                    Σ
                  </span>
                  Payouts
                </button>
              </nav>
              {tab === "payouts" ? <Payouts runID={id} /> : <Items key={tab} runID={id} outcome={tab} onOpen={(rec) => show({ show: tab, record: rec })} />}
              <p className="quiet">
                Fingerprint of the result: <code>{r.result_hash?.slice(0, 16)}</code>. Repeating the run on the same data and rules gives the same one.
              </p>
            </>
          )}
          {record !== null && <WhyDialog runID={id} recordID={record} onClose={() => show({ show: tab })} />}
        </>
      )}
    </main>
  );
}

function WhyDialog({ runID, recordID, onClose }: { runID: string; recordID: string; onClose: () => void }) {
  const merchant = useMerchant();
  const { accountName } = useAccounts(merchant.id);
  return (
    <Dialog title="Why" onClose={onClose}>
      <Why runID={runID} recordID={recordID} zone={merchant.timezone} accountName={accountName} />
    </Dialog>
  );
}

function Items({ runID, outcome: o, onOpen }: { runID: string; outcome: string; onOpen: (recordID: string) => void }) {
  const merchant = useMerchant();
  const { accountName } = useAccounts(merchant.id);
  const q = useInfiniteQuery({
    queryKey: ["items", runID, o],
    queryFn: ({ pageParam, signal }) => api<{ items: Item[]; next_after: string }>(`runs/${runID}/items${query({ outcome: o, limit: 50, after: pageParam })}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (last) => (last.next_after === "" ? undefined : last.next_after),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const count = q.data?.pages.reduce((n, p) => n + p.items.length, 0);
  useSaid(count === undefined ? undefined : `${count} shown`);
  if (q.isPending) {
    return <Loading what="records" />;
  }
  if (q.data === undefined) {
    return <ErrorNote error={q.error} onRetry={() => void q.refetch()} />;
  }
  const items = q.data.pages.flatMap((p) => p.items);
  if (items.length === 0) {
    return <Empty title={o === "unmatched" ? "Every record was matched." : "None in this run."} />;
  }
  return (
    <>
      <div className="table-wrap" tabIndex={0} role="region" aria-label={outcome(o)} onKeyDown={rowKeys}>
        <table>
          <thead>
            <tr>
              <th scope="col">Record</th>
              <th scope="col">Account</th>
              <th scope="col" className="num">
                Amount
              </th>
              <th scope="col" className="num">
                Difference
              </th>
              <th scope="col" className="num">
                Age
              </th>
              <th scope="col">Rule</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.record_id}>
                <td>
                  <button type="button" className="link" data-row onClick={() => onOpen(i.record_id)}>
                    <RecordName id={i.record_id} revision={i.revision} />
                  </button>{" "}
                  <span className="quiet">{recordKind(i.kind)}</span>
                </td>
                <td>{accountName(i.account_id) ?? "–"}</td>
                <td className="num">
                  <Amount minor={i.amount_minor} currency={i.currency} />
                </td>
                <td className="num">{i.variance_minor === "0" ? "–" : <Amount minor={i.variance_minor} currency={i.currency} code={false} />}</td>
                <td className="num">{i.age_days} d</td>
                <td>{i.rule_key === undefined || i.rule_key === "" ? "–" : <code>{i.rule_key}</code>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {q.error !== null && <ErrorNote error={q.error} />}
      {q.hasNextPage && (
        <p className="table-foot">
          <Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            Show more
          </Button>
        </p>
      )}
    </>
  );
}

function Payouts({ runID }: { runID: string }) {
  const q = useDecompositions(runID);
  if (q.isPending) {
    return <Loading what="payouts" />;
  }
  if (q.error !== null) {
    return <ErrorNote error={q.error} onRetry={() => void q.refetch()} />;
  }
  const order = { residual: 0, awaiting_deposit: 1, balanced: 2 };
  const all = [...q.data.payout_decompositions].sort((a, b) => order[a.status] - order[b.status]);
  if (all.length === 0) {
    return <Empty title="This run saw no payouts." />;
  }
  return (
    <div className="payouts">
      {all.map((d) => (
        <details key={d.payout_id} open={d.status !== "balanced"}>
          <summary>
            <span className="record-ref">
              <RecordName id={d.payout_id} />
            </span>{" "}
            <Amount minor={-BigInt(d.payout_amount_minor)} currency={d.currency} /> <DecompositionStatus status={d.status} />
          </summary>
          <Waterfall d={d} />
        </details>
      ))}
    </div>
  );
}
