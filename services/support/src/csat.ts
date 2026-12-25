// Customer satisfaction: one answer per ticket, once it is solved (S 5.14.9). The customer answers signed in,
// or through a link whose token names the ticket; dispatcher asks for that token when it writes to them.
import { constraintOf, type Tx } from "@commerceos/runtime";
import * as events from "./events.js";
import type { Trace } from "./events.js";
import { conflict, notFound, type Actor } from "./model.js";
import { seal } from "./pii.js";
import { change, lockTicket, note } from "./store.js";
import { clean, type Keys } from "./tickets.js";

export async function answerCsat(tx: Tx, tr: Trace, keys: Keys, ticketID: string, a: { score: number; comment?: string | undefined }, actor: Actor): Promise<void> {
  const t = await lockTicket(tx, ticketID);
  if (t === undefined) {
    throw notFound("ticket");
  }
  if (t.status !== "solved" && t.status !== "closed") {
    throw conflict("not_solved", "the ticket is not solved yet");
  }
  const comment = a.comment === undefined || a.comment.trim() === "" ? undefined : seal(keys.piiKeys, tr.tenantID, "comment", t.id, clean(a.comment, 2_000).text);
  try {
    await tx.query(
      `INSERT INTO csat_responses (tenant_id, ticket_id, merchant_id, score, comment_ciphertext, comment_key_ref)
       VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4, $5)`,
      [t.id, t.merchant_id, a.score, comment?.sealed ?? null, comment?.keyRef ?? null],
    );
  } catch (err) {
    if (constraintOf(err) === "csat_responses_pkey") {
      throw conflict("already_answered", "this ticket has its answer already");
    }
    throw err;
  }
  const now = await change(tx, t.id);
  await events.csatReceived(tx, tr, now, a.score);
  await note(tx, tr, now, "csat_received", actor, { score: a.score });
}
