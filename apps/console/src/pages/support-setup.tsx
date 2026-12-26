// What a support lead sets up: the texts everybody uses, and who works in which team. The rest is shown,
// since it explains what a ticket does by itself.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, query } from "../api.js";
import { useMerchant } from "../merchant.js";
import { AGENTS, LEADS, useMembers, useSession } from "../session.js";
import type { Macro, MacroAction, SupportSettings } from "../types.js";
import { ActionError, Button, Dialog, Empty, ErrorNote, Field, Loading, showMissing, Tag, useAction, useTitle } from "../ui.js";
import { plain, PRIORITIES, SETTABLE, ticketStatus } from "../words.js";

/** What a macro does besides its text, in words. */
export function describeAction(a: MacroAction): string {
  switch (a.type) {
    case "set_status":
      return `sets the status to “${ticketStatus(a.status ?? "").toLowerCase()}”`;
    case "set_priority":
      return `sets the priority to ${a.priority}`;
    case "add_tag":
      return `adds the tag ${a.tag}`;
    case "remove_tag":
      return `removes the tag ${a.tag}`;
    case "assign":
      return a.user_id === "me" ? "assigns it to you" : "assigns it to somebody";
    default:
      return plain(a.type).toLowerCase();
  }
}

/** Never in days: the clock runs in opening hours, of which a day has fewer than 24. */
const minutes = (n: number): string => (n % 60 === 0 ? `${n / 60} h` : `${n} min`);

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
/** Opening hours as people say them, from minutes since Monday 00:00. */
export function openFrom([from, to]: [number, number]): string {
  const day = Math.floor(from / 1440);
  const last = Math.ceil(to / 1440) - 1; // closing at midnight is still the day before
  const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return `${DAYS[day]} ${clock(from - day * 1440)}–${last === day ? "" : `${DAYS[last % 7]} `}${clock(to - last * 1440)}`;
}

