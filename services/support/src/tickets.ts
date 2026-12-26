// The life of a ticket (WF-34, WF-35): created by a customer's message, routed, answered by people, solved,
// reopened or continued, merged. Each function runs in the caller's transaction, which names its principal.
//
// Text goes one way only: redact, seal, store (`addMessage` and `createTicket` are the only two writers).
import type { Tx } from "@commerceos/runtime";
import { createHash } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import { canWork, LEADS, requireUser, rolesOver } from "./access.js";
import type { Config } from "./config.js";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { actorOf, conflict, forbidden, SYSTEM, unprocessable, type Actor, type Principal } from "./model.js";
import { emailHash, normaliseEmail, seal } from "./pii.js";
import { redact, REDACTOR_VERSION } from "./redactor.js";
import { nextInTeam, route } from "./routing.js";
import { Clocks, policyFor } from "./sla.js";
import { change, link, linksOf, lockFinal, mustLock, note, requireLive, requireVersion, TICKET, type Channel, type Priority, type Status, type Ticket } from "./store.js";

export type Keys = Pick<Config, "piiKeys" | "lookupKey">;

/** What a message is stored with. A longer one is cut after redaction, so a cut never hides half a card number. */
export const MAX_BODY = 50_000;
export const MAX_SUBJECT = 300;
const CUT = "\n[message cut: it was too long]";

export interface Attachment {
  content_type: string;
  size: number;
}

/** Redacts and cuts free text. A name for nothing: an empty result is stored as a note that it was empty. */
export function clean(text: string, max: number): { text: string; count: number } {
  // Control characters go first: taken out afterwards, they would join digits the redactor saw apart.
  // biome-ignore lint: control characters are what is being removed
  const r = redact(text.replaceAll(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u0084\u0086-\u009f]/g, ""));
  const t = r.text.trim();
  if (t === "") {
    return { text: "[empty]", count: r.count };
  }
  return { text: t.length > max ? `${t.slice(0, max - CUT.length)}${max > 1_000 ? CUT : ""}` : t, count: r.count };
}

// ---------------------------------------------------------------------------- messages

interface NewMessage {
  direction: "inbound" | "outbound" | "internal_note";
  authorType: "customer" | "agent" | "system";
  authorID: string | null;
  sentBy?: string;
  draftedBy?: string;
  supersedes?: string;
  body: string;
  /** Places already removed elsewhere in the same message (its subject). */
  redactions?: number;
  attachments?: Attachment[];
  senderVerified?: boolean;
  autoSubmitted?: boolean;
}

export interface MessageRef {
  id: string;
  created_at: Date;
  redactions: number;
}

/** Redacts, seals and appends one message to the locked ticket, and announces it. */
async function addMessage(tx: Tx, tr: Trace, keys: Keys, t: Ticket, m: NewMessage, actor: Actor): Promise<{ ticket: Ticket; message: MessageRef }> {
  const id = uuidv7();
  const body = clean(m.body, MAX_BODY);
  const { keyRef, sealed } = seal(keys.piiKeys, tr.tenantID, "body", id, body.text);
  const redactions = body.count + (m.redactions ?? 0);
  const res = await tx.query<{ created_at: Date }>(
    `INSERT INTO ticket_messages (tenant_id, id, ticket_id, merchant_id, direction, author_type, author_id, drafted_by, sent_by_user_id,
                                  body_ciphertext, body_key_ref, body_sha256, redactor_version, redactions, attachments, supersedes_id,
                                  sender_verified, auto_submitted)
     VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7, $8::uuid, $9, $10, $11, $12, $13, $14::jsonb, $15::uuid, $16, $17)
     RETURNING created_at`,
    [
      id,
      t.id,
      t.merchant_id,
      m.direction,
      m.authorType,
      m.authorID,
      m.draftedBy ?? null,
      m.sentBy ?? null,
      sealed,
      keyRef,
      // Of the ciphertext: a hash of the text itself would let a short message be guessed.
      createHash("sha256").update(sealed).digest(),
      REDACTOR_VERSION,
      redactions,
      JSON.stringify(m.attachments ?? []),
      m.supersedes ?? null,
      m.senderVerified ?? null,
      m.autoSubmitted ?? false,
    ],
  );
  const now = await change(tx, t.id);
  await events.messageAdded(tx, tr, now, { id, direction: m.direction, aiDrafted: m.draftedBy?.startsWith("ai:") === true });
  const kind = m.direction === "inbound" ? "message_received" : m.direction === "outbound" ? "replied" : "note_added";
  await note(tx, tr, now, kind, actor, { message_id: id, ...(redactions > 0 ? { redactions } : {}), ...(m.draftedBy === undefined ? {} : { drafted_by: m.draftedBy }) });
  return { ticket: now, message: { id, created_at: (res.rows[0] as { created_at: Date }).created_at, redactions } };
}

