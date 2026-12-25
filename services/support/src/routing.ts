// Routing (WF-34): who gets a new ticket. The merchant's rules come before the shared ones, each group in
// its position order, and the first rule that matches decides, so the same ticket always meets the same rule.
import type { Tx } from "@commerceos/runtime";
import { canWork } from "./access.js";
import type { Ticket } from "./store.js";

/** A rule's conditions: every one named must hold, and one of its values is enough. None: always matches. */
export interface Conditions {
  channel?: string[];
  tags?: string[];
  language?: string[];
  priority?: string[];
}

export function matches(c: Record<string, unknown>, t: Pick<Ticket, "channel" | "tags" | "language" | "priority">): boolean {
  return Object.entries(c).every(([key, wanted]) => {
    if (!Array.isArray(wanted)) {
      return false; // a condition this version cannot read must not match everything
    }
    switch (key) {
      case "channel":
        return wanted.includes(t.channel);
      case "priority":
        return wanted.includes(t.priority);
      case "language":
        // "en" also covers "en-GB"
        return t.language !== null && (wanted.includes(t.language) || wanted.includes(t.language.slice(0, 2)));
      case "tags":
        return t.tags.some((x) => wanted.includes(x));
      default:
        return false; // customer_group: support does not know customers' groups yet [OPEN]
    }
  });
}

export interface Route {
  ruleID: string;
  team: string | null;
  userID: string | null;
}

/** The next member of a team, or null when nobody in it can take the merchant's tickets. */
export async function nextInTeam(tx: Tx, merchantID: string, team: string, strategy: "round_robin" | "least_loaded"): Promise<string | null> {
  return (await tx.query<{ id: string | null }>(`SELECT support_next_in_team($1::uuid, $2, $3)::text AS id`, [merchantID, team, strategy])).rows[0]?.id ?? null;
}

export async function route(tx: Tx, t: Ticket): Promise<Route | undefined> {
  const rules = await tx.query<{
    id: string;
    conditions: Record<string, unknown>;
    strategy: "direct" | "round_robin" | "least_loaded";
    target_team: string | null;
    target_user_id: string | null;
  }>(
    `SELECT id::text, conditions, strategy, target_team, target_user_id::text FROM routing_rules
      WHERE active AND (merchant_id = $1::uuid OR merchant_id IS NULL) ORDER BY merchant_id IS NULL, position`,
    [t.merchant_id],
  );
  for (const r of rules.rows) {
    if (!matches(r.conditions, t)) {
      continue;
    }
    if (r.strategy === "direct") {
      // Somebody who no longer works on this merchant's tickets would never see it: the next rule decides.
      if (r.target_user_id !== null && (await canWork(tx, r.target_user_id, t.merchant_id))) {
        return { ruleID: r.id, team: null, userID: r.target_user_id };
      }
      continue;
    }
    const team = r.target_team as string;
    return { ruleID: r.id, team, userID: await nextInTeam(tx, t.merchant_id, team, r.strategy) };
  }
  return undefined;
}
