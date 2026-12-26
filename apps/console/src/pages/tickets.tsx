import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useSaid } from "../announce.js";
import { api } from "../api.js";
import { More, usePages } from "../list.js";
import { useMerchant } from "../merchant.js";
import { AGENTS, LEADS, useMembers, useSession } from "../session.js";
import type { Ticket, TicketRow } from "../types.js";
import { ActionError, Button, Dialog, Empty, ErrorNote, Field, Loading, rowKeys, showMissing, Tag, Time, useAction, useIdempotencyKey, useTitle } from "../ui.js";
import { plain, PRIORITIES, TICKET_STATUSES, ticketStatus } from "../words.js";
import { orderNumber } from "./orders.js";

export const ticketTone = (s: string) => ({ new: "warn", open: "info", solved: "good", closed: "good" })[s] as "warn" | "info" | "good" | undefined;
export const priorityTone = (p: string) => ({ urgent: "bad", high: "warn" })[p] as "bad" | "warn" | undefined;

type Find = { email: string } | { number: string } | { order_number: string };
/** What somebody typed: an address, a ticket's number, or an order's. */
export function findBy(text: string): Find | undefined {
  const t = text.trim();
  if (t.includes("@")) {
    return { email: t };
  }
  const n = /^#?([1-9]\d{0,14})$/.exec(t)?.[1];
  if (n !== undefined) {
    return { number: n };
  }
  const o = orderNumber(t);
  return o === undefined ? undefined : { order_number: o };
}

export function Tickets() {
  const merchant = useMerchant();
  const { me, can } = useSession();
  const { members, name } = useMembers(merchant.id);
  const [params, setParams] = useSearchParams();
  const [text, setText] = useState("");
  const [found, setFound] = useState<Find>();
  const [wrong, setWrong] = useState(false);
  const [opening, setOpening] = useState(false);
  useTitle("Tickets");
  const get = (k: string) => params.get(k) ?? "";
  const status = params.get("status") ?? "unfinished";
  const priority = get("priority");
  const assignee = get("assignee");
  const set = (k: string, v: string) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.set(k, v);
        if (v === "" && k !== "status") {
          next.delete(k); // no status is a choice of its own: every ticket
        }
        return next;
      },
      { replace: true },
    );
  const { q, rows } = usePages<TicketRow>(["tickets"], `merchants/${merchant.id}/tickets`, { status, priority, assignee });
  const agents = members.filter((m) => m.id !== me.principal.id && m.roles.some((r) => AGENTS.includes(r)));

  return (
    <main>
      <div className="section-head">
        <div className="page-head">
          <h1>Tickets</h1>
          <p className="quiet">What shoppers asked, the newest first.</p>
        </div>
        <div className="actions">
          {can(LEADS, merchant.id) && (
            <Link className="button" to="setup">
              Macros and teams
            </Link>
          )}
          <Button primary onClick={() => setOpening(true)}>
            New ticket…
          </Button>
        </div>
      </div>
      <div className="filters">
        <label>
          Status
          <select value={status} onChange={(e) => set("status", e.target.value)} disabled={found !== undefined}>
            <option value="unfinished">Still to do</option>
            <option value="">All</option>
            {TICKET_STATUSES.map((s) => (
              <option key={s} value={s}>
                {ticketStatus(s)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Priority
          <select value={priority} onChange={(e) => set("priority", e.target.value)} disabled={found !== undefined}>
            <option value="">Any</option>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {plain(p)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Assigned to
          <select value={assignee} onChange={(e) => set("assignee", e.target.value)} disabled={found !== undefined}>
            <option value="">Anybody</option>
            <option value={me.principal.id}>Me</option>
            <option value="none">Nobody yet</option>
            {agents.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name}
              </option>
            ))}
          </select>
        </label>
        <form
          className="find"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            const by = text.trim() === "" ? undefined : findBy(text);
            setWrong(text.trim() !== "" && by === undefined);
            setFound(by);
          }}
        >
          <label>
            Ticket, order or email address
            {/* Not in the page's address: an email address does not belong in a history or a shared link. */}
            <input value={text} onChange={(e) => setText(e.target.value)} maxLength={254} autoComplete="off" {...(wrong ? { "aria-invalid": true, "aria-describedby": "find-error" } : {})} />
          </label>
          <Button type="submit">Find</Button>
        </form>
        {found !== undefined && (
          <Button
            className="plain"
            onClick={() => {
              setFound(undefined);
              setText("");
            }}
          >
            Back to the queue
          </Button>
        )}
      </div>
      {wrong && (
        <p className="field-error" id="find-error" role="alert">
          Enter a ticket's number, an order's number or a whole email address.
        </p>
      )}
      {found !== undefined ? (
        <Found by={found} name={name} />
      ) : (
        <>
          {q.isPending && <Loading what="tickets" />}
          {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
          {q.data !== undefined &&
            (rows.length === 0 ? (
              <Empty title={status === "unfinished" && priority === "" && assignee === "" ? "Nobody is waiting for an answer." : "Nothing matches these filters."} />
            ) : (
              <>
                <Rows rows={rows} name={name} due search={params.toString()} />
                <More q={q} n={rows.length} />
              </>
            ))}
        </>
      )}
      {opening && <NewTicket onClose={() => setOpening(false)} />}
    </main>
  );
}

