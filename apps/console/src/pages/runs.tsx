import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Link } from "react-router";
import { useSaid } from "../announce.js";
import { api } from "../api.js";
import { every } from "../cache.js";
import { useMerchant } from "../merchant.js";
import { useMembers, useSession, WORKERS } from "../session.js";
import type { Run, Scope } from "../types.js";
import { ActionError, Button, Empty, ErrorNote, Loading, Tag, Time, useAction, useTitle } from "../ui.js";
import { plain } from "../words.js";

export const runTone = (s: Run["status"]) => ({ completed: "good", failed: "bad", running: "info", queued: "info", cancelled: undefined, superseded: undefined })[s] as "good" | "bad" | "info" | undefined;
export const running = (r: Run | undefined): boolean => r?.status === "queued" || r?.status === "running";

export function Runs() {
  const merchant = useMerchant();
  useTitle("Reconciliation");
  const q = useQuery({ queryKey: ["scopes", merchant.id], queryFn: ({ signal }) => api<{ scopes: Scope[] }>(`scopes?merchant_id=${merchant.id}`, { signal }), refetchInterval: every(30_000) });
  const scopes = q.data?.scopes ?? [];
  const runs = useQueries({
    queries: scopes.map((s) => ({
      queryKey: ["runs", s.id],
      queryFn: ({ signal }: { signal: AbortSignal }) => api<{ runs: Run[] }>(`scopes/${s.id}/runs?limit=20`, { signal }),
      refetchInterval: every<{ runs: Run[] }>((d) => (d.runs.some(running) ? 2_000 : 30_000)),
    })),
  });
  // A run that ends becomes the scope's latest.
  const busy = runs.some((r) => r.data?.runs.some(running));
  const { refetch } = q;
  const was = useRef(busy);
  useEffect(() => {
    if (was.current && !busy) {
      void refetch();
    }
    was.current = busy;
  }, [busy, refetch]);
  return (
    <main>
      <div className="page-head">
        <h1>Reconciliation</h1>
        <p className="quiet">Each run compares what is new with everything still open. One starts by itself when new files arrive.</p>
      </div>
      {q.isPending && <Loading what="reconciliations" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined && scopes.length === 0 && (
        <Empty title="Nothing is reconciled yet.">
          <p>An admin sets up which accounts are compared with each other, and by which rules.</p>
        </Empty>
      )}
      {scopes.map((s, i) => {
        const r = runs[i];
        return <ScopeRuns key={s.id} scope={s} runs={r?.data?.runs} error={r?.error ?? null} retry={() => void r?.refetch()} />;
      })}
    </main>
  );
}

function ScopeRuns({ scope, runs, error, retry }: { scope: Scope; runs: Run[] | undefined; error: Error | null; retry: () => void }) {
  const merchant = useMerchant();
  const { can } = useSession();
  const { name } = useMembers(merchant.id);
  const start = useAction(() => api(`scopes/${scope.id}/runs`, { method: "POST", body: {} }));
  const last = runs?.[0];
  useSaid(last === undefined ? undefined : `${scope.name}: run ${plain(last.status).toLowerCase()}`, `${last?.id} ${last?.status}`);
  return (
    <section aria-labelledby={scope.id}>
      <div className="section-head">
        <h2 id={scope.id}>{scope.name}</h2>
        {can(WORKERS, merchant.id) && scope.active_rule_set_version_id !== null && (
          <Button aria-label={`${runs?.some(running) === true ? "Running…" : "Run now"} ${scope.name}`} busy={start.isPending || runs?.some(running) === true} onClick={() => start.mutate(undefined)}>
            {runs?.some(running) === true ? "Running…" : "Run now"}
          </Button>
        )}
      </div>
      <ActionError error={start.error} />
      {scope.active_rule_set_version_id === null && <p className="note note-warn">No rule set is active, so nothing runs yet.</p>}
      {error !== null && <ErrorNote error={error} onRetry={retry} />}
      {runs === undefined && error === null && <Loading what="runs" />}
      {runs?.length === 0 && <Empty title="No runs yet." />}
      {runs !== undefined && runs.length > 0 && (
        <div className="table-wrap" tabIndex={0} role="region" aria-label={`Runs of ${scope.name}`}>
          <table>
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">
                  Records
                </th>
                <th scope="col" className="num">
                  Matched
                </th>
                <th scope="col" className="num">
                  To look at
                </th>
                <th scope="col">Started by</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link to={`/m/${merchant.id}/runs/${r.id}`}>
                      <Time at={r.requested_at} zone={merchant.timezone} />
                    </Link>
                    {r.id === scope.head_run_id && (
                      <>
                        {" "}
                        <Tag>latest</Tag>
                      </>
                    )}
                  </td>
                  <td>
                    <Tag tone={runTone(r.status)}>{plain(r.status)}</Tag>
                  </td>
                  <td className="num">{r.counts?.Items ?? "–"}</td>
                  <td className="num">{r.counts === undefined ? "–" : r.counts.Matched + r.counts.Variance}</td>
                  <td className="num">{r.counts === undefined ? "–" : r.counts.Unmatched + r.counts.Proposed + r.counts.Duplicate}</td>
                  <td>{r.requested_by.startsWith("user:") ? name(r.requested_by) : <span className="quiet">New data</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
