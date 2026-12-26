// What each reader sees of a ticket: staff everything but the requester's address (which has its own logged
// route), the customer their own conversation, ai the words without the people, dispatcher only identifiers.
import type { Tx } from "@commerceos/runtime";
import { actionsOf } from "./actions.js";
import { notFound } from "./model.js";
import { emailHash, open, ticketToken, type Field } from "./pii.js";
import { mask } from "./redactor.js";
import type { FindTickets, ListTickets } from "./schemas.js";
import { CLOCK, type Clock } from "./sla.js";
import { family, linksOf, loadTicket, TICKET, type Ticket } from "./store.js";
import type { Keys } from "./tickets.js";

const MAX = "ffffffff-ffff-ffff-ffff-ffffffffffff";
/** A longer thread is read from its end: the oldest messages are left out and `truncated` says so. */
const MAX_MESSAGES = 500;

export const ERASED = "[erased]";

/** Opens a sealed value, or says it is gone when its key is: erasure destroys keys, and the ticket stays (CU-1). */
function reveal(keys: Keys, keyRef: string, tenantID: string, field: Field, id: string, sealed: Buffer): string {
  return keys.piiKeys.some((k) => k.ref === keyRef) ? open(keys.piiKeys, keyRef, tenantID, field, id, sealed) : ERASED;
}

type Row = Ticket & { subject_ciphertext: Buffer; pii_key_ref: string };
const ROW = `${TICKET}, subject_ciphertext, pii_key_ref`;

function withSubject(keys: Keys, tenantID: string, r: Row): Ticket & { subject: string } {
  const { subject_ciphertext, pii_key_ref, ...t } = r;
  return { ...t, subject: reveal(keys, pii_key_ref, tenantID, "subject", t.id, subject_ciphertext) };
}

export async function subjectOf(tx: Tx, keys: Keys, tenantID: string, id: string): Promise<string> {
  const r = (await tx.query<Row>(`SELECT ${ROW} FROM tickets WHERE id = $1::uuid`, [id])).rows[0];
  if (r === undefined) {
    throw notFound("ticket");
  }
  return withSubject(keys, tenantID, r).subject;
}

// ---------------------------------------------------------------------------- the thread

export interface Message {
  id: string;
  ticket_id: string;
  direction: "inbound" | "outbound" | "internal_note";
  author_type: string;
  author_id: string | null;
  drafted_by: string | null;
  sent_by_user_id: string | null;
  body: string;
  redactions: number;
  attachments: unknown[];
  supersedes_id: string | null;
  superseded: boolean;
  sender_verified: boolean | null;
  auto_submitted: boolean;
  delivery: string | null;
  created_at: Date;
}

/** The messages of a ticket and of those merged into it, oldest first. */
async function thread(tx: Tx, keys: Keys, tenantID: string, ticketIDs: readonly string[], notes: boolean): Promise<{ messages: Message[]; truncated: boolean }> {
  const res = await tx.query<Omit<Message, "body"> & { body_ciphertext: Buffer; body_key_ref: string }>(
    `SELECT m.id::text, m.ticket_id::text, m.direction, m.author_type, m.author_id::text, m.drafted_by, m.sent_by_user_id::text, m.body_ciphertext, m.body_key_ref,
            m.redactions, m.attachments, m.supersedes_id::text, m.sender_verified, m.auto_submitted, d.status AS delivery, m.created_at,
            EXISTS (SELECT 1 FROM ticket_messages s WHERE s.tenant_id = m.tenant_id AND s.supersedes_id = m.id) AS superseded
       FROM ticket_messages m LEFT JOIN message_deliveries d ON d.tenant_id = m.tenant_id AND d.message_id = m.id
      WHERE m.ticket_id = ANY($1::uuid[]) ${notes ? "" : "AND m.direction <> 'internal_note'"}
      ORDER BY m.created_at DESC, m.id DESC LIMIT $2`,
    [ticketIDs, MAX_MESSAGES + 1],
  );
  const rows = res.rows.slice(0, MAX_MESSAGES).reverse();
  return {
    truncated: res.rows.length > MAX_MESSAGES,
    messages: rows.map(({ body_ciphertext, body_key_ref, ...m }) => ({ ...m, body: reveal(keys, body_key_ref, tenantID, "body", m.id, body_ciphertext) })),
  };
}

// ---------------------------------------------------------------------------- staff

