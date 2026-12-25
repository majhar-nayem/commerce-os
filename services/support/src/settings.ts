// What leads set up: opening hours, SLA policies, routing rules, teams, macros and mailboxes. A setting
// belongs to one merchant, or to the whole tenant when it names none; only a tenant-wide lead changes those.
// Changing hours or a policy moves no clock that is already running: it counts from the next start,
// pause or change of priority (WF-38 A5).
import { constraintOf, sqlState, type Tx } from "@commerceos/runtime";
import { randomInt } from "node:crypto";
import { requireLead } from "./access.js";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { actorOf, conflict, notFound, unprocessable, type Principal } from "./model.js";
import { DAYS, MACRO_VARIABLES, MacroAction, type BusinessHours, type Macro, type Mailbox, type RoutingRule, type SlaPolicy, type TeamMember } from "./schemas.js";
import { HOURS } from "./sla.js";
import { assign, setStatus, triage } from "./tickets.js";
import { note, type Ticket } from "./store.js";

type Table = "business_hours" | "sla_policies" | "routing_rules" | "macros" | "support_mailboxes";
const SUBJECT: Record<Table, string> = { business_hours: "business_hours", sla_policies: "sla_policy", routing_rules: "routing_rule", macros: "macro", support_mailboxes: "mailbox" };

const audit = (tx: Tx, tr: Trace, p: Principal, merchantID: string | null, subject: string, id: string, what: "created" | "changed", details: Record<string, unknown> = {}) =>
  events.audit(tx, tr, merchantID, actorOf(p), { action: `${subject}.${what}`, subjectType: subject, subjectID: id, details });

/** The scope of an existing row, for the caller who may change it. A setting never moves to another scope. */
async function mayChange(tx: Tx, p: Principal, table: Table, id: string, merchantID?: string | null): Promise<string | null> {
  const res = await tx.query<{ merchant_id: string | null }>(`SELECT merchant_id::text FROM ${table} WHERE id = $1::uuid`, [id]);
  const row = res.rows[0];
  if (row === undefined) {
    throw notFound(SUBJECT[table].replaceAll("_", " "));
  }
  await requireLead(tx, p, row.merchant_id);
  if (merchantID !== undefined && merchantID !== row.merchant_id) {
    throw unprocessable("other_scope", "a setting stays with its merchant: create another one");
  }
  return row.merchant_id;
}

/** Runs a write, turning the unique constraints of settings into an answer. */
async function saved<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (sqlState(err) === "23505" && !constraintOf(err).startsWith("outbox")) {
      throw conflict("already_exists", what);
    }
    throw err;
  }
}

/** Minutes since Monday 00:00. Exported for its test. */
export function weekRanges(week: BusinessHours["week"]): string {
  const minutes = (day: (typeof DAYS)[number], t: string) => DAYS.indexOf(day) * 1440 + Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  return `{${week.map((s) => `[${minutes(s.day, s.from)},${minutes(s.day, s.to)})`).join(",")}}`;
}

export async function saveHours(tx: Tx, tr: Trace, p: Principal, b: BusinessHours, id?: string): Promise<{ id: string }> {
  await (id === undefined ? requireLead(tx, p, b.merchant_id) : mayChange(tx, p, "business_hours", id, b.merchant_id));
  const zone = await tx.query(`SELECT 1 FROM pg_timezone_names WHERE name = $1`, [b.timezone]);
  let known = zone.rowCount === 1;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: b.timezone });
  } catch {
    known = false; // the clocks are computed here, so this process must know the zone as well
  }
  if (!known) {
    throw unprocessable("unknown_timezone", "timezone must be an IANA time zone, such as Asia/Dhaka");
  }
  const params = [b.name, b.timezone, weekRanges(b.week), b.holidays];
  const holidays = `(SELECT coalesce(range_agg(daterange(d, d + 1)), '{}') FROM unnest($4::date[]) d)`;
  const res = await saved("business hours with this name exist", () =>
    id === undefined
      ? tx.query<{ id: string }>(
          `INSERT INTO business_hours (tenant_id, merchant_id, name, timezone, week_minutes, holidays)
           VALUES (app_current_tenant(), $5::uuid, $1, $2, $3::int4multirange, ${holidays}) RETURNING id::text`,
          [...params, b.merchant_id],
        )
      : tx.query<{ id: string }>(`UPDATE business_hours SET name = $1, timezone = $2, week_minutes = $3::int4multirange, holidays = ${holidays} WHERE id = $5::uuid RETURNING id::text`, [
          ...params,
          id,
        ]),
  );
  const row = res.rows[0] as { id: string };
  await audit(tx, tr, p, b.merchant_id, "business_hours", row.id, id === undefined ? "created" : "changed");
  return row;
}

