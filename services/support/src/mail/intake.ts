// What becomes of an inbound email (WF-34). The address it was sent to says whose it is: support made that
// address, and the merchant forwards its mail there. Then it joins a ticket or starts one:
//
//   reply address   local+<token>@domain, with a token support made for that ticket, from the requester's address
//   In-Reply-To     a message of the ticket, from the requester's address, with the sender's domain verified
//
// A ticket of a customer account takes no email: its address is what the account typed, so whoever really
// owns the address would write into a conversation that the account reads in the store.
//
// Anything else starts a new ticket. From is easy to forge and a token can be forwarded, so neither alone
// opens somebody's conversation to a stranger; at worst a customer's answer starts a second ticket, which a
// lead can merge.
import { constraintOf, type Tx } from "@commerceos/runtime";
import type { Logger } from "pino";
import { v4 as uuidv4 } from "uuid";
import { asService } from "../access.js";
import type { Trace } from "../events.js";
import { ApiError, UUID_RE, type Deps } from "../model.js";
import { emailHash, messageKey, readTicketToken } from "../pii.js";
import { createTicket, customerWrote, type MessageRef } from "../tickets.js";
import { note, type Ticket } from "../store.js";
import type { Email } from "./inbound.js";

/** The Message-ID of a reply support sent: its message's own ID, so an answer to it can be found. */
export const messageIDOf = (messageID: string, domain: string) => `${messageID}@${domain}`;

/** Text beyond this is dropped before the redactor reads it: nobody writes 200,000 characters. */
const MAX_TEXT = 200_000;

interface Mailbox {
  tenant_id: string;
  id: string;
  merchant_id: string;
}

export type Intake = { kind: "stored"; ticketID: string; messageID: string } | { kind: "duplicate" } | { kind: "dropped"; why: "no_mailbox" | "automatic" };

/** The mailboxes an email was sent to, one for each merchant, and the ticket token where there is one. */
async function mailboxesFor(d: Deps, to: readonly string[]): Promise<{ box: Mailbox; token: string }[]> {
  const found = new Map<string, { box: Mailbox; token: string }>();
  for (const address of to) {
    const at = address.lastIndexOf("@");
    const [local = "", token = ""] = address.slice(0, at).toLowerCase().split("+");
    if (address.slice(at + 1).toLowerCase() !== d.cfg.mailDomain || !/^[a-z0-9][a-z0-9-]{7,19}$/.test(local)) {
      continue;
    }
    const res = await d.maint.query<Mailbox>(`SELECT tenant_id::text, id::text, merchant_id::text FROM support_mailboxes WHERE local_part = $1 AND active`, [local]);
    const box = res.rows[0];
    if (box !== undefined && (found.get(box.merchant_id)?.token ?? "") === "") {
      found.set(box.merchant_id, { box, token });
    }
  }
  return [...found.values()];
}

/** The ticket this email answers, if its sender may write to it. */
async function threadOf(tx: Tx, d: Deps, box: Mailbox, m: Email, token: string, from: Buffer): Promise<{ ticketID?: string; otherSender?: string }> {
  const named = readTicketToken(d.cfg.lookupKey, "reply", box.tenant_id, token);
  const replies = m.repliesTo.flatMap((r) => {
    const [id = "", domain = ""] = r.toLowerCase().split("@");
    return domain === d.cfg.mailDomain && UUID_RE.test(id) ? [id] : [];
  });
  const res = await tx.query<{ id: string; same: boolean; by_token: boolean }>(
    `SELECT t.id::text, t.requester_customer_id IS NULL AND t.requester_email_hmac = $3 AS same, coalesce(t.id = $1::uuid, false) AS by_token
       FROM (SELECT $1::uuid AS id
             UNION SELECT ticket_id FROM ticket_messages WHERE tenant_id = app_current_tenant() AND id = ANY($2::uuid[]) AND direction = 'outbound'
             UNION SELECT ticket_id FROM inbound_emails WHERE tenant_id = app_current_tenant() AND mailbox_id = $4::uuid AND message_key = ANY($5::bytea[])) c
       JOIN tickets t ON t.tenant_id = app_current_tenant() AND t.id = c.id
      ORDER BY t.id = $1::uuid DESC NULLS LAST, t.id DESC LIMIT 10`,
    [named ?? null, replies, from, box.id, m.repliesTo.map((r) => messageKey(d.cfg.lookupKey, box.tenant_id, r))],
  );
  const mine = res.rows.find((r) => r.same && (r.by_token || m.senderVerified));
  if (mine !== undefined) {
    return { ticketID: mine.id };
  }
  return res.rows[0] === undefined ? {} : { otherSender: res.rows[0].id };
}