export async function staffView(tx: Tx, keys: Keys, tenantID: string, id: string): Promise<unknown> {
  const row = (await tx.query<Row>(`SELECT ${ROW} FROM tickets WHERE id = $1::uuid`, [id])).rows[0];
  if (row === undefined) {
    throw notFound("ticket");
  }
  const ids = await family(tx, id);
  const { messages, truncated } = await thread(tx, keys, tenantID, ids, true);
  const clocks = await tx.query<Clock>(`SELECT ${CLOCK} FROM sla_clocks WHERE ticket_id = $1::uuid ORDER BY id`, [id]);
  const timeline = await tx.query(`SELECT kind, actor, payload, occurred_at FROM (SELECT * FROM ticket_events WHERE ticket_id = $1::uuid ORDER BY seq DESC LIMIT 500) e ORDER BY seq`, [id]);
  const csat = await tx.query<{ score: number; comment_ciphertext: Buffer | null; comment_key_ref: string | null; received_at: Date }>(
    `SELECT score, comment_ciphertext, comment_key_ref, received_at FROM csat_responses WHERE ticket_id = $1::uuid`,
    [id],
  );
  const c = csat.rows[0];
  const followUps = await tx.query<{ id: string }>(`SELECT id::text FROM tickets WHERE follow_up_of_id = $1::uuid ORDER BY id`, [id]);
  return {
    ...withSubject(keys, tenantID, row),
    merged_ticket_ids: ids.filter((x) => x !== id),
    follow_up_ids: followUps.rows.map((r) => r.id),
    messages,
    truncated,
    links: await linksOf(tx, [id]), // a merge carried over what its source had
    sla_clocks: clocks.rows,
    actions: await actionsOf(tx, ids),
    csat:
      c === undefined
        ? null
        : {
            score: c.score,
            comment: c.comment_ciphertext === null ? null : reveal(keys, c.comment_key_ref as string, tenantID, "comment", id, c.comment_ciphertext),
            received_at: c.received_at,
          },
    timeline: timeline.rows,
  };
}

/** The requester's address, or null: a customer who gave none, or whose key is gone. */
export async function requesterEmail(tx: Tx, keys: Keys, tenantID: string, id: string): Promise<string | null> {
  const r = (await tx.query<{ c: Buffer | null; ref: string }>(`SELECT requester_email_ciphertext AS c, pii_key_ref AS ref FROM tickets WHERE id = $1::uuid`, [id])).rows[0];
  if (r === undefined || r.c === null) {
    return null;
  }
  const email = reveal(keys, r.ref, tenantID, "email", id, r.c);
  return email === ERASED ? null : email;
}

/** Newest first: IDs are UUIDv7, so a page starts below the last ID of the one before. */
export async function listTickets(tx: Tx, keys: Keys, tenantID: string, merchantID: string, q: ListTickets): Promise<unknown> {
  const params: unknown[] = [merchantID, q.after ?? MAX, q.limit];
  const where: string[] = [];
  const add = (sql: (n: string) => string, v: unknown) => {
    params.push(v);
    where.push(sql(`$${params.length}`));
  };
  if (q.status === "unfinished") where.push("t.status IN ('new', 'open', 'pending', 'on_hold')");
  else if (q.status !== undefined) add((n) => `t.status = ${n}`, q.status);
  if (q.priority !== undefined) add((n) => `t.priority = ${n}`, q.priority);
  if (q.team !== undefined) add((n) => `t.team = ${n}`, q.team);
  if (q.tag !== undefined) add((n) => `${n} = ANY(t.tags)`, q.tag);
  if (q.assignee === "none") where.push("t.assignee_user_id IS NULL");
  else if (q.assignee !== undefined) add((n) => `t.assignee_user_id = ${n}::uuid`, q.assignee);
  const res = await tx.query<Row & { due_at: Date | null }>(
    `SELECT ${ROW}, (SELECT min(c.due_at) FROM sla_clocks c WHERE c.tenant_id = t.tenant_id AND c.ticket_id = t.id AND c.status = 'running') AS due_at
       FROM tickets t WHERE t.merchant_id = $1::uuid AND t.id < $2::uuid ${where.map((w) => `AND ${w}`).join(" ")} ORDER BY t.id DESC LIMIT $3`,
    params,
  );
  return { items: res.rows.map((r) => withSubject(keys, tenantID, r)), next: res.rows.length === q.limit ? (res.rows.at(-1)?.id ?? null) : null };
}

/** At most 50 tickets, newest first. An address is looked up by its keyed hash. */
export async function findTickets(tx: Tx, keys: Keys, tenantID: string, merchantID: string, q: FindTickets): Promise<unknown> {
  const [where, value] =
    q.email !== undefined
      ? [`t.requester_email_hmac = $2`, emailHash(keys.lookupKey, tenantID, q.email)]
      : q.number !== undefined
        ? [`t.number = $2`, q.number]
        : q.customer_id !== undefined
          ? [`t.requester_customer_id = $2::uuid`, q.customer_id]
          : [
              `t.id IN (SELECT l.ticket_id FROM ticket_links l JOIN order_refs r ON r.tenant_id = l.tenant_id AND r.order_id = l.ref_id
                         WHERE l.kind = 'order' AND l.unlinked_at IS NULL AND r.merchant_id = $1::uuid AND r.order_number = $2)`,
              q.order_number,
            ];
  const res = await tx.query<Row>(`SELECT ${ROW} FROM tickets t WHERE t.merchant_id = $1::uuid AND ${where} ORDER BY t.id DESC LIMIT 50`, [merchantID, value]);
  return { items: res.rows.map((r) => withSubject(keys, tenantID, r)) };
}

