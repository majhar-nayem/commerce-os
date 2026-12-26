import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, NavLink, Navigate, Route, Routes, useSearchParams } from "react-router";
import { useSaid } from "../announce.js";
import { api, query } from "../api.js";
import { useAccounts } from "../merchant.js";
import { formatMinor, isCurrency, parseMinor } from "../money.js";
import { useSession } from "../session.js";
import type { ApiKey, AuditEntry, Binding, Merchant, User } from "../types.js";
import { ActionError, Amount, Button, Dialog, Empty, ErrorNote, Field, Loading, showMissing, Tag, Time, useAction, useTitle } from "../ui.js";
import { accountKind, AUDITED, auditedPart, plain, ROLES } from "../words.js";

const ADMIN = ["admin"];

export function Settings() {
  const { can, me } = useSession();
  const admin = can(ADMIN);
  const keys = me.roles.some((r) => r.role === "admin" || r.role === "integrator");
  const tabs: [string, string, boolean][] = [
    ["merchants", "Merchants", true],
    ["people", "People", admin],
    ["keys", "API keys", keys],
    ["audit", "Audit log", admin],
  ];
  return (
    <main>
      <h1>Settings</h1>
      <nav className="tabs" aria-label="Settings">
        {tabs.filter(([, , ok]) => ok).map(([to, label]) => (
          <NavLink key={to} to={`/settings/${to}`}>
            {label}
          </NavLink>
        ))}
      </nav>
      <Routes>
        <Route path="merchants" element={<Merchants />} />
        {admin && <Route path="people" element={<People />} />}
        {keys && <Route path="keys" element={<Keys />} />}
        {admin && <Route path="audit" element={<Audit />} />}
        <Route path="*" element={<Navigate to="/settings/merchants" replace />} />
      </Routes>
    </main>
  );
}

// ------------------------------------------------------------------------------------- merchants

function Merchants() {
  useTitle("Merchants");
  const { merchants, can } = useSession();
  const [adding, setAdding] = useState(false);
  return (
    <section aria-labelledby="merchants">
      <div className="section-head">
        <h2 id="merchants">Merchants</h2>
        {can(ADMIN) && <Button onClick={() => setAdding(true)}>Add a merchant…</Button>}
      </div>
      {merchants.length === 0 && <Empty title="No merchants yet." />}
      {merchants.map((m) => (
        <MerchantBlock key={m.id} merchant={m} />
      ))}
      {adding && <AddMerchant onClose={() => setAdding(false)} />}
    </section>
  );
}

