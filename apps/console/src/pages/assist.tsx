// Help from ai with a ticket: a summary, a category, a draft. It is shown as its words, next to where its
// figures come from. It changes nothing, and a draft goes out only as a reply that a person sends.
import { useState } from "react";
import { api, Problem } from "../api.js";
import type { Assistance } from "../types.js";
import { ActionError, Button, useAction } from "../ui.js";
import { plain } from "../words.js";

const TASKS = { summarise: "Summarise", classify: "Suggest a category", draft: "Draft a reply" } as const;
type Task = keyof typeof TASKS;

export function Assist({ ticketID, onUse }: { ticketID: string; onUse: (body: string, draftedBy: string) => void }) {
  const [task, setTask] = useState<Task>();
  const ask = useAction((t: Task) => api<Assistance>(`tickets/${ticketID}/assist`, { method: "POST", reads: true, body: { task: t } }), { said: "AI has answered" });
  // Many installations have no AI: then it says so once, in the place of the buttons.
  if (ask.error instanceof Problem && ask.error.code === "assist_not_connected") {
    return <p className="quiet">This installation has no AI to help with tickets.</p>;
  }
  const a = ask.data;
  const r = a?.result;
  const more = r?.open_questions ?? r?.check_before_sending ?? [];
  const body = r?.body?.text;
  return (
    <div className="stack">
      <div className="actions" role="group" aria-label="Help from AI">
        {(Object.keys(TASKS) as Task[]).map((t) => (
          <Button
            key={t}
            busy={ask.isPending}
            onClick={() => {
              setTask(t);
              ask.mutate(t);
            }}
          >
            {TASKS[t]}
          </Button>
        ))}
      </div>
      {ask.isPending && task !== undefined && <p className="loading">AI is reading the ticket. This can take half a minute…</p>}
      <ActionError error={ask.error} />
      {a !== undefined && !ask.isPending && (
        <div className="ai-answer">
          {r === undefined ? (
            <p>AI did not help with this one{a.failure_code === undefined || a.failure_code === null ? "" : ` (${plain(a.failure_code).toLowerCase()})`}. Go on without it.</p>
          ) : (
            <>
              {r.category !== undefined && (
                <p>
                  <strong>{plain(r.category)}</strong>
                  {r.priority !== undefined && `, priority ${r.priority}`}
                </p>
              )}
              <p className="written">{(r.reason ?? r.summary ?? r.body)?.text}</p>
              {more.length > 0 && (
                <>
                  <h3>{r.body === undefined ? "Still open" : "Check before you send"}</h3>
                  <ul className="bullets">
                    {more.map((x, i) => (
                      <li key={i} className="written">
                        {x.text}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {r.citations.length > 0 && (
                <details>
                  <summary>Where its figures come from</summary>
                  <ul className="bullets">
                    {r.citations.map((c) => (
                      <li key={c.claim_id}>
                        {c.shown}: {plain(c.kind).toLowerCase()}, {plain(c.field).toLowerCase()}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {body !== undefined && <Button onClick={() => onUse(body, a.drafted_by)}>Use this draft</Button>}
            </>
          )}
          <p className="quiet">
            Written by a model. It can be wrong.
            {a.older_messages_left_out && " It did not read the oldest messages."}
            {a.missing_evidence.length > 0 && ` It could not read everything it asked for (${a.missing_evidence.length}).`}
          </p>
        </div>
      )}
    </div>
  );
}
