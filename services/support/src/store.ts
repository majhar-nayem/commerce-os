// Reading and changing tickets in the caller's transaction. Every change locks the ticket first (§8.15), so
// a ticket's messages, clocks, links and actions change one at a time, and each event carries a new version.
import { constraintOf, sqlState, type Tx } from "@commerceos/runtime";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { conflict, notFound, type Actor } from "./model.js";

export type Status = "new" | "open" | "pending" | "on_hold" | "solved" | "closed" | "merged";
export type Channel = "email" | "chat" | "web_form" | "phone" | "api";
export type Priority = "low" | "normal" | "high" | "urgent";
export type LinkKind = "order" | "payment_intent" | "order_refund" | "return" | "shipment" | "exception";

export interface Ticket {
  id: string;
  number: bigint;
  merchant_id: string;
  channel: Channel;
  status: Status;
  priority: Priority;
  customer_id: string | null;
  has_email: boolean;
  assignee_user_id: string | null;
  team: string | null;
  tags: string[];
  language: string | null;
  sla_policy_id: string | null;
  merged_into_id: string | null;
  follow_up_of_id: string | null;
  first_responded_at: Date | null;
  solved_at: Date | null;
  closed_at: Date | null;
  timer_at: Date | null;
  created_at: Date;
  updated_at: Date;
  version: bigint;
}

export const TICKET = `id::text, number, merchant_id::text, channel, status, priority, requester_customer_id::text AS customer_id,
  requester_email_hmac IS NOT NULL AS has_email, assignee_user_id::text, team, tags, language, sla_policy_id::text, merged_into_id::text,
  follow_up_of_id::text, first_responded_at, solved_at, closed_at, timer_at, created_at, updated_at, version`;

export async function loadTicket(tx: Tx, id: string): Promise<Ticket | undefined> {
  return (await tx.query<Ticket>(`SELECT ${TICKET} FROM tickets WHERE id = $1::uuid`, [id])).rows[0];
}

/** NO KEY UPDATE, as the message guard takes it: rows that only refer to the ticket do not wait for it. */
export async function lockTicket(tx: Tx, id: string): Promise<Ticket | undefined> {
  return (await tx.query<Ticket>(`SELECT ${TICKET} FROM tickets WHERE id = $1::uuid FOR NO KEY UPDATE`, [id])).rows[0];
}

export async function mustLock(tx: Tx, id: string): Promise<Ticket> {
  const t = await lockTicket(tx, id);
  if (t === undefined) {
    throw notFound("ticket");
  }
  return t;
}

/** The ticket a merged one ended up in, locked. Merges form no cycle (INV-SUP-2), so this ends. */
export async function lockFinal(tx: Tx, id: string): Promise<Ticket> {
  let t = await loadTicket(tx, id);
  for (let hops = 0; t !== undefined && hops < 100; hops++) {
    if (t.merged_into_id === null) {
      const locked = await mustLock(tx, t.id);
      if (locked.merged_into_id === null) {
        return locked;
      }
      t = locked; // merged while this waited for it
    }
    t = await loadTicket(tx, t.merged_into_id as string);
  }
  throw notFound("ticket");
}

/** This ticket and every ticket merged into it: whose messages and links its thread shows (WF-35 A5). */
export async function family(tx: Tx, id: string): Promise<string[]> {
  const res = await tx.query<{ id: string }>(
    `WITH RECURSIVE f(id) AS (
       SELECT $1::uuid UNION SELECT t.id FROM tickets t JOIN f ON t.merged_into_id = f.id)
     SELECT id::text FROM f`,
    [id],
  );
  return res.rows.map((r) => r.id);
}

type Column = "status" | "priority" | "assignee_user_id" | "team" | "tags" | "language" | "merged_into_id" | "timer_at" | "sla_policy_id";

/** Changes the locked ticket and returns it at its next version. With no columns, only the version moves. */
export async function change(tx: Tx, id: string, set: Partial<Record<Column, unknown>> = {}): Promise<Ticket> {
  const cols = Object.keys(set) as Column[];
  const res = await tx.query<Ticket>(`UPDATE tickets SET updated_at = now()${cols.map((c, i) => `, ${c} = $${i + 2}`).join("")} WHERE id = $1::uuid RETURNING ${TICKET}`, [
    id,
    ...cols.map((c) => set[c]),
  ]);
  const t = res.rows[0];
  if (t === undefined) {
    throw notFound("ticket");
  }
  return t;
}