function MerchantBlock({ merchant: m }: { merchant: Merchant }) {
  const { can } = useSession();
  const { accounts, error } = useAccounts(m.id);
  const [open, setOpen] = useState<"edit" | "account">();
  const mayAccounts = can(["admin", "integrator"], m.id);
  const toggle = useAction((a: { id: string; version: number; on: boolean }) => api(`accounts/${a.id}/${a.on ? "enable" : "disable"}`, { method: "POST", body: { version: a.version } }));
  return (
    <article className="block">
      <div className="section-head">
        <h3>
          {m.name} {m.status !== "active" && <Tag tone="warn">{plain(m.status)}</Tag>}
        </h3>
        {can(ADMIN, m.id) && <Button aria-label={`Edit… ${m.name}`} onClick={() => setOpen("edit")}>Edit…</Button>}
      </div>
      <dl className="facts">
        <dt>Time zone</dt>
        <dd>{m.timezone}</dd>
        <dt>Currency</dt>
        <dd>{m.reporting_currency}</dd>
        <dt>Decisions need an approver from</dt>
        <dd>
          <Amount minor={m.approval_threshold_minor} currency={m.reporting_currency} />
        </dd>
      </dl>
      {error !== null && <ErrorNote error={error} />}
      <div className="table-wrap" tabIndex={0} role="region" aria-label={`Accounts of ${m.name}`}>
        <table>
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Kind</th>
              <th scope="col">Provider</th>
              <th scope="col">Number</th>
              <th scope="col">Currency</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.id}>
                <td>{a.display_name}</td>
                <td>{accountKind(a.account_kind)}</td>
                <td>{a.provider}</td>
                <td>
                  <code>{a.external_account_id}</code>
                </td>
                <td>{a.currency ?? "Any"}</td>
                <td>
                  {plain(a.status)}{" "}
                  {mayAccounts && (
                    <Button className="plain" busy={toggle.isPending} aria-label={`${a.status === "active" ? "Disable" : "Enable"} ${a.display_name}`} onClick={() => toggle.mutate({ id: a.id, version: a.version, on: a.status !== "active" })}>
                      {a.status === "active" ? "Disable" : "Enable"}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ActionError error={toggle.error} />
      {mayAccounts && <Button aria-label={`Add an account… to ${m.name}`} onClick={() => setOpen("account")}>Add an account…</Button>}
      {open === "edit" && <EditMerchant merchant={m} onClose={() => setOpen(undefined)} />}
      {open === "account" && <AddAccount merchant={m} onClose={() => setOpen(undefined)} />}
    </article>
  );
}

const zones = (): string[] => ["UTC", ...Intl.supportedValuesOf("timeZone")];
const ZoneList = () => (
  <datalist id="zones">
    {zones().map((z) => (
      <option key={z} value={z} />
    ))}
  </datalist>
);

function AddMerchant({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [currency, setCurrency] = useState("");
  const [tried, setTried] = useState(false);
  const unknown = !isCurrency(currency.toUpperCase());
  const send = useAction((body: unknown) => api("merchants", { method: "POST", body }), { done: onClose });
  return (
    <Dialog title="Add a merchant" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (unknown) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!send.isPending) {
            send.mutate({ name: name.trim(), timezone: zone, reporting_currency: currency.toUpperCase() });
          }
        }}
      >
        <Field label="Name">{(f) => <input {...f} required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="Time zone" hint="Dates on every screen are in this one.">
          {(f) => <input {...f} required list="zones" value={zone} onChange={(e) => setZone(e.target.value)} />}
        </Field>
        <ZoneList />
        <Field label="Currency" hint="Three letters, for example BDT. It cannot be changed later." error={tried && unknown ? "This is not a currency code." : undefined}>
          {(f) => <input {...f} required maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value)} />}
        </Field>
        <ActionError error={send.error} />
        <Button type="submit" primary busy={send.isPending}>
          Add
        </Button>
      </form>
    </Dialog>
  );
}

function EditMerchant({ merchant: m, onClose }: { merchant: Merchant; onClose: () => void }) {
  const send = useAction((body: unknown) => api(`merchants/${m.id}`, { method: "PATCH", body }), { done: onClose });
  const [opened] = useState(m.version);
  return (
    <Dialog title={`Edit ${m.name}`} onClose={onClose}>
      <ActionError error={send.error} />
      {send.error === null && m.version !== opened && <p className="note note-warn">Somebody changed this merchant meanwhile. The form shows the latest.</p>}
      {/* By version: after somebody else's change the form starts from theirs, or saving would undo it. */}
      <MerchantForm key={m.version} merchant={m} busy={send.isPending} onSave={(changed) => send.mutate({ version: m.version, ...changed })} />
    </Dialog>
  );
}

function MerchantForm({ merchant: m, busy, onSave }: { merchant: Merchant; busy: boolean; onSave: (changed: object) => void }) {
  // The amount from which a second person is needed is not for a merchant's own admin to set.
  const mayThreshold = useSession().can(ADMIN);
  const [name, setName] = useState(m.name);
  const [zone, setZone] = useState(m.timezone);
  const [threshold, setThreshold] = useState(() => formatMinor(m.approval_threshold_minor, m.reporting_currency));
  const minor = parseMinor(threshold, m.reporting_currency);
  const bad = mayThreshold && (minor === undefined || minor.startsWith("-"));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (bad) {
          e.currentTarget.querySelector<HTMLElement>("[aria-invalid]")?.focus();
        } else if (!busy) {
          onSave({ name: name.trim(), timezone: zone, ...(mayThreshold ? { approval_threshold_minor: minor } : {}) });
        }
      }}
    >
      <Field label="Name">{(f) => <input {...f} required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
      <Field label="Time zone">{(f) => <input {...f} required list="zones" value={zone} onChange={(e) => setZone(e.target.value)} />}</Field>
      <ZoneList />
      {mayThreshold && (
        <Field label={`Decisions need an approver from (${m.reporting_currency})`} hint="0 means every decision that closes an exception or changes a match needs one." error={bad ? "An amount, for example 1,000.00" : undefined}>
          {(f) => <input {...f} inputMode="decimal" value={threshold} onChange={(e) => setThreshold(e.target.value)} />}
        </Field>
      )}
      <Button type="submit" primary busy={busy}>
        Save
      </Button>
    </form>
  );
}