/** Stores one email, once for each merchant it was sent to. */
export async function takeIn(d: Deps, m: Email, log: Logger): Promise<Intake[]> {
  const boxes = await mailboxesFor(d, m.to);
  if (boxes.length === 0) {
    log.warn({ provider_recipients: m.to.length }, "an email to no mailbox of ours was dropped");
    return [{ kind: "dropped", why: "no_mailbox" }];
  }
  const out: Intake[] = [];
  for (const { box, token } of boxes) {
    out.push(await store(d, box, token, m)); // a failure has the provider ask again, and what is stored is then a duplicate
  }
  return out;
}

async function store(d: Deps, box: Mailbox, token: string, m: Email): Promise<Intake> {
  const key = messageKey(d.cfg.lookupKey, box.tenant_id, m.messageID);
  const from = emailHash(d.cfg.lookupKey, box.tenant_id, m.from);
  const correlation = uuidv4();
  const tr: Trace = { tenantID: box.tenant_id, correlationID: correlation, causationID: correlation };
  const input = {
    customerID: null,
    email: m.from,
    subject: m.subject.slice(0, 10_000),
    body: m.text.slice(0, MAX_TEXT),
    attachments: m.attachments,
    senderVerified: m.senderVerified,
    autoSubmitted: m.autoSubmitted,
  };
  try {
    return await asService(d.pool, box.tenant_id, box.merchant_id, async (tx): Promise<Intake> => {
      const seen = await tx.query(`SELECT 1 FROM inbound_emails WHERE mailbox_id = $1::uuid AND message_key = $2`, [box.id, key]);
      if (seen.rowCount !== 0) {
        return { kind: "duplicate" };
      }
      const thread = await threadOf(tx, d, box, m, token, from);
      const actor = { type: "customer", id: "email" } as const;
      let out: { ticket: Ticket; message: MessageRef };
      if (thread.ticketID !== undefined) {
        out = await customerWrote(tx, tr, d.cfg, thread.ticketID, input, "email", actor);
      } else if (m.autoSubmitted && thread.otherSender !== undefined) {
        return { kind: "dropped", why: "automatic" }; // an out-of-office note is no reason for a ticket of its own
      } else {
        out = await createTicket(tx, tr, d.cfg, { ...input, merchantID: box.merchant_id, channel: "email" }, actor);
        if (thread.otherSender !== undefined) {
          // Staff see which ticket it seemed to answer, and that somebody else wrote it.
          await note(tx, tr, out.ticket, "reply_from_other_sender", actor, { ticket_id: thread.otherSender });
        }
      }
      await tx.query(
        `INSERT INTO inbound_emails (tenant_id, mailbox_id, merchant_id, message_key, ticket_id, message_id)
         VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4::uuid, $5::uuid)`,
        [box.id, box.merchant_id, key, out.ticket.id, out.message.id],
      );
      return { kind: "stored", ticketID: out.ticket.id, messageID: out.message.id };
    });
  } catch (err) {
    if (constraintOf(err) === "inbound_emails_pkey") {
      return { kind: "duplicate" }; // the same email twice at once: the other delivery stored it
    }
    if (err instanceof ApiError && err.code === "ticket_closed") {
      return { kind: "dropped", why: "automatic" };
    }
    throw err;
  }
}
