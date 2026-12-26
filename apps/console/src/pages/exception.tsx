import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { useSaid } from "../announce.js";
import { api } from "../api.js";
import { every } from "../cache.js";
import { useAccounts, useMerchant } from "../merchant.js";
import { RecordName, subjectName } from "../records.js";
import { APPROVERS, useMembers, useSession, WORKERS } from "../session.js";
import type { Exception, ExceptionDetail, Resolution } from "../types.js";
import { ActionError, Amount, Button, ErrorNote, Field, Loading, Tag, Time, useAction, useIdempotencyKey, useTitle } from "../ui.js";
import { useDecompositions, Waterfall, Why } from "../why.js";
import { exceptionStatus, exceptionType, failure, kindLabel, plain } from "../words.js";
import { severityTone, statusTone } from "./exceptions.js";
import { Investigations } from "./investigation.js";
import { Propose, type Draft } from "./propose.js";

const CLOSED: Record<string, string> = {
  resolved_by_reconciliation: "A later run no longer finds this problem, so it closed by itself. There is nothing left to do.",
  resolved_by_resolution: "Settled by the decision below.",
  dismissed: "Dismissed as not a problem.",
};

export function ExceptionPage() {
  const { id = "" } = useParams();
  const merchant = useMerchant();
  const { me, can } = useSession();
  const { members, name } = useMembers(merchant.id);
  const { accountName } = useAccounts(merchant.id);
  const [params] = useSearchParams();
  const [draft, setDraft] = useState<Draft>();
  const q = useQuery({
    queryKey: ["exception", id],
    queryFn: ({ signal }) => api<ExceptionDetail>(`exceptions/${id}`, { signal }),
    // Closer while it waits for somebody else: an approver, or the run that confirms a decision.
    refetchInterval: every<ExceptionDetail>((d) => ({ applying: 3_000, pending_approval: 10_000 })[d.exception.status] ?? 30_000),
  });
  const act = useAction(({ path, body }: { path: string; body: unknown }) => api(`exceptions/${id}/${path}`, { method: "POST", body }));
  const [note, setNote] = useState("");
  const keyFor = useIdempotencyKey();
  const propose = useAction((body: Record<string, unknown>) => api(`exceptions/${id}/resolutions`, { method: "POST", body, idempotencyKey: keyFor(body) }), { done: () => setNote(""), said: "Proposal sent" });
  const e = q.data?.exception;
  const status = e?.status;
  useEffect(() => {
    if (status !== undefined && status !== "investigating") {
      setDraft(undefined); // decided, or taken back: a later proposal starts afresh
    }
  }, [status]);
  const subject = e?.subjects.find((s) => s.related !== true) ?? e?.subjects[0];
  useTitle(e === undefined ? "Exception" : exceptionType(e.type));
  useSaid(e === undefined ? undefined : `Now ${exceptionStatus(e.status).toLowerCase()}`);

  const back = `/m/${merchant.id}/exceptions${params.size === 0 ? "" : `?${params.toString()}`}`;
  if (q.data === undefined || e === undefined) {
    return (
      <main>
        <p>
          <Link to={back}>← Exceptions</Link>
        </p>
        {q.isPending ? <Loading what="the exception" /> : <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      </main>
    );
  }
  const { resolutions, comments, occurrences } = q.data;
  const current = resolutions.find((r) => r.id === e.current_resolution_id);
  const closed = e.status === "resolved" || e.status === "dismissed";
  const worker = can(WORKERS, e.merchant_id);
  const mayStart = ["open", "assigned", "reopened"].includes(e.status);
  const assignable = members.filter((m) => m.roles.some((r) => WORKERS.includes(r)));

  return (
    <main>
      <p>
        <Link to={back}>← Exceptions</Link>
      </p>
      <header className="page-head exception-head">
        <h1>{exceptionType(e.type)}</h1>
        <p className="exception-amount">
          <Amount minor={e.amount.amount_minor} currency={e.amount.currency} />
        </p>
        <p className="meta">
          <Tag tone={statusTone(e.status)}>{exceptionStatus(e.status)}</Tag> <Tag tone={severityTone(e.severity)}>{plain(e.severity)}</Tag>
          <span>
            {subject !== undefined && (subjectName(subject.external_id) || <RecordName id={subject.id} revision={subject.revision} />)}, {e.age_days} days old, seen in {e.occurrence_count} {e.occurrence_count === 1 ? "run" : "runs"}
          </span>
        </p>
      </header>

      {closed && (
        <div className="note note-good">
          <p>
            {CLOSED[e.closed_reason ?? ""] ?? "This exception is closed."} {e.closed_at !== null && <Time at={e.closed_at} zone={merchant.timezone} />}
          </p>
          {worker && (
            <Button busy={act.isPending} onClick={() => act.mutate({ path: "reopen", body: { version: e.version } })}>
              Reopen
            </Button>
          )}
        </div>
      )}
      {e.status === "snoozed" && e.snoozed_until !== null && (
        <p className="note">
          Expected later: hidden until <Time at={e.snoozed_until} zone={merchant.timezone} />. It comes back then if the problem is still there.
        </p>
      )}
      {e.status === "applying" && (
        <p className="note">
          The decision is made. The next reconciliation run applies it, and this page follows along.
        </p>
      )}

      <div className="columns">
        <div className="main-column">
          <section aria-labelledby="evidence">
            <h2 id="evidence">What the run found</h2>
            {subject === undefined ? <p>No record is named.</p> : <Why runID={e.last_run_id} recordID={subject.id} revision={subject.revision} zone={merchant.timezone} accountName={accountName} />}
            {subject?.kind === "payout" && <PayoutOf runID={e.last_run_id} payoutID={subject.id} />}
            <p className="quiet">
              From the <Link to={`/m/${merchant.id}/runs/${e.last_run_id}`}>run</Link> of <Time at={e.last_seen_at} zone={merchant.timezone} />
              {occurrences.length > 1 && (
                <>
                  , first seen <Time at={e.first_seen_at} zone={merchant.timezone} />
                </>
              )}
              .
            </p>
          </section>
          {worker && <Investigations exception={e} zone={merchant.timezone} onUse={e.status === "investigating" ? setDraft : undefined} />}
          <Comments id={id} comments={comments} zone={merchant.timezone} name={name} allowed={worker} />
        </div>

        <aside className="side-column" aria-label="Decide">
          {!closed && (
            <section>
              <h2>Who</h2>
              {worker ? (
                <AssignTo
                  key={e.assignee_user_id ?? ""}
                  to={e.assignee_user_id}
                  people={e.assignee_user_id === null || assignable.some((m) => m.id === e.assignee_user_id) ? assignable : [...assignable, { id: e.assignee_user_id, display_name: name(e.assignee_user_id) }]}
                  me={me.principal.id}
                  busy={act.isPending}
                  onAssign={(who) => act.mutate({ path: "assign", body: { assignee_user_id: who, version: e.version } })}
                />
              ) : (
                <p>{name(e.assignee_user_id)}</p>
              )}
            </section>
          )}
          <ActionError error={act.error} />
          {worker && mayStart && (
            <section>
              <h2>Decide</h2>
              <p>Start work on it to propose how it is settled. {e.assignee_user_id === null && "It becomes yours."}</p>
              <Button primary busy={act.isPending} onClick={() => act.mutate({ path: "start", body: { version: e.version } })}>
                Start work
              </Button>
            </section>
          )}
          {e.status === "investigating" && worker && <Propose key={draft?.key ?? "own"} exception={e} draft={draft} zone={merchant.timezone} note={note} setNote={setNote} send={propose} />}
          {e.status !== "investigating" && (
            <>
              <ActionError error={propose.error} />
              {note.trim() !== "" && (
                <div className="note note-warn">
                  <p>This was decided or closed while you were writing. Your note was not sent:</p>
                  <p className="written">{note}</p>
                </div>
              )}
            </>
          )}
          {current !== undefined && <CurrentResolution key={current.id} r={current} exception={e} zone={merchant.timezone} name={name} />}
          {!worker && !closed && <p className="quiet">You can read this exception. Working on it needs the reconciler or approver role.</p>}
          <History resolutions={resolutions.filter((r) => r !== current)} zone={merchant.timezone} name={name} />
        </aside>
      </div>
    </main>
  );
}

/** Chosen first and sent with the button: arrow keys on a select would assign everybody on the way. */
function AssignTo({ to, people, me, busy, onAssign }: { to: string | null; people: { id: string; display_name: string }[]; me: string; busy: boolean; onAssign: (id: string) => void }) {
  const [chosen, choose] = useState(to ?? "");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && chosen !== "" && chosen !== to) {
          onAssign(chosen);
        }
      }}
    >
      <Field label="Assigned to">
        {(f) => (
          <select {...f} value={chosen} onChange={(e) => choose(e.target.value)}>
            {to === null && <option value="">Nobody</option>}
            {people.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name}
                {m.id === me ? " (you)" : ""}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Button type="submit" busy={busy || chosen === "" || chosen === to}>
        Assign
      </Button>
    </form>
  );
}

