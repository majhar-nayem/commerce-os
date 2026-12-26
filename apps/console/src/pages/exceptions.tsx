import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { useSaid } from "../announce.js";
import { api, query } from "../api.js";
import { every } from "../cache.js";
import { useMerchant } from "../merchant.js";
import { recordKind, EXCEPTION_TYPES, exceptionStatus, exceptionType, OPEN_STATUSES } from "../words.js";
import { RecordName, subjectName } from "../records.js";
import { useMembers, useSession } from "../session.js";
import type { Exception } from "../types.js";
import { Amount, Button, Empty, ErrorNote, Loading, rowKeys, Tag, useTitle } from "../ui.js";

export const severityTone = (s: Exception["severity"]) => ({ low: undefined, medium: "info", high: "warn", critical: "bad" })[s] as "info" | "warn" | "bad" | undefined;
export const statusTone = (s: string) => (s === "pending_approval" ? "warn" : s === "applying" || s === "investigating" ? "info" : s === "resolved" || s === "dismissed" ? "good" : undefined);

export function Exceptions() {
  const merchant = useMerchant();
  const { me } = useSession();
  const { members, name } = useMembers(merchant.id);
  const [params, setParams] = useSearchParams();
  const status = params.get("status") ?? "";
  const type = params.get("type") ?? "";
  const assignee = params.get("assignee") ?? "";
  useTitle("Exceptions");

  const q = useInfiniteQuery({
    queryKey: ["exceptions", merchant.id, status, type, assignee],
    queryFn: ({ pageParam, signal }) => api<{ exceptions: Exception[]; next_cursor: string | null }>(`exceptions${query({ merchant_id: merchant.id, status, type, assignee, limit: 50, cursor: pageParam })}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
    refetchInterval: every(30_000),
  });
  const set = (k: string, v: string) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (v === "") {
          next.delete(k);
        } else {
          next.set(k, v);
        }
        return next;
      },
      { replace: true },
    );
  const rows = q.data?.pages.flatMap((p) => p.exceptions) ?? [];
  useSaid(q.data === undefined || q.isPlaceholderData ? undefined : rows.length === 0 ? "Nothing to show" : `${rows.length} shown`, [status, type, assignee, rows.length].join());
  const filtered = status !== "" || type !== "" || assignee !== "";

  return (
    <main>
      <div className="page-head">
        <h1>Exceptions</h1>
        <p className="quiet">What reconciliation could not settle by itself: the most serious first, then what has been open longest.</p>
      </div>
      <form className="filters" aria-label="Filters" onSubmit={(e) => e.preventDefault()}>
        <label>
          Status
          <select value={status} onChange={(e) => set("status", e.target.value)}>
            <option value="">All open</option>
            {OPEN_STATUSES.map((s) => (
              <option key={s} value={s}>
                {exceptionStatus(s)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Problem
          <select value={type} onChange={(e) => set("type", e.target.value)}>
            <option value="">Any</option>
            {EXCEPTION_TYPES.map((t) => (
              <option key={t} value={t}>
                {exceptionType(t)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Assigned to
          <select value={assignee} onChange={(e) => set("assignee", e.target.value)}>
            <option value="">Anybody</option>
            <option value={me.principal.id}>Me</option>
            {members
              .filter((m) => m.id !== me.principal.id)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.display_name}
                </option>
              ))}
          </select>
        </label>
        {filtered && (
          <Button className="plain" onClick={() => setParams({}, { replace: true })}>
            Clear filters
          </Button>
        )}
      </form>

      {q.isPending && <Loading what="exceptions" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined &&
        (rows.length === 0 ? (
          filtered ? (
            <Empty title="Nothing matches these filters." />
          ) : (
            <Empty title="No open exceptions.">
              <p>Everything the last run looked at agrees, or somebody has settled it.</p>
            </Empty>
          )
        ) : (
          <>
            {/* tabIndex: a table wider than the screen must be scrollable from the keyboard. */}
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Exceptions" onKeyDown={rowKeys}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Problem</th>
                    <th scope="col">Record</th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col" className="num">
                      Age
                    </th>
                    <th scope="col">Severity</th>
                    <th scope="col">Status</th>
                    <th scope="col">Assigned to</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((e) => {
                    const s = e.subjects.find((x) => x.related !== true) ?? e.subjects[0];
                    return (
                      <tr key={e.id}>
                        <td>
                          <Link data-row to={`${e.id}?${params.toString()}`}>
                            {exceptionType(e.type)}
                          </Link>
                        </td>
                        <td>
                          {s === undefined ? (
                            "–"
                          ) : (
                            <>
                              <span className="record-ref">{subjectName(s.external_id) || <RecordName id={s.id} revision={s.revision} />}</span> <span className="quiet">{recordKind(s.kind)}</span>
                            </>
                          )}
                        </td>
                        <td className="num">
                          <Amount minor={e.amount.amount_minor} currency={e.amount.currency} />
                        </td>
                        <td className="num">{e.age_days} d</td>
                        <td>
                          <Tag tone={severityTone(e.severity)}>{e.severity}</Tag>
                        </td>
                        <td>{exceptionStatus(e.status)}</td>
                        <td>{e.assignee_user_id === null ? <span className="quiet">Nobody</span> : name(e.assignee_user_id)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="quiet table-foot">
              {rows.length} shown.{" "}
              {q.hasNextPage && (
                <Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                  Show more
                </Button>
              )}
            </p>
          </>
        ))}
    </main>
  );
}
