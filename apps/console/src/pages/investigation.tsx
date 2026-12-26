// The AI investigation of an exception. It reads and suggests; whatever it says is shown as its words,
// never as a fact of the console's, and a suggestion becomes a decision only when a person proposes it.
import { useQuery } from "@tanstack/react-query";
import { useSaid } from "../announce.js";
import { api, Problem, query } from "../api.js";
import { every } from "../cache.js";
import type { Exception } from "../types.js";
import { ActionError, Button, ErrorNote, Tag, Time, useAction, useIdempotencyKey } from "../ui.js";
import { kindLabel, plain } from "../words.js";
import type { Draft } from "./propose.js";

interface Summary {
  id: string;
  status: string;
  created_at: string;
}
interface Investigation {
  investigation: {
    id: string;
    status: string;
    model: string | null;
    failure_code: string | null;
    created_at: string;
    /** Texts come with the template they were filled in from; people read the text. */
    answer: { summary: { text: string }; hypotheses: { cause: string; explanation: { text: string }; confidence: string }[] } | null;
  };
  tool_calls: { seq: number; tool: string; error_code: string | null }[];
  missing_evidence: unknown[];
  suggested_actions: { id: string; kind: string; parameters: { parameters?: { record_ids?: string[] } }; rationale: string; status: string }[];
}

const busy = (s: string | undefined) => s === "queued" || s === "running";

export function Investigations({ exception: e, zone, onUse }: { exception: Exception; zone: string; onUse: ((d: Draft) => void) | undefined }) {
  const list = useQuery({
    queryKey: ["investigations", e.id],
    queryFn: ({ signal }) => api<{ items: Summary[] }>(`investigations${query({ exception_id: e.id })}`, { signal }),
    staleTime: 30_000,
  });
  const keyFor = useIdempotencyKey();
  const latest = list.data?.items[0];
  const start = useAction((body: { exception_id: string }) => api("investigations", { method: "POST", body, idempotencyKey: keyFor([body, latest?.id]) }));
  const one = useQuery({
    queryKey: ["investigation", latest?.id],
    queryFn: ({ signal }) => api<Investigation>(`investigations/${latest?.id}`, { signal }),
    enabled: latest !== undefined,
    refetchInterval: every<Investigation>((d) => (busy(d.investigation.status) ? 2_000 : false)),
  });
  const status = one.data?.investigation.status;
  useSaid(
    status === undefined ? (list.data?.items.length === 0 ? "Not investigated" : undefined) : busy(status) ? "Investigating" : status === "completed" ? "The investigation is ready" : "The investigation did not finish",
    `${latest?.id} ${status}`,
  );
  // Many installations have no AI: then there is nothing here, not an error.
  if (list.error instanceof Problem && list.error.code === "not_configured") {
    return null;
  }
  const v = one.data?.investigation;
  const running = busy(v?.status ?? latest?.status);
  const closed = e.status === "resolved" || e.status === "dismissed";
  return (
    <section aria-labelledby="ai">
      <h2 id="ai">AI investigation</h2>
      {list.error !== null && <ErrorNote error={list.error} onRetry={() => void list.refetch()} />}
      {list.data !== undefined && latest === undefined && <p>It reads the records and the run, and suggests what may have happened. It decides nothing.</p>}
      {one.error !== null && <ErrorNote error={one.error} onRetry={() => void one.refetch()} />}
      {running && one.error === null && <p>Investigating…</p>}
      {v?.failure_code !== undefined && v.failure_code !== null && <p className="note note-warn">It did not finish: {plain(v.failure_code).toLowerCase()}.</p>}
      {v?.answer !== undefined && v.answer !== null && one.data !== undefined && (
        <div className="ai-answer">
          <p className="written">{v.answer.summary.text}</p>
          <ul>
            {v.answer.hypotheses.map((h, i) => (
              <li key={i}>
                <strong>{plain(h.cause)}</strong> <Tag>{h.confidence} confidence</Tag>
                <p className="written">{h.explanation.text}</p>
              </li>
            ))}
          </ul>
          {one.data.suggested_actions
            .filter((s) => s.status === "inert")
            .map((s) => (
              <div className="suggestion" key={s.id}>
                <p>
                  Suggests: <strong>{kindLabel(s.kind)}</strong>
                </p>
                <p className="written">{s.rationale}</p>
                {onUse !== undefined && (
                  <Button onClick={() => onUse({ key: crypto.randomUUID(), kind: s.kind, recordIDs: s.parameters.parameters?.record_ids ?? [], investigationID: v.id })}>Start from this</Button>
                )}
              </div>
            ))}
          <p className="quiet">
            Written by {v.model ?? "a model"} from {one.data.tool_calls.length} look-ups, <Time at={v.created_at} zone={zone} />. It can be wrong.
            {one.data.missing_evidence.length > 0 && ` It could not see everything it asked for (${one.data.missing_evidence.length}).`}
          </p>
        </div>
      )}
      <ActionError error={start.error} />
      {list.data !== undefined && !running && !closed && (
        <Button busy={start.isPending} onClick={() => start.mutate({ exception_id: e.id })}>
          {latest === undefined ? "Investigate" : "Investigate again"}
        </Button>
      )}
    </section>
  );
}