// ---------------------------------------------------------------------------- creation

export interface NewTicket {
  merchantID: string;
  channel: Channel;
  customerID: string | null;
  email: string | null;
  subject: string;
  body: string;
  priority?: Priority;
  tags?: string[];
  language?: string | null;
  followUpOf?: string;
  attachments?: Attachment[];
  senderVerified?: boolean;
  autoSubmitted?: boolean;
}

/** Opens a ticket with the customer's first message, starts its clocks and routes it. */
export async function createTicket(tx: Tx, tr: Trace, keys: Keys, n: NewTicket, actor: Actor): Promise<{ ticket: Ticket; message: MessageRef }> {
  const id = uuidv7();
  const subject = clean(n.subject.replaceAll(/\s+/g, " "), MAX_SUBJECT);
  const s = seal(keys.piiKeys, tr.tenantID, "subject", id, subject.text);
  const email = n.email === null ? null : normaliseEmail(n.email);
  const res = await tx.query<Ticket>(
    `INSERT INTO tickets (tenant_id, id, merchant_id, channel, requester_customer_id, requester_email_ciphertext, requester_email_hmac, pii_key_ref,
                          subject_ciphertext, priority, tags, language, sla_policy_id, follow_up_of_id)
     VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7, $8, $9, $10, $11, $12::uuid, $13::uuid) RETURNING ${TICKET}`,
    [
      id,
      n.merchantID,
      n.channel,
      n.customerID,
      email === null ? null : seal(keys.piiKeys, tr.tenantID, "email", id, email).sealed,
      email === null ? null : emailHash(keys.lookupKey, tr.tenantID, email),
      s.keyRef,
      s.sealed,
      n.priority ?? "normal",
      n.tags ?? [],
      n.language ?? null,
      await policyFor(tx, n.merchantID),
      n.followUpOf ?? null,
    ],
  );
  let t = res.rows[0] as Ticket;
  await events.ticketCreated(tx, tr, t);
  await note(tx, tr, t, "created", actor, { channel: t.channel, ...(n.followUpOf === undefined ? {} : { follow_up_of_id: n.followUpOf }) });
  const added = await addMessage(
    tx,
    tr,
    keys,
    t,
    {
      direction: "inbound",
      authorType: "customer",
      authorID: n.customerID,
      body: n.body,
      redactions: subject.count,
      ...(n.attachments === undefined ? {} : { attachments: n.attachments }),
      ...(n.senderVerified === undefined ? {} : { senderVerified: n.senderVerified }),
      ...(n.autoSubmitted === undefined ? {} : { autoSubmitted: n.autoSubmitted }),
    },
    actor,
  );
  t = added.ticket;
  await (await Clocks.of(tx, tr, t)).start(t, "first_response", "resolution");
  const r = await route(tx, t);
  if (r !== undefined) {
    t = await setAssignee(tx, tr, t, { userID: r.userID, team: r.team }, SYSTEM, { rule_id: r.ruleID });
  }
  return { ticket: t, message: added.message };
}

// ---------------------------------------------------------------------------- the customer writes again

export interface Inbound {
  customerID: string | null;
  email: string | null;
  subject: string;
  body: string;
  language?: string | null;
  attachments?: Attachment[];
  senderVerified?: boolean;
  autoSubmitted?: boolean;
}

/**
 * Adds the customer's message to their ticket, or to the one it was merged into. A pending ticket opens
 * again, and so does a solved one inside its reopen window; after that a new ticket continues it (WF-34 A4).
 */