// ---------------------------------------------------------------------------- the customer

const shopperTicket = (t: Ticket & { subject: string }) => ({
  id: t.id,
  number: t.number,
  merchant_id: t.merchant_id,
  subject: t.subject,
  status: t.status,
  created_at: t.created_at,
  updated_at: t.updated_at,
  merged_into_id: t.merged_into_id,
});

export async function shopperList(tx: Tx, keys: Keys, tenantID: string, customerID: string, q: { after?: string | undefined; limit: number }): Promise<unknown> {
  const res = await tx.query<Row>(`SELECT ${ROW} FROM tickets WHERE requester_customer_id = $1::uuid AND id < $2::uuid AND status <> 'merged' ORDER BY id DESC LIMIT $3`, [
    customerID,
    q.after ?? MAX,
    q.limit,
  ]);
  return { items: res.rows.map((r) => shopperTicket(withSubject(keys, tenantID, r))), next: res.rows.length === q.limit ? (res.rows.at(-1)?.id ?? null) : null };
}

/** The customer's own ticket: no notes, no staff names, nobody else's. */
export async function shopperView(tx: Tx, keys: Keys, tenantID: string, customerID: string, id: string): Promise<unknown> {
  const row = (await tx.query<Row>(`SELECT ${ROW} FROM tickets WHERE id = $1::uuid AND requester_customer_id = $2::uuid`, [id, customerID])).rows[0];
  if (row === undefined) {
    throw notFound("ticket");
  }
  const { messages, truncated } = await thread(tx, keys, tenantID, await family(tx, id), false);
  const rated = await tx.query(`SELECT 1 FROM csat_responses WHERE ticket_id = $1::uuid`, [id]);
  return {
    ...shopperTicket(withSubject(keys, tenantID, row)),
    can_rate: rated.rowCount === 0 && (row.status === "solved" || row.status === "closed"),
    truncated,
    messages: messages.map((m) => ({ id: m.id, from: m.direction === "inbound" ? "you" : "support", body: m.body, created_at: m.created_at })),
  };
}

// ---------------------------------------------------------------------------- other services

/** What ai gets of a long thread: its newest messages, in an answer it accepts (it refuses more than 4 MiB). */
const AI_MESSAGES = 50;
const AI_BYTES = 3 << 20;

/** For ai: the words, with addresses and phone numbers masked. `untrusted` marks them as data (SUP-3). */
export async function aiView(tx: Tx, keys: Keys, tenantID: string, merchantID: string, id: string): Promise<unknown> {
  const row = (await tx.query<Row>(`SELECT ${ROW} FROM tickets WHERE id = $1::uuid AND merchant_id = $2::uuid`, [id, merchantID])).rows[0];
  if (row === undefined) {
    throw notFound("ticket");
  }
  const ids = await family(tx, id);
  const { messages, truncated } = await thread(tx, keys, tenantID, ids, true);
  const t = withSubject(keys, tenantID, row);
  const all = messages.filter((m) => !m.superseded).map((m) => ({ id: m.id, direction: m.direction, created_at: m.created_at, body: mask(m.body), redactions: m.redactions }));
  const newest: typeof all = [];
  let bytes = 0;
  for (const m of all.slice(-AI_MESSAGES).reverse()) {
    bytes += Buffer.byteLength(JSON.stringify(m), "utf8");
    if (bytes > AI_BYTES) {
      break;
    }
    newest.unshift(m);
  }
  return {
    untrusted: true,
    ticket: { id: t.id, number: t.number, merchant_id: t.merchant_id, channel: t.channel, status: t.status, priority: t.priority, language: t.language, created_at: t.created_at },
    subject: mask(t.subject),
    /** Older messages were left out. */
    truncated: truncated || newest.length < all.length,
    messages: newest,
    links: (await linksOf(tx, [id])).map((l) => ({ kind: l.kind, ref_id: l.ref_id })),
  };
}

/** For dispatcher: whom to write to about the ticket, and the link that lets them rate it once it is solved. */
export async function dispatcherView(tx: Tx, keys: Keys, tenantID: string, merchantID: string, id: string): Promise<unknown> {
  const t = await loadTicket(tx, id);
  if (t === undefined || t.merchant_id !== merchantID) {
    throw notFound("ticket");
  }
  const rated = await tx.query(`SELECT 1 FROM csat_responses WHERE ticket_id = $1::uuid`, [id]);
  const ask = (t.status === "solved" || t.status === "closed") && rated.rowCount === 0;
  return {
    id: t.id,
    number: t.number,
    merchant_id: t.merchant_id,
    status: t.status,
    customer_id: t.customer_id,
    csat_token: ask ? ticketToken(keys.lookupKey, "csat", tenantID, t.id) : null,
  };
}