function Rows({ rows, name, due = false, search = "" }: { rows: TicketRow[]; name: (id: string | null) => string; due?: boolean; search?: string }) {
  const merchant = useMerchant();
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Tickets" onKeyDown={rowKeys}>
      <table>
        <thead>
          <tr>
            <th scope="col" className="num">
              No.
            </th>
            <th scope="col">Subject</th>
            <th scope="col">Status</th>
            <th scope="col">Priority</th>
            {due && <th scope="col">Next time limit</th>}
            <th scope="col">Assigned to</th>
            <th scope="col">Opened</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.id}>
              <td className="num">{t.number}</td>
              <td className="subject">
                <Link data-row to={`${t.id}${search === "" ? "" : `?${search}`}`}>
                  {t.subject}
                </Link>
              </td>
              <td>
                <Tag tone={ticketTone(t.status)}>{ticketStatus(t.status)}</Tag>
              </td>
              <td>
                <Tag tone={priorityTone(t.priority)}>{plain(t.priority)}</Tag>
              </td>
              {due && <td>{t.due_at === undefined || t.due_at === null ? <span className="quiet">None running</span> : <Due at={t.due_at} zone={merchant.timezone} />}</td>}
              <td>{t.assignee_user_id === null ? <span className="quiet">{t.team === null ? "Nobody" : `Team ${t.team}`}</span> : name(t.assignee_user_id)}</td>
              <td>
                <Time at={t.created_at} zone={merchant.timezone} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const Due = ({ at, zone }: { at: string; zone: string }) =>
  Date.parse(at) < Date.now() ? (
    <Tag tone="bad">
      Passed <Time at={at} zone={zone} />
    </Tag>
  ) : (
    <Time at={at} zone={zone} />
  );

export function useFound(by: Find | undefined) {
  const merchant = useMerchant();
  return useQuery({
    queryKey: ["tickets-found", merchant.id, by],
    queryFn: ({ signal }) => api<{ items: TicketRow[] }>(`merchants/${merchant.id}/tickets/search`, { method: "POST", reads: true, body: by, signal }),
    enabled: by !== undefined,
  });
}

function Found({ by, name }: { by: Find; name: (id: string | null) => string }) {
  const q = useFound(by);
  const n = q.data?.items.length;
  useSaid(n === undefined ? undefined : n === 0 ? "Nothing found" : `${n} found`, `${JSON.stringify(by)} ${n}`);
  if (q.error !== null) {
    return <ErrorNote error={q.error} onRetry={() => void q.refetch()} />;
  }
  if (q.data === undefined) {
    return <Loading what="tickets" />;
  }
  return q.data.items.length === 0 ? (
    <Empty title="No ticket of this shop fits." />
  ) : (
    <>
      <Rows rows={q.data.items} name={name} />
      {q.data.items.length === 50 && <p className="quiet table-foot">The newest 50 are shown.</p>}
    </>
  );
}

function NewTicket({ onClose }: { onClose: () => void }) {
  const merchant = useMerchant();
  const navigate = useNavigate();
  const keyFor = useIdempotencyKey();
  const [v, setV] = useState({ email: "", subject: "", body: "", priority: "normal" });
  const [tried, setTried] = useState(false);
  const send = useAction((body: unknown) => api<Ticket>(`merchants/${merchant.id}/tickets`, { method: "POST", body, idempotencyKey: keyFor(body) }), { done: (t) => void navigate(t.id), said: "Ticket opened" });
  const missing = {
    email: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.email.trim()) ? undefined : "Enter an email address, like name@example.com.",
    subject: v.subject.trim() === "" ? "Say in a few words what it is about." : undefined,
    body: v.body.trim() === "" ? "Write down what they asked." : undefined,
  };
  const shown = (e: string | undefined) => (tried ? e : undefined);
  const on = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));
  return (
    <Dialog title="New ticket" onClose={onClose}>
      <p>For somebody on the phone or at the counter. What they are answered goes to this address.</p>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (Object.values(missing).some((m) => m !== undefined)) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!send.isPending) {
            send.mutate({ email: v.email.trim(), subject: v.subject.trim(), body: v.body.trim(), priority: v.priority });
          }
        }}
      >
        <Field label="Their email address" error={shown(missing.email)}>
          {(f) => <input {...f} type="email" maxLength={254} autoComplete="off" value={v.email} onChange={on("email")} />}
        </Field>
        <Field label="Subject" error={shown(missing.subject)}>
          {(f) => <input {...f} maxLength={300} autoComplete="off" value={v.subject} onChange={on("subject")} />}
        </Field>
        <Field label="What they asked" hint="Card numbers and passwords are taken out before it is stored." error={shown(missing.body)}>
          {(f) => <textarea {...f} rows={5} maxLength={50_000} value={v.body} onChange={on("body")} />}
        </Field>
        <Field label="Priority">
          {(f) => (
            <select {...f} value={v.priority} onChange={on("priority")}>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {plain(p)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <ActionError error={send.error} />
        <Button type="submit" primary busy={send.isPending}>
          Open the ticket
        </Button>
      </form>
    </Dialog>
  );
}