export async function customerWrote(tx: Tx, tr: Trace, keys: Keys, ticketID: string, m: Inbound, channel: Channel, actor: Actor): Promise<{ ticket: Ticket; message: MessageRef }> {
  let t = await lockFinal(tx, ticketID);
  const { rows } = await tx.query<{ over: boolean }>(`SELECT $1::timestamptz <= now() AS over`, [t.timer_at]);
  const over = t.status === "closed" || (t.status === "solved" && rows[0]?.over !== false);
  if (over && m.autoSubmitted !== true) {
    // One new ticket continues the old one, however often the customer writes to the old one.
    // A merged one may lead back here, and would do so forever.
    const next = await tx.query<{ id: string }>(`SELECT id::text FROM tickets WHERE follow_up_of_id = $1::uuid AND status <> 'merged' ORDER BY id DESC LIMIT 1`, [t.id]);
    if (next.rows[0] !== undefined) {
      return customerWrote(tx, tr, keys, next.rows[0].id, m, channel, actor);
    }
    return createTicket(tx, tr, keys, { ...m, merchantID: t.merchant_id, channel, followUpOf: t.id, priority: t.priority, tags: t.tags, language: m.language ?? t.language }, actor);
  }
  if (t.status === "closed") {
    throw conflict("ticket_closed", "an automatic answer to a closed ticket is dropped");
  }
  const added = await addMessage(
    tx,
    tr,
    keys,
    t,
    {
      direction: "inbound",
      authorType: "customer",
      authorID: m.customerID,
      body: m.body,
      ...(m.attachments === undefined ? {} : { attachments: m.attachments }),
      ...(m.senderVerified === undefined ? {} : { senderVerified: m.senderVerified }),
      ...(m.autoSubmitted === undefined ? {} : { autoSubmitted: m.autoSubmitted }),
    },
    actor,
  );
  t = added.ticket;
  if (m.autoSubmitted !== true) {
    if (t.status === "pending" || t.status === "solved") {
      t = await step(tx, tr, t, "open", SYSTEM, { by: "customer_reply" });
    }
    if (t.first_responded_at !== null) {
      const clocks = await Clocks.of(tx, tr, t);
      await clocks.start(t, "next_response");
      if (t.status === "on_hold") {
        await clocks.waiting("on_hold");
      }
      t = await reload(tx, t);
    }
  }
  return { ticket: t, message: added.message };
}

const reload = (tx: Tx, t: Ticket) => mustLock(tx, t.id);

// ---------------------------------------------------------------------------- status

/** What the status graph allows in one step (ticket_status_transitions). */
const EDGES: Record<Status, readonly Status[]> = {
  new: ["open", "merged"],
  open: ["pending", "on_hold", "solved", "merged"],
  pending: ["open", "solved", "merged"],
  on_hold: ["open", "merged"],
  solved: ["open", "closed"],
  closed: [],
  merged: [],
};

/** One step along the graph, with its clocks, its timer and its event. */
export async function step(tx: Tx, tr: Trace, t: Ticket, to: Exclude<Status, "merged">, actor: Actor, why: Record<string, unknown> = {}): Promise<Ticket> {
  const clocks = await Clocks.of(tx, tr, t);
  if (to === "pending" || to === "on_hold") {
    await clocks.waiting(to);
  } else if (to === "solved") {
    await clocks.solved();
  } else if (to === "open" && (t.status === "pending" || t.status === "on_hold")) {
    await clocks.working();
  }
  const now = await change(tx, t.id, { status: to, timer_at: clocks.timerFor(to) });
  if (t.status === "solved" && to === "open") {
    // Solved without a word and opened again: the customer still waits for the first one.
    await clocks.start(now, "resolution", ...(now.first_responded_at === null ? (["first_response"] as const) : []));
  }
  await events.statusChanged(tx, tr, now, t.status);
  await note(tx, tr, now, "status_changed", actor, { from: t.status, to, ...why });
  return now;
}