export async function savePolicy(tx: Tx, tr: Trace, p: Principal, b: SlaPolicy, id?: string): Promise<{ id: string }> {
  await (id === undefined ? requireLead(tx, p, b.merchant_id) : mayChange(tx, p, "sla_policies", id, b.merchant_id));
  if (b.business_hours_id !== null) {
    // Shared hours serve everybody; a merchant's own serve only that merchant's policies.
    const hours = await tx.query(`SELECT 1 FROM business_hours WHERE id = $1::uuid AND (merchant_id IS NULL OR merchant_id = $2::uuid)`, [b.business_hours_id, b.merchant_id]);
    if (hours.rowCount === 0) {
      throw unprocessable("unknown_business_hours", "business_hours_id names no hours this policy can use");
    }
  }
  const values = [b.name, b.business_hours_id, b.reopen_window_hours, b.auto_solve_pending_days, b.pause_on_pending, b.pause_on_hold, b.warn_percent, b.active];
  const res = await saved("an SLA policy with this name exists", () =>
    id === undefined
      ? tx.query<{ id: string }>(
          `INSERT INTO sla_policies (tenant_id, name, business_hours_id, reopen_window_hours, auto_solve_pending_days, pause_on_pending, pause_on_hold, warn_percent, active, merchant_id)
           VALUES (app_current_tenant(), $1, $2::uuid, $3, $4, $5, $6, $7, $8, $9::uuid) RETURNING id::text`,
          [...values, b.merchant_id],
        )
      : tx.query<{ id: string }>(
          `UPDATE sla_policies SET name = $1, business_hours_id = $2::uuid, reopen_window_hours = $3, auto_solve_pending_days = $4, pause_on_pending = $5,
                  pause_on_hold = $6, warn_percent = $7, active = $8, updated_at = now() WHERE id = $9::uuid RETURNING id::text`,
          [...values, id],
        ),
  );
  const row = res.rows[0] as { id: string };
  // The policy is what was sent: a target no longer in it goes.
  await tx.query(`DELETE FROM sla_targets WHERE policy_id = $1::uuid AND NOT (priority || ' ' || channel) = ANY($2::text[])`, [row.id, b.targets.map((t) => `${t.priority} ${t.channel}`)]);
  for (const t of b.targets) {
    await tx.query(
      `INSERT INTO sla_targets (tenant_id, policy_id, priority, channel, first_response_minutes, next_response_minutes, resolution_minutes)
       VALUES (app_current_tenant(), $1::uuid, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, policy_id, priority, channel) DO UPDATE SET first_response_minutes = EXCLUDED.first_response_minutes,
         next_response_minutes = EXCLUDED.next_response_minutes, resolution_minutes = EXCLUDED.resolution_minutes`,
      [row.id, t.priority, t.channel, t.first_response_minutes, t.next_response_minutes, t.resolution_minutes],
    );
  }
  await audit(tx, tr, p, b.merchant_id, "sla_policy", row.id, id === undefined ? "created" : "changed", { active: b.active });
  return row;
}

export async function saveRule(tx: Tx, tr: Trace, p: Principal, b: RoutingRule, id?: string): Promise<{ id: string }> {
  await (id === undefined ? requireLead(tx, p, b.merchant_id) : mayChange(tx, p, "routing_rules", id, b.merchant_id));
  const values = [b.position, b.name, JSON.stringify(b.conditions), b.strategy, b.target_team, b.target_user_id, b.active];
  const res = await saved("another rule has this position", () =>
    id === undefined
      ? tx.query<{ id: string }>(
          `INSERT INTO routing_rules (tenant_id, position, name, conditions, strategy, target_team, target_user_id, active, merchant_id)
           VALUES (app_current_tenant(), $1, $2, $3::jsonb, $4, $5, $6::uuid, $7, $8::uuid) RETURNING id::text`,
          [...values, b.merchant_id],
        )
      : tx.query<{ id: string }>(
          `UPDATE routing_rules SET position = $1, name = $2, conditions = $3::jsonb, strategy = $4, target_team = $5, target_user_id = $6::uuid, active = $7, updated_at = now()
            WHERE id = $8::uuid RETURNING id::text`,
          [...values, id],
        ),
  );
  const row = res.rows[0] as { id: string };
  await audit(tx, tr, p, b.merchant_id, "routing_rule", row.id, id === undefined ? "created" : "changed", { position: b.position, strategy: b.strategy, active: b.active });
  return row;
}

