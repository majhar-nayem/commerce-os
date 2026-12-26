// One ticket: what was said, what the owning services say about the order right now, and what a person
// can do. Support keeps no copy of an order or an amount, so nothing here is older than its last read.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useSaid } from "../announce.js";
import { api, Problem, query } from "../api.js";
import { every } from "../cache.js";
import { useMerchant } from "../merchant.js";
import { AGENTS, LEADS, useMembers, useSession } from "../session.js";
import type { Message, SupportSettings, TicketDetail } from "../types.js";
import { ActionError, Button, ErrorNote, Field, Loading, Tag, Time, useAction, useIdempotencyKey, useTitle } from "../ui.js";
import { channel, delivery, metric, plain, PRIORITIES, SETTABLE, ticketEvent, ticketStatus } from "../words.js";
import { Assist } from "./assist.js";
import { Evidence } from "./evidence.js";
import { Timeline } from "./order.js";
import { describeAction } from "./support-setup.js";
import { Due, priorityTone, ticketTone, useFound } from "./tickets.js";

const waiting = (t: TicketDetail): boolean => t.actions.some((a) => a.status === "requested" || a.status === "processing") || t.messages.some((m) => m.delivery === "queued");

export function TicketPage() {
  const { id = "" } = useParams();
  const merchant = useMerchant();
  const { name } = useMembers(merchant.id);
  const [params] = useSearchParams();
  const q = useQuery({ queryKey: ["ticket", id], queryFn: ({ signal }) => api<TicketDetail>(`tickets/${id}`, { signal }), refetchInterval: every<TicketDetail>((t) => (waiting(t) ? 3_000 : 15_000)) });
  const t = q.data;
  useTitle(t === undefined ? "Ticket" : `Ticket #${t.number}`); // not its subject: titles stay in the browser's history
  useSaid(t === undefined ? undefined : `Now ${ticketStatus(t.status).toLowerCase()}`);
  const inbound = t?.messages.filter((m) => m.direction === "inbound").length;
  useSaid(inbound === undefined ? undefined : "The customer wrote again", String(inbound));
  const back = `/m/${merchant.id}/tickets${params.size === 0 ? "" : `?${params.toString()}`}`;
  if (t === undefined) {
    return (
      <main>
        <p>
          <Link to={back}>← Tickets</Link>
        </p>
        {q.isPending ? <Loading what="the ticket" /> : <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      </main>
    );
  }
  const live = t.status !== "merged";
  return (
    <main>
      <p>
        <Link to={back}>← Tickets</Link>
      </p>
      <header className="page-head">
        <h1 className="written">{t.subject}</h1>
        <p className="meta">
          <span className="count-inline">#{t.number}</span> <Tag tone={ticketTone(t.status)}>{ticketStatus(t.status)}</Tag> <Tag tone={priorityTone(t.priority)}>{plain(t.priority)}</Tag>
          {t.tags.map((x) => (
            <Tag key={x}>{x}</Tag>
          ))}
          <span>
            {channel(t.channel)}, <Time at={t.created_at} zone={merchant.timezone} />
          </span>
        </p>
      </header>
      {t.merged_into_id !== null && (
        <p className="note">
          This was merged into <Link to={`../tickets/${t.merged_into_id}`}>another ticket</Link>. Work on that one.
        </p>
      )}
      {t.follow_up_of_id !== null && (
        <p className="note">
          The customer came back after <Link to={`../tickets/${t.follow_up_of_id}`}>an earlier ticket</Link> had been closed.
        </p>
      )}
      {t.follow_up_ids.length > 0 && (
        <p className="note">
          The customer wrote again: go on in <Link to={`../tickets/${t.follow_up_ids.at(-1)}`}>the later ticket</Link>.
        </p>
      )}
      {t.csat !== null && (
        <div className="note note-good">
          <p>
            The customer rated the help {t.csat.score} of 5.{t.csat.comment !== null && <span className="written"> “{t.csat.comment}”</span>}
          </p>
        </div>
      )}

      <div className="columns">
        <div className="main-column">
          <section aria-labelledby="thread">
            <h2 id="thread">Conversation</h2>
            {t.truncated && <p className="quiet">Only the newest messages are shown.</p>}
            <ol className="thread">
              {t.messages.map((m) => (
                <MessageItem key={m.id} m={m} zone={merchant.timezone} name={name} />
              ))}
            </ol>
          </section>
          {live && <Answer t={t} />}
          <Timeline events={t.timeline} zone={merchant.timezone} name={name} words={ticketEvent} />
        </div>
        <aside className="side-column" aria-label="Work on it">
          {live && <Triage t={t} />}
          <Requester t={t} />
          <Evidence t={t} />
          <Limits t={t} />
          {live && t.status !== "closed" && t.status !== "solved" && <Merge t={t} />}
        </aside>
      </div>
    </main>
  );
}

function MessageItem({ m, zone, name }: { m: Message; zone: string; name: (id: string | null) => string }) {
  const from = m.direction === "inbound" ? "The customer" : m.author_id === null ? "Support" : name(m.author_id);
  const body = <p className="written">{m.body}</p>;
  return (
    <li className={m.direction}>
      <p className="meta">
        <strong>{from}</strong> {m.direction === "internal_note" && <Tag tone="warn">Note, for us only</Tag>} <Time at={m.created_at} zone={zone} />
      </p>
      {m.superseded ? (
        <details>
          <summary>An earlier version of a note</summary>
          {body}
        </details>
      ) : (
        body
      )}
      <p className="hint">
        {[
          m.drafted_by?.startsWith("ai:") === true ? "Drafted by AI, sent by a person" : "",
          m.delivery === null ? "" : delivery(m.delivery),
          m.redactions > 0 ? "A card number or a secret was taken out" : "",
          m.auto_submitted ? "Sent by a machine" : "",
          m.sender_verified === false ? "The sender's address could not be verified" : "",
          m.attachments.length > 0 ? `${m.attachments.length} attached` : "",
        ]
          .filter((x) => x !== "")
          .join(". ")}
      </p>
    </li>
  );
}

/** A reply to the customer, or a note that stays here. Both are written by, and sent as, a person. */
function Answer({ t }: { t: TicketDetail }) {
  const merchant = useMerchant();
  const [kind, setKind] = useState<"reply" | "note">("reply");
  const [text, setText] = useState("");
  const [then, setThen] = useState("");
  const [draftedBy, setDraftedBy] = useState<string>();
  const [macro, setMacro] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const keyFor = useIdempotencyKey();
  const settings = useQuery({ queryKey: ["support-settings", merchant.id], queryFn: ({ signal }) => api<SupportSettings>(`support/settings${query({ merchant_id: merchant.id })}`, { signal }), staleTime: 60_000 });
  const macros = settings.data?.macros.filter((m) => m.active) ?? [];
  const picked = macros.find((m) => m.id === macro);
  const write = (s: string) => {
    setText(s);
    if (s.trim() === "") {
      setDraftedBy(undefined); // nothing of the draft is left
    }
  };
  const add = (more: string) => {
    write(text.trim() === "" ? more : `${text.trimEnd()}\n\n${more}`);
    box.current?.focus();
  };
  const send = useAction(
    (body: Record<string, unknown>) => api(`tickets/${t.id}/messages`, { method: "POST", body, idempotencyKey: keyFor(body) }),
    {
      done: (_r, sent) => {
        keyFor.spent(); // the same words may be sent again on purpose
        setText((now) => (now.trim() === sent.body ? "" : now));
        setDraftedBy(undefined);
        setThen("");
      },
      said: kind === "reply" ? "Reply added" : "Note added",
    },
  );
  const use = useAction((id: string) => api<{ draft: string }>(`tickets/${t.id}/macros/${id}`, { method: "POST" }), {
    done: (r) => {
      add(r.draft);
      setMacro("");
    },
    said: "Macro used",
  });
  return (
    <section aria-labelledby="answer">
      <h2 id="answer">Answer</h2>
      {t.status === "closed" ? (
        <p className="quiet">This ticket is closed. If the customer writes again, a new one opens.</p>
      ) : (
        <>
          <Assist ticketID={t.id} onUse={(body, by) => {
            setKind("reply");
            add(body);
            setDraftedBy(by);
          }} />
          {macros.length > 0 && (
            <form
              className="find"
              onSubmit={(e) => {
                e.preventDefault();
                if (macro !== "" && !use.isPending) {
                  use.mutate(macro);
                }
              }}
            >
              <label>
                Macro
                <select value={macro} onChange={(e) => setMacro(e.target.value)} aria-describedby="macro-does">
                  <option value="">Choose…</option>
                  {macros.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              <Button type="submit" busy={use.isPending || macro === ""}>
                Use it
              </Button>
              <p className="hint" id="macro-does">
                {picked === undefined ? "Fills in a text for you to check." : picked.actions.length === 0 ? "Only fills in its text." : `Fills in its text, and at once: ${picked.actions.map(describeAction).join(", ")}.`}
              </p>
            </form>
          )}
          <ActionError error={use.error} />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim() !== "" && !send.isPending) {
                send.mutate({ kind, body: text.trim(), ...(draftedBy === undefined ? {} : { drafted_by: draftedBy }), ...(kind === "reply" && then !== "" && t.status !== "solved" ? { status: then } : {}) });
              }
            }}
          >
            <fieldset className="either">
              <legend className="sr">Who reads it</legend>
              {(["reply", "note"] as const).map((k) => (
                <label key={k}>
                  <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} /> {k === "reply" ? "Reply to the customer" : "Note for us"}
                </label>
              ))}
            </fieldset>
            <Field
              label={kind === "reply" ? "Your reply" : "Your note"}
              hint={kind === "note" ? "The customer never sees it." : t.has_email ? "It goes to the customer's address, as you." : "The customer gave no address: they read it in their account in the shop."}
            >
              {(f) => <textarea {...f} ref={box} className={kind} rows={7} maxLength={50_000} value={text} onChange={(e) => write(e.target.value)} />}
            </Field>
            {draftedBy !== undefined && <p className="note note-warn">Part of this was drafted by AI. Check every word and figure: it goes out in your name.</p>}
            {kind === "reply" && t.status !== "solved" && (
              <Field label="And then">
                {(f) => (
                  <select {...f} value={then} onChange={(e) => setThen(e.target.value)}>
                    <option value="">Leave the status as it is</option>
                    <option value="pending">Wait for the customer</option>
                    <option value="solved">Solved</option>
                  </select>
                )}
              </Field>
            )}
            <ActionError error={send.error} />
            <Button type="submit" primary busy={send.isPending || text.trim() === ""}>
              {kind === "reply" ? "Send the reply" : "Add the note"}
            </Button>
          </form>
        </>
      )}
    </section>
  );
}