function PayoutOf({ runID, payoutID }: { runID: string; payoutID: string }) {
  const q = useDecompositions(runID);
  const d = q.data?.payout_decompositions.find((x) => x.payout_id === payoutID);
  if (d === undefined) {
    return q.error === null ? null : <ErrorNote error={q.error} onRetry={() => void q.refetch()} />;
  }
  return (
    <>
      <h3>How the payout was made up</h3>
      <Waterfall d={d} />
    </>
  );
}

function Decision({ r, zone, name }: { r: Resolution; zone: string; name: (id: string | null) => string }) {
  const p = r.parameters;
  // The log says what was done and, after a colon, the reason that was given for it.
  const refusal = /^(?:Reject|Withdraw): ([\s\S]+)$/.exec(r.transitions.find((t) => t.to_status === "rejected")?.cause ?? "")?.[1];
  return (
    <>
      <p className="decision-kind">
        <strong>{kindLabel(r.kind)}</strong>
      </p>
      <dl className="facts">
        <dt>Reason</dt>
        <dd>{plain(r.reason_code)}</dd>
        {r.note !== null && r.note !== "" && (
          <>
            <dt>Note</dt>
            <dd className="written">{r.note}</dd>
          </>
        )}
        {(p.record_ids ?? []).length > 0 && (
          <>
            <dt>Records</dt>
            <dd>
              {(p.record_ids ?? []).slice(0, 10).map((id, i) => (
                <span key={id}>
                  {i > 0 && ", "}
                  <RecordName id={id} />
                </span>
              ))}
              {(p.record_ids ?? []).length > 10 && ` and ${(p.record_ids ?? []).length - 10} more`}
            </dd>
          </>
        )}
        {p.external_reference !== undefined && (
          <>
            <dt>Settled in</dt>
            <dd>{p.external_reference}</dd>
          </>
        )}
        {p.until !== undefined && (
          <>
            <dt>Until</dt>
            <dd>
              <Time at={p.until} zone={zone} />
            </dd>
          </>
        )}
        {p.suppress_days !== undefined && (
          <>
            <dt>Keep quiet for</dt>
            <dd>{p.suppress_days} days</dd>
          </>
        )}
        <dt>Proposed by</dt>
        <dd>
          {name(r.proposed_by)}
          {r.suggested_by !== null && ", from a suggestion of the AI investigation"}, <Time at={r.created_at} zone={zone} />
        </dd>
        {r.approved_by !== null && (
          <>
            <dt>Approved by</dt>
            <dd>{name(r.approved_by)}</dd>
          </>
        )}
        {r.rejected_by !== null && (
          <>
            <dt>{r.rejected_by === r.proposed_by ? "Withdrawn by" : "Rejected by"}</dt>
            <dd>{name(r.rejected_by)}</dd>
            {refusal !== undefined && (
              <>
                <dt>Because</dt>
                <dd className="written">{refusal}</dd>
              </>
            )}
          </>
        )}
      </dl>
      {r.failure_code !== null && <p className="note note-warn">{failure(r.failure_code)}</p>}
    </>
  );
}