export async function saveMember(tx: Tx, tr: Trace, p: Principal, b: TeamMember): Promise<TeamMember> {
  await requireLead(tx, p, b.merchant_id);
  await tx.query(
    `INSERT INTO team_members (tenant_id, merchant_id, team, user_id, active) VALUES (app_current_tenant(), $1::uuid, $2, $3::uuid, $4)
     ON CONFLICT (tenant_id, merchant_id, team, user_id) DO UPDATE SET active = EXCLUDED.active, updated_at = now()`,
    [b.merchant_id, b.team, b.user_id, b.active],
  );
  await audit(tx, tr, p, b.merchant_id, "team_member", b.user_id, "changed", { team: b.team, active: b.active });
  return b;
}

// ---------------------------------------------------------------------------- mailboxes

const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"; // without l, o, 0 and 1, which people misread

/** A new address for a merchant to forward its support mail to. Nobody can guess or claim another's. */
export async function createMailbox(tx: Tx, tr: Trace, p: Principal, b: Mailbox, domain: string): Promise<{ id: string; address: string }> {
  await requireLead(tx, p, b.merchant_id);
  const local = `${b.label}-${Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;
  const res = await tx.query<{ id: string }>(
    `INSERT INTO support_mailboxes (tenant_id, merchant_id, local_part, name) VALUES (app_current_tenant(), $1::uuid, $2, $3) RETURNING id::text`,
    [b.merchant_id, local, b.name],
  );
  const { id } = res.rows[0] as { id: string };
  await audit(tx, tr, p, b.merchant_id, "mailbox", id, "created");
  return { id, address: `${local}@${domain}` };
}

export async function switchMailbox(tx: Tx, tr: Trace, p: Principal, id: string, active: boolean): Promise<{ id: string; active: boolean }> {
  const merchantID = await mayChange(tx, p, "support_mailboxes", id);
  await tx.query(`UPDATE support_mailboxes SET active = $2 WHERE id = $1::uuid`, [id, active]);
  await audit(tx, tr, p, merchantID, "mailbox", id, "changed", { active });
  return { id, active };
}

// ---------------------------------------------------------------------------- macros

export async function saveMacro(tx: Tx, tr: Trace, p: Principal, b: Macro, id?: string): Promise<{ id: string }> {
  await (id === undefined ? requireLead(tx, p, b.merchant_id) : mayChange(tx, p, "macros", id, b.merchant_id));
  const values = [b.name, b.body_template, JSON.stringify(b.actions), b.active];
  const res = await saved("a macro with this name exists", () =>
    id === undefined
      ? tx.query<{ id: string }>(
          `INSERT INTO macros (tenant_id, name, body_template, actions, active, merchant_id) VALUES (app_current_tenant(), $1, $2, $3::jsonb, $4, $5::uuid) RETURNING id::text`,
          [...values, b.merchant_id],
        )
      : tx.query<{ id: string }>(`UPDATE macros SET name = $1, body_template = $2, actions = $3::jsonb, active = $4, updated_at = now() WHERE id = $5::uuid RETURNING id::text`, [...values, id]),
  );
  const row = res.rows[0] as { id: string };
  await audit(tx, tr, p, b.merchant_id, "macro", row.id, id === undefined ? "created" : "changed", { active: b.active });
  return row;
}

/** Fills a template. A variable without a value stays visible, so nobody sends a sentence with a hole in it. */
export function render(template: string, values: Partial<Record<(typeof MACRO_VARIABLES)[number], string>>): string {
  return template.replace(/\{\{\s*([a-z.]{1,40})\s*\}\}/g, (all, name: string) => values[name as (typeof MACRO_VARIABLES)[number]] ?? all);
}

/** Applies a macro's actions to the locked ticket, and returns its text as a draft: a person sends it (INV-SUP-3). */
export async function applyMacro(tx: Tx, tr: Trace, p: Principal, t: Ticket, macroID: string): Promise<{ ticket: Ticket; draft: string }> {
  const res = await tx.query<{ body_template: string; actions: unknown[] }>(
    `SELECT body_template, actions FROM macros WHERE id = $1::uuid AND active AND (merchant_id IS NULL OR merchant_id = $2::uuid)`,
    [macroID, t.merchant_id],
  );
  const m = res.rows[0];
  if (m === undefined) {
    throw notFound("macro");
  }
  const actions = m.actions.map((a) => MacroAction.parse(a));
  const actor = actorOf(p);
  let now = t;
  const priority = actions.findLast((a) => a.type === "set_priority");
  now = await triage(
    tx,
    tr,
    now,
    {
      ...(priority === undefined ? {} : { priority: priority.priority }),
      addTags: actions.flatMap((a) => (a.type === "add_tag" ? [a.tag] : [])),
      removeTags: actions.flatMap((a) => (a.type === "remove_tag" ? [a.tag] : [])),
    },
    actor,
  );
  const to = actions.findLast((a) => a.type === "assign");
  if (to !== undefined) {
    now = await assign(tx, tr, p, now, { userID: to.user_id === "me" ? p.id : to.user_id });
  }
  const status = actions.findLast((a) => a.type === "set_status"); // last: solving stops the clocks the others move
  if (status !== undefined) {
    now = await setStatus(tx, tr, now, status.status, actor, { by: "macro" });
  }
  await note(tx, tr, now, "macro_applied", actor, { macro_id: macroID });
  const order = await tx.query<{ order_number: string }>(
    `SELECT r.order_number FROM ticket_links l JOIN order_refs r ON r.tenant_id = l.tenant_id AND r.order_id = l.ref_id
      WHERE l.ticket_id = $1::uuid AND l.kind = 'order' AND l.unlinked_at IS NULL ORDER BY l.linked_at LIMIT 1`,
    [t.id],
  );
  const number = order.rows[0]?.order_number;
  return { ticket: now, draft: render(m.body_template, { "ticket.number": now.number.toString(), ...(number === undefined ? {} : { "order.number": number }) }) };
}

// ---------------------------------------------------------------------------- reading

/** Everything that applies to a merchant: its own settings and the shared ones. */
export async function settingsOf(tx: Tx, merchantID: string, domain: string): Promise<unknown> {
  const applies = `(merchant_id = $1::uuid OR merchant_id IS NULL)`;
  const rows = async (sql: string, ...more: unknown[]) => (await tx.query(sql, [merchantID, ...more])).rows as unknown[];
  return {
    business_hours: await rows(`SELECT h.id::text, h.merchant_id::text, h.name, ${HOURS} FROM business_hours h WHERE ${applies} ORDER BY name`),
    sla_policies: await rows(
      `SELECT p.id::text, p.merchant_id::text, p.name, p.business_hours_id::text, p.reopen_window_hours, p.auto_solve_pending_days, p.pause_on_pending, p.pause_on_hold,
              p.warn_percent, p.active,
              (SELECT coalesce(jsonb_agg(to_jsonb(t) - 'tenant_id' - 'policy_id' ORDER BY t.channel, t.priority), '[]') FROM sla_targets t WHERE t.policy_id = p.id) AS targets
         FROM sla_policies p WHERE ${applies} ORDER BY p.name`,
    ),
    routing_rules: await rows(
      `SELECT id::text, merchant_id::text, position, name, conditions, strategy, target_team, target_user_id::text, active FROM routing_rules WHERE ${applies} ORDER BY merchant_id IS NULL, position`,
    ),
    teams: await rows(`SELECT team, user_id::text, active FROM team_members WHERE merchant_id = $1::uuid ORDER BY team, user_id`),
    macros: await rows(`SELECT id::text, merchant_id::text, name, body_template, actions, active FROM macros WHERE ${applies} ORDER BY name`),
    mailboxes: await rows(`SELECT id::text, name, local_part || '@' || $2 AS address, active FROM support_mailboxes WHERE merchant_id = $1::uuid ORDER BY id`, domain),
  };
}