/** Moves the ticket to a status a person asked for, through `open` where the graph needs it. */
export async function setStatus(tx: Tx, tr: Trace, t: Ticket, to: "open" | "pending" | "on_hold" | "solved", actor: Actor, why: Record<string, unknown> = {}): Promise<Ticket> {
  requireLive(t);
  if (t.status === to) {
    return t;
  }
  if (EDGES[t.status].includes(to)) {
    return step(tx, tr, t, to, actor, why);
  }
  if (t.status === "solved") {
    throw conflict("ticket_solved", "the ticket is solved: open it again first");
  }
  return step(tx, tr, await step(tx, tr, t, "open", actor, why), to, actor, why);
}

/** What the ticket's timer does when it is due: an unanswered pending ticket is solved, a solved one closed. */
export async function timeUp(tx: Tx, tr: Trace, id: string): Promise<void> {
  const t = await mustLock(tx, id);
  const due = await tx.query(`SELECT 1 FROM tickets WHERE id = $1::uuid AND timer_at <= now()`, [id]);
  if (due.rowCount === 0) {
    return; // somebody acted meanwhile
  }
  if (t.status === "pending") {
    await step(tx, tr, t, "solved", SYSTEM, { by: "no_answer" });
  } else if (t.status === "solved") {
    await step(tx, tr, t, "closed", SYSTEM, { by: "reopen_window_over" });
  }
}

// ---------------------------------------------------------------------------- assignment

async function setAssignee(tx: Tx, tr: Trace, t: Ticket, to: { userID: string | null; team: string | null }, actor: Actor, why: Record<string, unknown> = {}): Promise<Ticket> {
  if (t.assignee_user_id === to.userID && t.team === to.team) {
    return t;
  }
  const now = await change(tx, t.id, { assignee_user_id: to.userID, team: to.team });
  await events.ticketAssigned(tx, tr, now);
  await note(tx, tr, now, "assigned", actor, { user_id: to.userID, team: to.team, from_user_id: t.assignee_user_id, ...why });
  return to.userID !== null && now.status === "new" ? step(tx, tr, now, "open", actor, { by: "assignment" }) : now;
}

/**
 * Gives the ticket to a person or a team, or to nobody. An agent takes a free ticket or passes on their
 * own; taking somebody else's needs a lead.
 */
export async function assign(tx: Tx, tr: Trace, p: Principal, t: Ticket, to: { userID: string | null } | { team: string }): Promise<Ticket> {
  requireUser(p);
  requireLive(t);
  if (t.assignee_user_id !== null && t.assignee_user_id !== p.id) {
    const held = await rolesOver(tx, p.type, p.id, t.merchant_id);
    if (!held.some((r) => (LEADS as readonly string[]).includes(r))) {
      throw forbidden("the ticket is somebody else's: they or a support_lead can pass it on");
    }
  }
  if ("team" in to) {
    const known = await tx.query(`SELECT 1 FROM team_members WHERE merchant_id = $1::uuid AND team = $2 AND active LIMIT 1`, [t.merchant_id, to.team]);
    if (known.rowCount === 0) {
      throw unprocessable("unknown_team", "the merchant has no such team, or nobody is in it");
    }
    return setAssignee(tx, tr, t, { userID: await nextInTeam(tx, t.merchant_id, to.team, "round_robin"), team: to.team }, actorOf(p));
  }
  if (to.userID !== null && !(await canWork(tx, to.userID, t.merchant_id))) {
    throw unprocessable("not_an_agent", "that user has no support role for this merchant");
  }
  return setAssignee(tx, tr, t, { userID: to.userID, team: t.team }, actorOf(p));
}

// ---------------------------------------------------------------------------- triage

export interface Triage {
  priority?: Priority | undefined;
  addTags?: string[] | undefined;
  removeTags?: string[] | undefined;
  language?: string | null | undefined;
}