function CurrentResolution({ r, exception: e, zone, name }: { r: Resolution; exception: Exception; zone: string; name: (id: string | null) => string }) {
  const { me, can } = useSession();
  const [refusing, setRefusing] = useState<"reject" | "withdraw">();
  const [why, setWhy] = useState("");
  const act = useAction(({ action, reason }: { action: "approve" | "reject" | "withdraw"; reason?: string }) => api(`resolutions/${r.id}/${action}`, { method: "POST", body: { version: r.version, ...(reason === undefined || reason.trim() === "" ? {} : { reason: reason.trim() }) } }), { done: () => setRefusing(undefined) });
  const mine = r.proposed_by === me.principal.id;
  const waiting = r.status === "pending_approval";
  const approver = can(APPROVERS, e.merchant_id);
  return (
    <section aria-labelledby="decision">
      <h2 id="decision">{waiting ? "Waiting for approval" : "Decision"}</h2>
      <Decision r={r} zone={zone} name={name} />
      {waiting && (
        <>
          {approver && !mine && refusing === undefined && (
            <div className="actions">
              <Button primary busy={act.isPending} onClick={() => act.mutate({ action: "approve" })}>
                Approve
              </Button>
              <Button onClick={() => setRefusing("reject")}>Reject…</Button>
            </div>
          )}
          {mine && refusing === undefined && (
            <>
              <p className="quiet">Somebody else has to approve what you proposed.</p>
              <Button onClick={() => setRefusing("withdraw")}>Withdraw…</Button>
            </>
          )}
          {!mine && !approver && <p className="quiet">An approver decides on this.</p>}
          {refusing !== undefined && (
            <form
              onSubmit={(ev) => {
                ev.preventDefault();
                act.mutate({ action: refusing, reason: why });
              }}
            >
              <Field label={refusing === "reject" ? "Why it is rejected" : "Why it is withdrawn"} hint="Optional. Kept with the decision.">
                {(f) => <textarea {...f} rows={3} maxLength={500} value={why} onChange={(ev) => setWhy(ev.target.value)} autoFocus />}
              </Field>
              <div className="actions">
                <Button type="submit" danger busy={act.isPending}>
                  {refusing === "reject" ? "Reject" : "Withdraw"}
                </Button>
                <Button onClick={() => setRefusing(undefined)}>Cancel</Button>
              </div>
            </form>
          )}
        </>
      )}
      <ActionError error={act.error} />
    </section>
  );
}