export function SupportSetup() {
  const merchant = useMerchant();
  const { can } = useSession();
  const { members, name } = useMembers(merchant.id);
  const [editing, setEditing] = useState<Macro | "new">();
  useTitle("Macros and teams");
  const q = useQuery({ queryKey: ["support-settings", merchant.id], queryFn: ({ signal }) => api<SupportSettings>(`support/settings${query({ merchant_id: merchant.id })}`, { signal }) });
  const lead = can(LEADS, merchant.id);
  const shared = can(LEADS); // over the whole tenant: may change what every merchant uses
  const s = q.data;
  const teams = [...new Set((s?.teams ?? []).filter((t) => t.active).map((t) => t.team))];
  const member = useAction((b: { team: string; user_id: string; active: boolean }) => api("support/team-members", { method: "PUT", body: { merchant_id: merchant.id, ...b } }), { said: "Saved" });
  return (
    <main>
      <p>
        <Link to="../tickets">← Tickets</Link>
      </p>
      <div className="page-head">
        <h1>Macros and teams</h1>
        <p className="quiet">For everybody who answers tickets of {merchant.name}.</p>
      </div>
      {q.isPending && <Loading what="the settings" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {s !== undefined && (
        <>
          <section aria-labelledby="macros">
            <div className="section-head">
              <h2 id="macros">Macros</h2>
              {lead && <Button onClick={() => setEditing("new")}>New macro…</Button>}
            </div>
            {s.macros.length === 0 ? (
              <Empty title="No macros yet." />
            ) : (
              <ul className="cards">
                {s.macros.map((m) => (
                  <li key={m.id} className="record">
                    <h3>
                      {m.name} {!m.active && <Tag>Off</Tag>} {m.merchant_id === null && <Tag>Every merchant</Tag>}
                    </h3>
                    <p className="written">{m.body_template}</p>
                    {m.actions.length > 0 && <p className="quiet">Also {m.actions.map(describeAction).join(", ")}.</p>}
                    {lead && (m.merchant_id !== null || shared) && (
                      <Button onClick={() => setEditing(m)}>
                        Edit…<span className="sr"> {m.name}</span>
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="teams">
            <h2 id="teams">Teams</h2>
            <p className="quiet">A ticket can wait for a team until one of its people takes it.</p>
            <ActionError error={member.error} />
            {teams.length === 0 && <p>No team yet.</p>}
            <ul className="cards">
              {teams.map((t) => (
                <li key={t} className="record">
                  <h3>{t}</h3>
                  <ul className="plain-list">
                    {s.teams
                      .filter((x) => x.team === t && x.active)
                      .map((x) => (
                        <li key={x.user_id}>
                          {name(x.user_id)}{" "}
                          {lead && (
                            <Button className="plain" busy={member.isPending} onClick={() => member.mutate({ team: t, user_id: x.user_id, active: false })}>
                              Take out<span className="sr"> {name(x.user_id)} of team {t}</span>
                            </Button>
                          )}
                        </li>
                      ))}
                  </ul>
                </li>
              ))}
            </ul>
            {lead && <AddMember people={members.filter((m) => m.roles.some((r) => AGENTS.includes(r)))} teams={teams} busy={member.isPending} onAdd={(team, user_id, done) => member.mutate({ team, user_id, active: true }, { onSuccess: done })} />}
          </section>
          <section aria-labelledby="limits">
            <h2 id="limits">Time limits, hours and routing</h2>
            <p className="quiet">The limits count opening hours only, where hours are set. All of this is changed through the API for now.</p>
            {s.sla_policies.length === 0 && <p>No time limits are set, so no ticket is ever late.</p>}
            {s.sla_policies.map((p) => (
              <div key={p.id} className="table-wrap" tabIndex={0} role="region" aria-label={`Time limits: ${p.name}`}>
                <table>
                  <caption>
                    {p.name} {!p.active && <Tag>Off</Tag>}
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Priority</th>
                      <th scope="col">Came</th>
                      <th scope="col" className="num">
                        First answer
                      </th>
                      <th scope="col" className="num">
                        Next answer
                      </th>
                      <th scope="col" className="num">
                        Solved
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...p.targets].sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority)).map((t) => (
                      <tr key={`${t.priority} ${t.channel}`}>
                        <td>{plain(t.priority)}</td>
                        <td>{plain(t.channel)}</td>
                        <td className="num">{minutes(t.first_response_minutes)}</td>
                        <td className="num">{minutes(t.next_response_minutes)}</td>
                        <td className="num">{minutes(t.resolution_minutes)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
            {s.business_hours.map((h) => (
              <p key={h.id}>
                <strong>{h.name}</strong> ({h.timezone}): {h.week.map(openFrom).join(", ")}
              </p>
            ))}
            {s.routing_rules
              .filter((r) => r.active)
              .map((r) => (
                <p key={r.id}>
                  <strong>{r.name}</strong>: goes to {r.target_team === null ? name(r.target_user_id) : `team ${r.target_team}, ${plain(r.strategy).toLowerCase()}`}
                </p>
              ))}
          </section>
        </>
      )}
      {editing !== undefined && <EditMacro macro={editing === "new" ? undefined : editing} onClose={() => setEditing(undefined)} />}
    </main>
  );
}

function AddMember({ people, teams, busy, onAdd }: { people: { id: string; display_name: string }[]; teams: string[]; busy: boolean; onAdd: (team: string, user: string, done: () => void) => void }) {
  const [team, setTeam] = useState("");
  const [user, setUser] = useState("");
  const [tried, setTried] = useState(false);
  const t = team.trim().toLowerCase();
  const bad = !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(t);
  return (
    <form
      className="narrow"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (bad || user === "") {
          showMissing(e.currentTarget, () => setTried(true));
        } else if (!busy) {
          onAdd(t, user, () => {
            setUser("");
            setTried(false);
          });
        }
      }}
    >
      <Field label="Team" hint="A name that is there, or a new one." error={tried && bad ? "A team's name has letters a to z, digits, - and _ only." : undefined}>
        {(f) => <input {...f} list="teams-there" autoComplete="off" maxLength={40} value={team} onChange={(e) => setTeam(e.target.value)} />}
      </Field>
      <datalist id="teams-there">
        {teams.map((x) => (
          <option key={x} value={x} />
        ))}
      </datalist>
      <Field label="Who" error={tried && user === "" ? "Choose somebody." : undefined}>
        {(f) => (
          <select {...f} value={user} onChange={(e) => setUser(e.target.value)}>
            <option value="">Choose…</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.display_name}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Button type="submit" busy={busy}>
        Add to the team
      </Button>
    </form>
  );
}

function EditMacro({ macro: m, onClose }: { macro: Macro | undefined; onClose: () => void }) {
  const merchant = useMerchant();
  const first = (type: string) => m?.actions.find((a) => a.type === type);
  const [name, setName] = useState(m?.name ?? "");
  const [text, setText] = useState(m?.body_template ?? "");
  const [status, setStatus] = useState(first("set_status")?.status ?? "");
  const [priority, setPriority] = useState(first("set_priority")?.priority ?? "");
  const [active, setActive] = useState(m?.active ?? true);
  const [tried, setTried] = useState(false);
  // What this form cannot show is kept as it was.
  const rest = (m?.actions ?? []).filter((a) => a.type !== "set_status" && a.type !== "set_priority");
  const save = useAction((body: unknown) => api(`support/macros${m === undefined ? "" : `/${m.id}`}`, { method: m === undefined ? "POST" : "PUT", body }), { done: onClose, said: "Macro saved" });
  const missing = {
    name: name.trim() === "" ? "Give it a name." : undefined,
    text: text.trim() === "" ? "Write its text." : undefined,
  };
  return (
    <Dialog title={m === undefined ? "New macro" : `Edit ${m.name}`} onClose={onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (missing.name !== undefined || missing.text !== undefined) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!save.isPending) {
            save.mutate({
              merchant_id: m === undefined ? merchant.id : m.merchant_id,
              name: name.trim(),
              body_template: text.trim(),
              actions: [...rest, ...(priority === "" ? [] : [{ type: "set_priority", priority }]), ...(status === "" ? [] : [{ type: "set_status", status }])],
              active,
            });
          }
        }}
      >
        <Field label="Name" error={tried ? missing.name : undefined}>
          {(f) => <input {...f} maxLength={100} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field
          label="Text"
          hint={
            <>
              <code>{"{{ticket.number}}"}</code> and <code>{"{{order.number}}"}</code> are filled in.
            </>
          }
          error={tried ? missing.text : undefined}
        >
          {(f) => <textarea {...f} rows={6} maxLength={20_000} value={text} onChange={(e) => setText(e.target.value)} />}
        </Field>
        <Field label="Sets the status">
          {(f) => (
            <select {...f} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">No</option>
              {SETTABLE.map((x) => (
                <option key={x} value={x}>
                  {ticketStatus(x)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Sets the priority">
          {(f) => (
            <select {...f} value={priority} onChange={(e) => setPriority(e.target.value)}>
              <option value="">No</option>
              {PRIORITIES.map((x) => (
                <option key={x} value={x}>
                  {plain(x)}
                </option>
              ))}
            </select>
          )}
        </Field>
        {rest.length > 0 && <p className="quiet">It also {rest.map(describeAction).join(", ")}. That stays.</p>}
        <label className="check">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> <span>In use</span>
        </label>
        <ActionError error={save.error} />
        <Button type="submit" primary busy={save.isPending}>
          Save
        </Button>
      </form>
    </Dialog>
  );
}