export async function triage(tx: Tx, tr: Trace, t: Ticket, c: Triage, actor: Actor): Promise<Ticket> {
  requireLive(t);
  const tags = [...new Set([...t.tags.filter((x) => !(c.removeTags ?? []).includes(x)), ...(c.addTags ?? [])])];
  if (tags.length > 20) {
    throw unprocessable("too_many_tags", "a ticket has at most 20 tags");
  }
  const set: Record<string, unknown> = {};
  const why: Record<string, unknown> = {};
  if (c.priority !== undefined && c.priority !== t.priority) {
    set.priority = c.priority;
    why.priority = { from: t.priority, to: c.priority };
  }
  if (tags.length !== t.tags.length || tags.some((x) => !t.tags.includes(x))) {
    set.tags = tags;
    why.tags = { added: tags.filter((x) => !t.tags.includes(x)), removed: t.tags.filter((x) => !tags.includes(x)) };
  }
  if (c.language !== undefined && c.language !== t.language) {
    set.language = c.language;
    why.language = c.language;
  }
  if (Object.keys(set).length === 0) {
    return t;
  }
  let now = await change(tx, t.id, set);
  if (set.priority !== undefined) {
    await (await Clocks.of(tx, tr, now)).retarget(now);
    now = await change(tx, t.id);
  }
  await events.ticketChanged(tx, tr, now);
  await note(tx, tr, now, "triaged", actor, why);
  return now;
}

// ---------------------------------------------------------------------------- replies and notes

/** A reply by the signed-in person (INV-SUP-3), queued for delivery with it. */
export async function reply(
  tx: Tx,
  tr: Trace,
  keys: Keys,
  p: Principal,
  t: Ticket,
  r: { body: string; draftedBy?: string | undefined; status?: "open" | "pending" | "on_hold" | "solved" | undefined },
): Promise<{ ticket: Ticket; message: MessageRef }> {
  requireUser(p);
  requireLive(t);
  const actor = actorOf(p);
  const added = await addMessage(
    tx,
    tr,
    keys,
    t,
    { direction: "outbound", authorType: "agent", authorID: p.id, sentBy: p.id, body: r.body, ...(r.draftedBy === undefined ? {} : { draftedBy: r.draftedBy }) },
    actor,
  );
  await tx.query(
    `INSERT INTO message_deliveries (tenant_id, message_id, ticket_id, merchant_id, status, finished_at)
     VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3::uuid, $4, CASE WHEN $4 = 'skipped' THEN now() END)`,
    [added.message.id, t.id, t.merchant_id, t.has_email ? "queued" : "skipped"],
  );
  await (await Clocks.of(tx, tr, added.ticket)).replied();
  let now = await reload(tx, added.ticket);
  if (now.assignee_user_id === null) {
    now = await setAssignee(tx, tr, now, { userID: p.id, team: now.team }, actor, { by: "first_reply" });
  } else if (now.status === "new") {
    now = await step(tx, tr, now, "open", actor, { by: "reply" });
  }
  if (r.status !== undefined) {
    now = await setStatus(tx, tr, now, r.status, actor, { by: "reply" });
  }
  return { ticket: now, message: added.message };
}

export async function addNote(
  tx: Tx,
  tr: Trace,
  keys: Keys,
  p: Principal,
  t: Ticket,
  n: { body: string; supersedes?: string | undefined; draftedBy?: string | undefined },
): Promise<{ ticket: Ticket; message: MessageRef }> {
  requireUser(p);
  requireLive(t);
  if (n.supersedes !== undefined) {
    const prior = await tx.query<{ direction: string; sent_by_user_id: string; replaced: boolean }>(
      `SELECT m.direction, m.sent_by_user_id::text, EXISTS (SELECT 1 FROM ticket_messages s WHERE s.supersedes_id = m.id) AS replaced
         FROM ticket_messages m WHERE m.id = $1::uuid AND m.ticket_id = $2::uuid`,
      [n.supersedes, t.id],
    );
    const m = prior.rows[0];
    if (m === undefined || m.direction !== "internal_note" || m.sent_by_user_id !== p.id) {
      throw unprocessable("not_your_note", "only your own note on this ticket can be edited: a sent reply is corrected by another reply");
    }
    if (m.replaced) {
      throw conflict("note_superseded", "that note was edited already: edit the latest one");
    }
  }
  return addMessage(
    tx,
    tr,
    keys,
    t,
    {
      direction: "internal_note",
      authorType: "agent",
      authorID: p.id,
      sentBy: p.id,
      body: n.body,
      ...(n.supersedes === undefined ? {} : { supersedes: n.supersedes }),
      ...(n.draftedBy === undefined ? {} : { draftedBy: n.draftedBy }),
    },
    actorOf(p),
  );
}