function History({ resolutions, zone, name }: { resolutions: Resolution[]; zone: string; name: (id: string | null) => string }) {
  if (resolutions.length === 0) {
    return null;
  }
  return (
    <section>
      <h2>Earlier decisions</h2>
      {resolutions.map((r) => (
        <details key={r.id}>
          <summary>
            {kindLabel(r.kind)}: {plain(r.status).toLowerCase()}
          </summary>
          <Decision r={r} zone={zone} name={name} />
        </details>
      ))}
    </section>
  );
}

function Comments({ id, comments, zone, name, allowed }: { id: string; comments: ExceptionDetail["comments"]; zone: string; name: (id: string) => string; allowed: boolean }) {
  const [text, setText] = useState("");
  const send = useAction((body: string) => api(`exceptions/${id}/comments`, { method: "POST", body: { body } }), { done: (_r, sent) => setText((t) => (t.trim() === sent ? "" : t)), said: "Comment added" });
  if (comments.length === 0 && !allowed) {
    return null;
  }
  return (
    <section aria-labelledby="comments">
      <h2 id="comments">Comments</h2>
      <ol className="comments">
        {comments.map((c) => (
          <li key={c.id}>
            <p className="meta">
              <strong>{name(c.author_id)}</strong> <Time at={c.created_at} zone={zone} />
            </p>
            <p className="written">{c.body}</p>
          </li>
        ))}
      </ol>
      {allowed && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim() !== "" && !send.isPending) {
              send.mutate(text.trim());
            }
          }}
        >
          <Field label="Add a comment" hint="Do not paste card numbers or passwords.">
            {(f) => <textarea {...f} rows={3} maxLength={10_000} value={text} onChange={(e) => setText(e.target.value)} />}
          </Field>
          <ActionError error={send.error} />
          <Button type="submit" busy={send.isPending || text.trim() === ""}>
            Comment
          </Button>
        </form>
      )}
    </section>
  );
}