/** Refuses a write based on a version the ticket has left behind (WF-35: the second agent reloads). */
export function requireVersion(t: Ticket, version: bigint | undefined): void {
  if (version !== undefined && version !== t.version) {
    throw conflict("version_conflict", "the ticket changed since it was read: reload it", { version: t.version.toString() });
  }
}

export function requireLive(t: Ticket): void {
  if (t.status === "merged") {
    throw conflict("ticket_merged", "the ticket was merged: work on the one it was merged into", { merged_into_id: t.merged_into_id });
  }
  if (t.status === "closed") {
    throw conflict("ticket_closed", "the ticket is closed: the customer's next message starts a new one");
  }
}

/** The timeline entry, and the audit entry when a person or an API key did it (WF-15). Identifiers and codes only. */
export async function note(tx: Tx, tr: Trace, t: Pick<Ticket, "id" | "merchant_id">, kind: string, actor: Actor, payload: Record<string, unknown> = {}): Promise<void> {
  await tx.query(`INSERT INTO ticket_events (tenant_id, ticket_id, merchant_id, kind, actor, payload) VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4, $5::jsonb)`, [
    t.id,
    t.merchant_id,
    kind,
    `${actor.type}:${actor.id}`,
    JSON.stringify(payload, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
  ]);
  if (actor.type === "user" || actor.type === "api_key") {
    await events.audit(tx, tr, t.merchant_id, actor, { action: `ticket.${kind}`, subjectType: "ticket", subjectID: t.id, details: payload });
  }
}

// ---------------------------------------------------------------------------- links (SUP-1)

export interface Link {
  ticket_id: string;
  kind: LinkKind;
  ref_id: string;
  linked_by: string;
  linked_at: Date;
}

export async function linksOf(tx: Tx, ticketIDs: readonly string[]): Promise<Link[]> {
  const res = await tx.query<Link>(
    `SELECT ticket_id::text, kind, ref_id::text, linked_by::text, linked_at FROM ticket_links
      WHERE ticket_id = ANY($1::uuid[]) AND unlinked_at IS NULL ORDER BY linked_at, ref_id`,
    [ticketIDs],
  );
  return res.rows;
}

/** Links a record to the locked ticket. An existing link is left alone; one that was removed stays removed. */
export async function link(tx: Tx, tr: Trace, t: Ticket, kind: LinkKind, refID: string, by: string, actor: Actor): Promise<Ticket> {
  const res = await tx.query(
    `INSERT INTO ticket_links (tenant_id, ticket_id, merchant_id, kind, ref_id, linked_by)
     VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4::uuid, $5::uuid) ON CONFLICT DO NOTHING`,
    [t.id, t.merchant_id, kind, refID, by],
  );
  if (res.rowCount === 0) {
    const live = await tx.query(`SELECT 1 FROM ticket_links WHERE ticket_id = $1::uuid AND kind = $2 AND ref_id = $3::uuid AND unlinked_at IS NULL`, [t.id, kind, refID]);
    if (live.rowCount === 0 && actor.type === "user") {
      throw conflict("link_removed", "this link was removed from the ticket, which is final");
    }
    return t;
  }
  const now = await change(tx, t.id);
  await events.ticketLinked(tx, tr, now, { kind, refID, linked: true });
  await note(tx, tr, now, "linked", actor, { kind, ref_id: refID });
  return now;
}

export async function unlink(tx: Tx, tr: Trace, t: Ticket, kind: LinkKind, refID: string, by: string, actor: Actor): Promise<Ticket> {
  const res = await tx.query(
    `UPDATE ticket_links SET unlinked_by = $4::uuid, unlinked_at = now()
      WHERE ticket_id = $1::uuid AND kind = $2 AND ref_id = $3::uuid AND unlinked_at IS NULL`,
    [t.id, kind, refID, by],
  );
  if (res.rowCount === 0) {
    throw notFound("link");
  }
  const now = await change(tx, t.id);
  await events.ticketLinked(tx, tr, now, { kind, refID, linked: false });
  await note(tx, tr, now, "unlinked", actor, { kind, ref_id: refID });
  return now;
}