/** Chosen first and sent with the button, with the version that was on screen: a ticket that moved on is a conflict. */
function Triage({ t }: { t: TicketDetail }) {
  const merchant = useMerchant();
  const { me, can } = useSession();
  const { members, name } = useMembers(merchant.id);
  const settings = useQuery({ queryKey: ["support-settings", merchant.id], queryFn: ({ signal }) => api<SupportSettings>(`support/settings${query({ merchant_id: merchant.id })}`, { signal }), staleTime: 60_000 });
  const teams = [...new Set((settings.data?.teams ?? []).filter((x) => x.active).map((x) => x.team))];
  // What somebody chose and has not sent; without that, each field follows the ticket as it changes.
  const [chosen, choose] = useState<{ status?: string; who?: string; priority?: string; tags?: string; tagsWere?: string[] }>({});
  const held = t.assignee_user_id !== null ? `user ${t.assignee_user_id}` : t.team !== null ? `team ${t.team}` : "";
  const { status = t.status, who = held, priority = t.priority, tags = t.tags.join(", ") } = chosen;
  const set = (k: "status" | "who" | "priority") => (e: { target: { value: string } }) => choose((c) => ({ ...c, [k]: e.target.value }));
  // Only what this person added or took out is sent: a tag somebody else set meanwhile is not theirs to remove.
  const tagsWere = chosen.tagsWere ?? t.tags;
  const act = useAction(({ path, method = "POST", body }: { path: string; method?: "POST" | "PATCH"; body: Record<string, unknown> }) => api(`tickets/${t.id}${path}`, { method, body: { version: t.version, ...body } }), {
    done: (_r, { path }) => {
      const sent = path === "/status" ? ["status"] : path === "/assign" ? ["who"] : ["priority", "tags", "tagsWere"];
      choose((c) => Object.fromEntries(Object.entries(c).filter(([k]) => !sent.includes(k))));
    },
    said: "Saved",
  });
  if (t.status === "closed") {
    return null;
  }
  const mine = t.assignee_user_id === me.principal.id;
  const mayAssign = can(LEADS, t.merchant_id) || t.assignee_user_id === null || mine;
  const agents = members.filter((m) => m.roles.some((r) => AGENTS.includes(r)));
  const wanted = [...new Set(tags.toLowerCase().split(/[\s,]+/).filter((x) => x !== ""))];
  const badTag = wanted.find((x) => !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(x));
  const added = wanted.filter((x) => !tagsWere.includes(x) && !t.tags.includes(x));
  const removed = tagsWere.filter((x) => !wanted.includes(x) && t.tags.includes(x));
  const change = { ...(priority === t.priority ? {} : { priority }), ...(added.length > 0 ? { add_tags: added } : {}), ...(removed.length > 0 ? { remove_tags: removed } : {}) };
  const same = Object.keys(change).length === 0;
  const submit = (ok: boolean, a: Parameters<typeof act.mutate>[0]) => (e: { preventDefault: () => void }) => {
    e.preventDefault();
    if (ok && !act.isPending) {
      act.mutate(a);
    }
  };
  return (
    <section aria-labelledby="triage">
      <h2 id="triage">This ticket</h2>
      <ActionError error={act.error} />
      {t.assignee_user_id === null && (
        <Button primary busy={act.isPending} onClick={() => act.mutate({ path: "/assign", body: { user_id: me.principal.id } })}>
          Take it
        </Button>
      )}
      <form onSubmit={submit(status !== t.status, { path: "/status", body: { status } })}>
        <Field label="Status">
          {(f) => (
            <select {...f} value={status} onChange={set("status")}>
              {!SETTABLE.includes(t.status) && <option value={t.status}>{ticketStatus(t.status)}</option>}
              {(t.status === "solved" ? ["solved", "open"] : SETTABLE).map((s) => (
                <option key={s} value={s}>
                  {ticketStatus(s)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Button type="submit" busy={act.isPending || status === t.status}>
          Set status
        </Button>
      </form>
      {mayAssign ? (
        <form onSubmit={submit(who !== held, { path: "/assign", body: who.startsWith("team ") ? { team: who.slice(5) } : { user_id: who === "" ? null : who.slice(5) } })}>
          <Field label="Assigned to">
            {(f) => (
              <select {...f} value={who} onChange={set("who")}>
                {/* A team keeps its ticket until another gets it. */}
                {t.team === null && <option value="">Nobody</option>}
                {agents.map((m) => (
                  <option key={m.id} value={`user ${m.id}`}>
                    {m.id === me.principal.id ? `${m.display_name} (you)` : m.display_name}
                  </option>
                ))}
                {t.assignee_user_id !== null && !agents.some((m) => m.id === t.assignee_user_id) && <option value={held}>{name(t.assignee_user_id)}</option>}
                {teams.map((x) => (
                  <option key={x} value={`team ${x}`}>
                    Team {x}
                  </option>
                ))}
                {held.startsWith("team ") && !teams.includes(t.team ?? "") && <option value={held}>Team {t.team}</option>}
              </select>
            )}
          </Field>
          <Button type="submit" busy={act.isPending || who === held}>
            Assign
          </Button>
        </form>
      ) : (
        <p>
          With {name(t.assignee_user_id)}. <span className="quiet">They or a support lead can pass it on.</span>
        </p>
      )}
      <form onSubmit={submit(!same && badTag === undefined, { path: "", method: "PATCH", body: change })}>
        <Field label="Priority">
          {(f) => (
            <select {...f} value={priority} onChange={set("priority")}>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {plain(p)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Tags" hint="Separated by commas." error={badTag === undefined ? undefined : `“${badTag}”: a tag has letters a to z, digits, - and _ only.`}>
          {(f) => <input {...f} autoComplete="off" value={tags} onChange={(e) => choose((c) => ({ ...c, tags: e.target.value, tagsWere: c.tagsWere ?? t.tags }))} />}
        </Field>
        <Button type="submit" busy={act.isPending || same || badTag !== undefined}>
          Save
        </Button>
      </form>
    </section>
  );
}

/** Asked for, not shown: each look is on the ticket's timeline and in the audit log. */
function Requester({ t }: { t: TicketDetail }) {
  const look = useAction(() => api<{ email: string | null }>(`tickets/${t.id}/requester`));
  return (
    <section aria-labelledby="requester">
      <h2 id="requester">Who asked</h2>
      <p>{t.customer_id === null ? "Somebody without an account." : "A customer with an account."}</p>
      {look.data !== undefined ? (
        <p className="written">{look.data.email ?? "They gave no email address, or it was erased."}</p>
      ) : (
        t.has_email && (
          <>
            <p className="quiet">Looking is recorded with your name.</p>
            <Button busy={look.isPending} onClick={() => look.mutate(undefined)}>
              Show their address
            </Button>
          </>
        )
      )}
      <ActionError error={look.error} />
    </section>
  );
}

function Limits({ t }: { t: TicketDetail }) {
  const merchant = useMerchant();
  const shown = t.sla_clocks.filter((c) => c.status !== "cancelled");
  if (shown.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="limits">
      <h2 id="limits">Time limits</h2>
      <dl className="facts">
        {shown.map((c) => (
          <div key={c.id}>
            <dt>{metric(c.metric)}</dt>
            <dd>
              {c.status === "met" ? <Tag tone="good">In time</Tag> : c.status === "breached" ? <Tag tone="bad">Too late</Tag> : c.status === "paused" ? "Stopped while we wait" : <Due at={c.due_at} zone={merchant.timezone} />}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Merge({ t }: { t: TicketDetail }) {
  const navigate = useNavigate();
  const { can } = useSession();
  const [text, setText] = useState("");
  const [into, setInto] = useState<string>();
  const found = useFound(into === undefined ? undefined : { number: into });
  const target = found.data?.items[0];
  const act = useAction((id: string) => api(`tickets/${t.id}/merge`, { method: "POST", body: { into: id, version: t.version } }), { done: (_r, id) => void navigate(`../tickets/${id}`), said: "Merged" });
  const none = into !== undefined && found.data !== undefined && (target === undefined || target.id === t.id);
  const check = useRef<HTMLButtonElement>(null);
  const ready = target !== undefined && target.id !== t.id && into !== undefined;
  useEffect(() => {
    if (ready) {
      check.current?.focus();
    }
  }, [ready]);
  if (!can(LEADS, t.merchant_id)) {
    return null;
  }
  return (
    <section aria-labelledby="merge">
      <h2 id="merge">Merge</h2>
      {ready ? (
        <div className="stack">
          <p>
            Merge this ticket into #{target.number}, <span className="written">“{target.subject}”</span>? This cannot be undone.
          </p>
          <ActionError error={act.error} />
          <div className="actions">
            <button ref={check} type="button" className="button danger" aria-disabled={act.isPending || undefined} onClick={() => !act.isPending && act.mutate(target.id)}>
              Merge for good
            </button>
            <Button onClick={() => setInto(undefined)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const n = /^#?([1-9]\d{0,14})$/.exec(text.trim())?.[1];
            if (n !== undefined) {
              act.reset();
              setInto(n);
            }
          }}
        >
          <Field label="Into ticket number" hint="Another ticket of the same customer." error={none ? "There is no such other ticket in this shop." : found.error instanceof Problem ? found.error.message : undefined}>
            {(f) => (
              <input
                {...f}
                inputMode="numeric"
                autoComplete="off"
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setInto(undefined);
                }}
              />
            )}
          </Field>
          <Button type="submit" busy={found.isFetching}>
            Merge…
          </Button>
        </form>
      )}
    </section>
  );
}