function AddAccount({ merchant: m, onClose }: { merchant: Merchant; onClose: () => void }) {
  const [v, set] = useState({ provider: "generic", account_kind: "psp", external_account_id: "", display_name: "", currency: m.reporting_currency, settlement_tz: m.timezone });
  const [tried, setTried] = useState(false);
  const unknown = !isCurrency(v.currency.toUpperCase());
  const send = useAction((body: unknown) => api(`merchants/${m.id}/accounts`, { method: "POST", body }), { done: onClose });
  return (
    <Dialog title="Add an account" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (unknown) {
            showMissing(e.currentTarget, () => setTried(true));
          } else if (!send.isPending) {
            send.mutate({ ...v, currency: v.currency.toUpperCase() });
          }
        }}
      >
        <Field label="Kind">
          {(f) => (
            <select {...f} value={v.account_kind} onChange={(e) => set({ ...v, account_kind: e.target.value })}>
              {["psp", "wallet", "bank", "order_source"].map((k) => (
                <option key={k} value={k}>
                  {accountKind(k)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Name">{(f) => <input {...f} required maxLength={200} value={v.display_name} onChange={(e) => set({ ...v, display_name: e.target.value })} />}</Field>
        <Field label="Provider" hint="Lower case letters, digits and _.">
          {(f) => <input {...f} required pattern="[a-z0-9_]{2,40}" value={v.provider} onChange={(e) => set({ ...v, provider: e.target.value })} />}
        </Field>
        <Field label="Account number at the provider">{(f) => <input {...f} required maxLength={200} value={v.external_account_id} onChange={(e) => set({ ...v, external_account_id: e.target.value })} />}</Field>
        <Field label="Currency" hint="Three letters, for example BDT." error={tried && unknown ? "This is not a currency code." : undefined}>{(f) => <input {...f} required maxLength={3} value={v.currency} onChange={(e) => set({ ...v, currency: e.target.value })} />}</Field>
        <Field label="Time zone of its files">{(f) => <input {...f} required list="zones" value={v.settlement_tz} onChange={(e) => set({ ...v, settlement_tz: e.target.value })} />}</Field>
        <ZoneList />
        <ActionError error={send.error} />
        <Button type="submit" primary busy={send.isPending}>
          Add
        </Button>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------- people

const inviteLink = (token: string): string => `${window.location.origin}/invite#${token}`;

function People() {
  useTitle("People");
  const { merchants, me } = useSession();
  const users = useQuery({ queryKey: ["users"], queryFn: ({ signal }) => api<{ users: User[] }>("users", { signal }) });
  const bindings = useQuery({ queryKey: ["bindings"], queryFn: ({ signal }) => api<{ role_bindings: Binding[] }>("role-bindings?principal_type=user", { signal }) });
  const [open, setOpen] = useState<{ kind: "invite" } | { kind: "grant" | "disable"; user: User } | { kind: "revoke"; user: User; binding: Binding } | { kind: "link"; email: string; token: string }>();
  const revoke = useAction((id: string) => api(`role-bindings/${id}/revoke`, { method: "POST", body: {} }), { done: () => setOpen(undefined) });
  const again = useAction((u: User) => api<{ invitation: { token: string } }>(`users/${u.id}/invitation`, { method: "POST", body: {} }), {
    done: (r, u) => setOpen({ kind: "link", email: u.email, token: r.invitation.token }),
  });
  const disable = useAction((u: User) => api(`users/${u.id}/disable`, { method: "POST", body: {} }), { done: () => setOpen(undefined) });
  // What went wrong with one person is not said about the next.
  const ask = (next: typeof open) => {
    revoke.reset();
    disable.reset();
    setOpen(next);
  };
  const merchantName = (id: string | null) => (id === null ? "every merchant" : (merchants.find((m) => m.id === id)?.name ?? "a merchant"));
  if (users.isPending || bindings.isPending) {
    return <Loading what="people" />;
  }
  if (users.data === undefined || bindings.data === undefined) {
    return <ErrorNote error={users.error ?? bindings.error} onRetry={() => { void users.refetch(); void bindings.refetch(); }} />;
  }
  return (
    <section aria-labelledby="people">
      <div className="section-head">
        <h2 id="people">People</h2>
        <Button onClick={() => setOpen({ kind: "invite" })}>Invite somebody…</Button>
      </div>
      <ActionError error={again.error} />
      <div className="table-wrap" tabIndex={0} role="region" aria-label="People">
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Status</th>
              <th scope="col">Roles</th>
              <th scope="col">
                <span className="sr">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {users.data.users.map((u) => (
              <tr key={u.id}>
                <td>
                  {u.display_name} <span className="quiet block-line">{u.email}</span>
                </td>
                <td>
                  <Tag tone={u.status === "active" ? "good" : u.status === "invited" ? "info" : undefined}>{plain(u.status)}</Tag>
                </td>
                <td>
                  <ul className="roles">
                    {bindings.data.role_bindings
                      .filter((b) => b.principal_id === u.id)
                      .map((b) => (
                        <li key={b.id}>
                          {plain(b.role)}, {merchantName(b.merchant_id)}{" "}
                          <Button className="plain" aria-label={`Take away… ${plain(b.role)} for ${merchantName(b.merchant_id)} from ${u.display_name}`} onClick={() => ask({ kind: "revoke", user: u, binding: b })}>
                            Take away…
                          </Button>
                        </li>
                      ))}
                  </ul>
                </td>
                <td className="row-actions">
                  {u.status !== "disabled" && <Button aria-label={`Give a role… to ${u.display_name}`} onClick={() => setOpen({ kind: "grant", user: u })}>Give a role…</Button>}
                  {u.status === "invited" && (
                    <Button aria-label={`New invitation link for ${u.display_name}`} busy={again.isPending} onClick={() => again.mutate(u)}>
                      New invitation link
                    </Button>
                  )}
                  {u.status !== "disabled" && u.id !== me.principal.id && <Button aria-label={`Disable… ${u.display_name}`} onClick={() => ask({ kind: "disable", user: u })}>Disable…</Button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open?.kind === "invite" && <InviteSomebody onClose={() => setOpen(undefined)} onDone={(email, token) => setOpen({ kind: "link", email, token })} />}
      {open?.kind === "grant" && <GrantRole user={open.user} onClose={() => setOpen(undefined)} />}
      {open?.kind === "link" && (
        <Dialog title="Invitation link" onClose={() => setOpen(undefined)}>
          <p>
            Send this link to {open.email} yourself. It works once, for three days, and only for somebody who signs in with that address. It is not shown again.
          </p>
          <Secret label="Invitation link" value={inviteLink(open.token)} />
        </Dialog>
      )}
      {open?.kind === "revoke" && (
        <Dialog title={`Take away ${plain(open.binding.role)}?`} onClose={() => setOpen(undefined)}>
          <p>
            {open.user.id === me.principal.id ? "You lose" : `${open.user.display_name} loses`} it for {merchantName(open.binding.merchant_id)} at once.
            {open.user.id === me.principal.id && open.binding.role === "admin" && " Another admin has to give it back."}
          </p>
          <ActionError error={revoke.error} />
          <div className="actions">
            <Button danger busy={revoke.isPending} onClick={() => revoke.mutate(open.binding.id)}>
              Take away
            </Button>
            <Button onClick={() => setOpen(undefined)}>Cancel</Button>
          </div>
        </Dialog>
      )}
      {open?.kind === "disable" && (
        <Dialog title={`Disable ${open.user.display_name}?`} onClose={() => setOpen(undefined)}>
          <p>They can no longer sign in, and lose every role. The API keys they made keep working: revoke those separately.</p>
          <ActionError error={disable.error} />
          <div className="actions">
            <Button danger busy={disable.isPending} onClick={() => disable.mutate(open.user)}>
              Disable
            </Button>
            <Button onClick={() => setOpen(undefined)}>Cancel</Button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function Secret({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState<boolean>();
  return (
    <div className="secret">
      <Field label={label}>{(f) => <input {...f} readOnly value={value} onFocus={(e) => e.target.select()} />}</Field>
      <Button
        onClick={() => {
          navigator.clipboard.writeText(value).then(
            () => setCopied(true),
            () => setCopied(false),
          );
        }}
      >
        Copy
      </Button>
      <span role="status">{copied === true ? "Copied" : copied === false ? "Copying failed: select it and copy it yourself" : ""}</span>
    </div>
  );
}

function InviteSomebody({ onClose, onDone }: { onClose: () => void; onDone: (email: string, token: string) => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const send = useAction((body: { email: string; display_name: string }) => api<{ invitation: { token: string } }>("users", { method: "POST", body }), { done: (r, v) => onDone(v.email, r.invitation.token) });
  return (
    <Dialog title="Invite somebody" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!send.isPending) {
            send.mutate({ email: email.trim(), display_name: name.trim() });
          }
        }}
      >
        <Field label="Name">{(f) => <input {...f} required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="E-mail" hint="The address they sign in with.">
          {(f) => <input {...f} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
        <ActionError error={send.error} />
        <Button type="submit" primary busy={send.isPending}>
          Make an invitation
        </Button>
      </form>
    </Dialog>
  );
}

/** A role and where it holds. */
function RoleFields({ value, onChange }: { value: { role: string; merchant: string }; onChange: (v: { role: string; merchant: string }) => void }) {
  const { merchants, can } = useSession();
  return (
    <>
      <Field label="Role" hint={ROLES[value.role]}>
        {(f) => (
          <select {...f} value={value.role} onChange={(e) => onChange({ ...value, role: e.target.value })}>
            {Object.keys(ROLES).map((r) => (
              <option key={r} value={r}>
                {plain(r)}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label="Where">
        {(f) => (
          <select {...f} value={value.merchant} onChange={(e) => onChange({ ...value, merchant: e.target.value })}>
            {can(["admin", "integrator"]) && <option value="">Every merchant</option>}
            {merchants.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        )}
      </Field>
    </>
  );
}

function GrantRole({ user, onClose }: { user: User; onClose: () => void }) {
  const { merchants } = useSession();
  const [v, set] = useState({ role: "viewer", merchant: merchants[0]?.id ?? "" });
  const send = useAction((body: unknown) => api("role-bindings", { method: "POST", body }), { done: onClose });
  return (
    <Dialog title={`Give ${user.display_name} a role`} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!send.isPending) {
            send.mutate({ principal_type: "user", principal_id: user.id, role: v.role, ...(v.merchant === "" ? {} : { merchant_id: v.merchant }) });
          }
        }}
      >
        <RoleFields value={v} onChange={set} />
        <ActionError error={send.error} />
        <Button type="submit" primary busy={send.isPending}>
          Give the role
        </Button>
      </form>
    </Dialog>
  );
}

// -------------------------------------------------------------------------------------- API keys

function Keys() {
  useTitle("API keys");
  const q = useQuery({ queryKey: ["keys"], queryFn: ({ signal }) => api<{ api_keys: ApiKey[] }>("api-keys", { signal }) });
  const [open, setOpen] = useState<{ kind: "create" } | { kind: "made"; key: string } | { kind: "revoke"; key: ApiKey }>();
  const revoke = useAction((id: string) => api(`api-keys/${id}/revoke`, { method: "POST", body: {} }), { done: () => setOpen(undefined) });
  if (q.isPending) {
    return <Loading what="API keys" />;
  }
  if (q.data === undefined) {
    return <ErrorNote error={q.error} onRetry={() => void q.refetch()} />;
  }
  return (
    <section aria-labelledby="keys">
      <div className="section-head">
        <h2 id="keys">API keys</h2>
        <Button onClick={() => setOpen({ kind: "create" })}>Create a key…</Button>
      </div>
      {q.data.api_keys.length === 0 ? (
        <Empty title="No API keys.">
          <p>A key lets another program send files or read results.</p>
        </Empty>
      ) : (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="API keys">
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Key</th>
                <th scope="col">Last used</th>
                <th scope="col">Expires</th>
                <th scope="col">
                  <span className="sr">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.api_keys.map((k) => (
                <tr key={k.id}>
                  <td>{k.name}</td>
                  <td>
                    <code>{k.prefix}…</code>
                  </td>
                  <td>{k.last_used_at === null ? "Never" : <Time at={k.last_used_at} />}</td>
                  <td>{k.expires_at === null ? "Never" : <Time at={k.expires_at} day />}</td>
                  <td className="row-actions">
                    {k.revoked_at === null ? (
                      <Button aria-label={`Revoke… ${k.name}`} onClick={() => { revoke.reset(); setOpen({ kind: "revoke", key: k }); }}>
                        Revoke…
                      </Button>
                    ) : (
                      <Tag>Revoked</Tag>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open?.kind === "create" && <CreateKey onClose={() => setOpen(undefined)} onDone={(key) => setOpen({ kind: "made", key })} />}
      {open?.kind === "made" && (
        <Dialog title="Your new key" onClose={() => setOpen(undefined)}>
          <p>Copy it now: it is not shown again. Whoever has it can do what its role allows.</p>
          <Secret label="API key" value={open.key} />
        </Dialog>
      )}
      {open?.kind === "revoke" && (
        <Dialog title={`Revoke ${open.key.name}?`} onClose={() => setOpen(undefined)}>
          <p>Programs that use it stop working at once. A revoked key cannot be brought back.</p>
          <ActionError error={revoke.error} />
          <div className="actions">
            <Button danger busy={revoke.isPending} onClick={() => revoke.mutate(open.key.id)}>
              Revoke
            </Button>
            <Button onClick={() => setOpen(undefined)}>Cancel</Button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function CreateKey({ onClose, onDone }: { onClose: () => void; onDone: (key: string) => void }) {
  const { merchants } = useSession();
  const [name, setName] = useState("");
  const [days, setDays] = useState("90");
  const [v, set] = useState({ role: "integrator", merchant: merchants[0]?.id ?? "" });
  const send = useAction((body: unknown) => api<{ key: string }>("api-keys", { method: "POST", body }), { done: (r) => onDone(r.key) });
  return (
    <Dialog title="Create an API key" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!send.isPending) {
            send.mutate({
              name: name.trim(),
              roles: [{ role: v.role, ...(v.merchant === "" ? {} : { merchant_id: v.merchant }) }],
              ...(days === "" ? {} : { expires_at: new Date(Date.now() + Number(days) * 86_400_000).toISOString() }),
            });
          }
        }}
      >
        <Field label="Name" hint="What uses it.">
          {(f) => <input {...f} required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <RoleFields value={v} onChange={set} />
        <Field label="Expires">
          {(f) => (
            <select {...f} value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="30">In 30 days</option>
              <option value="90">In 90 days</option>
              <option value="364">In a year</option>
              <option value="">Never</option>
            </select>
          )}
        </Field>
        <ActionError error={send.error} />
        <Button type="submit" primary busy={send.isPending}>
          Create
        </Button>
      </form>
    </Dialog>
  );
}

// ----------------------------------------------------------------------------------------- audit

interface Verification {
  ok: boolean;
  verified: number;
  last_seq: string;
  next_from_seq?: string | null;
  break?: { seq: string; reason: string } | null;
}

/** Recomputes the whole chain, 100 000 entries a call, from the first entry on. */
async function verifyAll(): Promise<{ ok: boolean; verified: number; at?: string }> {
  let from: string | undefined;
  let verified = 0;
  for (;;) {
    const v = await api<Verification>(`audit/verify${query({ from_seq: from })}`);
    verified += v.verified;
    if (!v.ok) {
      return { ok: false, verified, at: v.break?.seq ?? v.last_seq };
    }
    if (v.next_from_seq === undefined || v.next_from_seq === null) {
      return { ok: true, verified };
    }
    from = v.next_from_seq;
  }
}

/** What has a page of its own here, in the order an entry about several is led back by. */
const PAGES = [
  ["exception", "exceptions", "Exception"],
  ["ticket", "tickets", "Ticket"],
  ["order", "orders", "Order"],
  ["promotion", "catalog/promotions", "Promotion"],
  ["stock_item", "stock", "Stock"],
  ["product", "catalog/products", "Product"],
  ["run", "runs", "Run"],
] as const;

/** The page of what an entry is about, itself or through something of it. */
const pageOf = (e: AuditEntry): { to: string; name: string } | undefined => {
  if (e.merchant_id === null) {
    return undefined;
  }
  const own = PAGES.find(([type]) => type === e.subject.type);
  const [type, path, name] = own ?? PAGES.find(([t]) => typeof e.details[`${t}_id`] === "string") ?? [];
  return type === undefined ? undefined : { to: `/m/${e.merchant_id}/${path}/${own === undefined ? String(e.details[`${type}_id`]) : e.subject.id}`, name: name as string };
};

function Audit() {
  useTitle("Audit log");
  const { merchants } = useSession();
  const [params, setParams] = useSearchParams();
  const service = params.get("service") ?? "";
  const person = params.get("person") ?? "";
  const merchant = params.get("merchant") ?? "";
  const filtered = service !== "" || person !== "" || merchant !== "";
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
  const q = useInfiniteQuery({
    queryKey: ["audit", service, person, merchant],
    queryFn: ({ pageParam, signal }) =>
      api<{ entries: AuditEntry[]; next_before_seq: string | null }>(
        `audit${query({ service, actor_type: person === "" ? "" : "user", actor_id: person, merchant_id: merchant, limit: 50, before_seq: pageParam })}`,
        { signal },
      ),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_before_seq ?? undefined,
    placeholderData: keepPreviousData,
  });
  const users = useQuery({ queryKey: ["users"], queryFn: ({ signal }) => api<{ users: User[] }>("users", { signal }) });
  const verify = useAction(verifyAll);
  const who = (a: AuditEntry["actor"]) => (a.type === "user" ? (users.data?.users.find((u) => u.id === a.id)?.display_name ?? "A person") : a.type === "service" ? `${plain(a.id)} service` : plain(a.type));
  const entries = q.data?.pages.flatMap((p) => p.entries) ?? [];
  useSaid(q.data === undefined || q.isPlaceholderData ? undefined : entries.length === 0 ? "Nothing to show" : `${entries.length} shown`, [service, person, merchant, entries.length].join());
  return (
    <section aria-labelledby="audit">
      <div className="section-head">
        <h2 id="audit">Audit log</h2>
        <Button busy={verify.isPending} onClick={() => verify.mutate(undefined)}>
          {verify.isPending ? "Checking…" : "Check that nothing was altered"}
        </Button>
      </div>
      <p className="quiet">Who changed what, asked for money to move and decided, in every part of the system. What people wrote, such as notes and reasons, is not copied here: it stays with the thing itself.</p>
      <form className="filters" aria-label="Filters" onSubmit={(e) => e.preventDefault()}>
        <label>
          Part
          <select value={service} onChange={(e) => set("service", e.target.value)}>
            <option value="">All</option>
            {service !== "" && !AUDITED.includes(service) && <option value={service}>{auditedPart(service)}</option>}
            {AUDITED.map((s) => (
              <option key={s} value={s}>
                {auditedPart(s)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Person
          <select value={person} onChange={(e) => set("person", e.target.value)}>
            <option value="">Anybody</option>
            {person !== "" && !users.data?.users.some((u) => u.id === person) && <option value={person}>A person</option>}
            {users.data?.users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.display_name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Merchant
          <select value={merchant} onChange={(e) => set("merchant", e.target.value)}>
            <option value="">All</option>
            {merchant !== "" && !merchants.some((m) => m.id === merchant) && <option value={merchant}>A merchant</option>}
            {merchants.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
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
      {verify.data !== undefined &&
        (verify.data.ok ? (
          <p className="note note-good" role="status">
            All {verify.data.verified} entries are intact and in order.
          </p>
        ) : (
          <p className="note note-bad" role="alert">
            The record was altered at entry {verify.data.at}. Everything before it is intact.
          </p>
        ))}
      <ActionError error={verify.error} />
      {q.isPending && <Loading what="the audit log" />}
      {q.error !== null && <ErrorNote error={q.error} onRetry={() => void q.refetch()} />}
      {q.data !== undefined && entries.length === 0 && <Empty title="Nothing matches these filters." />}
      {entries.length > 0 && (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Audit log">
          <table>
            <thead>
              <tr>
                <th scope="col" className="num">
                  No.
                </th>
                <th scope="col">When</th>
                <th scope="col">Who</th>
                <th scope="col">What</th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => {
                const page = pageOf(e);
                return (
                  <tr key={e.seq}>
                    <td className="num">{e.seq}</td>
                    <td>
                      <Time at={e.recorded_at} />
                    </td>
                    <td>{who(e.actor)}</td>
                    <td>
                      <code>{e.action}</code>
                      {page !== undefined && (
                        <>
                          {" "}
                          <Link to={page.to}>
                            {page.name}
                            <span className="sr"> of entry {e.seq}</span>
                          </Link>
                        </>
                      )}
                    </td>
                    <td>
                      <details>
                        <summary>
                          Show<span className="sr"> entry {e.seq}</span>
                        </summary>
                        <pre>{JSON.stringify({ subject: e.subject, details: e.details, hash: e.hash }, null, 2)}</pre>
                      </details>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {q.hasNextPage && (
        <p className="table-foot">
          <Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            Show older
          </Button>
        </p>
      )}
    </section>
  );
}