// ---------------------------------------------------------------------------- merge (INV-SUP-2)

/**
 * Merges the source into the target for good. Both must come from the same person: the target's requester
 * reads its whole thread, so a merge of two people's tickets would show one of them the other's messages.
 * The same account, or for tickets without one the same address: an address an account gave is only a claim.
 */
export async function merge(tx: Tx, tr: Trace, p: Principal, sourceID: string, targetID: string, version?: bigint): Promise<{ source: Ticket; target: Ticket }> {
  requireUser(p);
  if (sourceID === targetID) {
    throw unprocessable("same_ticket", "a ticket cannot be merged into itself");
  }
  const locked = new Map<string, Ticket>();
  for (const id of [sourceID, targetID].sort()) {
    locked.set(id, await mustLock(tx, id)); // one order for every merge, so two opposite ones do not deadlock
  }
  const source = locked.get(sourceID) as Ticket;
  const target = locked.get(targetID) as Ticket;
  if (!(await rolesOver(tx, p.type, p.id, source.merchant_id)).some((r) => (LEADS as readonly string[]).includes(r))) {
    throw forbidden("a merge is permanent: it needs support_lead or admin for the merchant");
  }
  requireVersion(source, version);
  if (source.merchant_id !== target.merchant_id) {
    throw unprocessable("other_merchant", "tickets are merged only within one merchant");
  }
  requireLive(source);
  requireLive(target);
  if (source.status === "solved") {
    throw conflict("ticket_solved", "a solved ticket is not merged: open it again first");
  }
  const same = await tx.query(
    `SELECT 1 FROM tickets a JOIN tickets b ON b.tenant_id = a.tenant_id
      WHERE a.id = $1::uuid AND b.id = $2::uuid
        AND a.requester_customer_id IS NOT DISTINCT FROM b.requester_customer_id
        AND (a.requester_customer_id IS NOT NULL OR a.requester_email_hmac = b.requester_email_hmac)`,
    [sourceID, targetID],
  );
  if (same.rowCount === 0) {
    throw unprocessable("other_requester", "the tickets come from different people: a merge would show one of them the other's messages");
  }
  const clocks = await Clocks.of(tx, tr, source);
  await clocks.cancelAll();
  const actor = actorOf(p);
  const merged = await change(tx, source.id, { status: "merged", merged_into_id: target.id, timer_at: null });
  await events.statusChanged(tx, tr, merged, source.status);
  await note(tx, tr, merged, "merged", actor, { into: target.id });
  await note(tx, tr, target, "merged_in", actor, { from: source.id });
  // The work goes on there, so what the source was about can be acted on and removed there. The source keeps
  // its own, as history. A link somebody removed from the target stays removed.
  let now = target;
  const had = new Set((await tx.query<{ l: string }>(`SELECT kind || ref_id AS l FROM ticket_links WHERE ticket_id = $1::uuid`, [target.id])).rows.map((x) => x.l));
  for (const l of await linksOf(tx, [source.id])) {
    if (!had.has(l.kind + l.ref_id)) {
      now = await link(tx, tr, now, l.kind, l.ref_id, p.id, actor);
    }
  }
  return { source: merged, target: now };
}

/** Links the customer's own order when the message named one; anybody else's is not linked (WF-34 A6). */
export async function linkOwnOrder(tx: Tx, tr: Trace, t: Ticket, orderID: string): Promise<Ticket> {
  const own = await tx.query(`SELECT 1 FROM order_refs WHERE order_id = $1::uuid AND merchant_id = $2::uuid AND customer_id = $3::uuid`, [orderID, t.merchant_id, t.customer_id]);
  if (own.rowCount === 0) {
    await note(tx, tr, t, "order_not_linked", SYSTEM, { order_id: orderID }); // the agent decides after checking who asks
    return t;
  }
  return link(tx, tr, t, "order", orderID, t.customer_id as string, { type: "customer", id: t.customer_id as string });
}
