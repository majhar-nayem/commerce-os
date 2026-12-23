// What a checkout holds while it is paid for (WF-14): the promotions its binding quote applied and
// the gift-card amounts the shopper chose. Reserve takes them, all or nothing; redeem turns them into
// the order's; release gives them back. Each step is idempotent, so checkout can retry any of them,
// and a later quote of the same checkout replaces what an earlier one held: a promotion the cart no
// longer earns is released, and earned again it is reserved again.
//
// Limits hold under concurrency in the database, not here: a promotion's used_count moves in a
// trigger that locks the promotion row (INV-P-5), a single-use code has a partial unique index
// (INV-P-4), and a gift card's reserved amount is capped by its balance (INV-P-7).
//
// Locks are taken in one order everywhere, so two checkouts sharing promotions or gift cards queue
// instead of deadlocking: the checkout (advisory), then promotions by id, then accounts by id.
import { appendOutbox, constraintOf, sqlState, type Meta, type OutboxRow, type Tx } from "@commerceos/runtime";
import type { GiftCardKey } from "./config.js";
import * as E from "./events.js";
import { conflict, notFound, unprocessable, type ServiceCaller } from "./model.js";
import { reprice, storedQuote } from "./quotes.js";
import type * as S from "./schemas.js";
import { accounts, entry, giftCardByCode, movement, type Account } from "./storedvalue.js";

interface Redemption {
  id: string;
  promotion_id: string;
  code_id: string | null;
  customer_id: string | null;
  order_id: string | null;
  status: "reserved" | "redeemed" | "released";
}

const REDEMPTION = `id::text, promotion_id::text, code_id::text, customer_id::text, order_id::text, status`;
const live = (r: Redemption) => r.status !== "released";

/** Reserve, redeem and release of one checkout run one at a time, so a retry sees the first's work. */
async function lockCheckout(tx: Tx, checkoutID: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('pricing.checkout:' || app_current_tenant()::text || ':' || $1, 0))`, [checkoutID]);
}

const sortedIDs = (ids: Iterable<string>) => [...new Set(ids)].sort();

async function lockPromotions(tx: Tx, ids: Iterable<string>): Promise<void> {
  const s = sortedIDs(ids);
  if (s.length > 0) {
    await tx.query(`SELECT 1 FROM promotions WHERE id = ANY ($1::uuid[]) ORDER BY id FOR NO KEY UPDATE`, [s]);
  }
}

async function lockAccounts(tx: Tx, ids: Iterable<string>): Promise<void> {
  const s = sortedIDs(ids);
  if (s.length > 0) {
    await tx.query(`SELECT 1 FROM stored_value_accounts WHERE id = ANY ($1::uuid[]) ORDER BY id FOR NO KEY UPDATE`, [s]);
  }
}

async function redemptions(tx: Tx, checkoutID: string): Promise<Redemption[]> {
  const res = await tx.query<Redemption>(`SELECT ${REDEMPTION} FROM promotion_redemptions WHERE checkout_id = $1::uuid ORDER BY promotion_id, id`, [checkoutID]);
  return res.rows;
}

/** One gift-card hold: an amount reserved on an account under one quote of the checkout. */
interface Hold {
  account: Account;
  quoteID: string;
  amount: bigint;
  settled: "redeem" | "release" | null;
  /** The order a redeemed hold went to (its redeem entry's note). */
  orderID: string | null;
}

/** The checkout's gift-card holds. Their entries carry the quote id as source (ordered by it, not by age). */
async function holds(tx: Tx, checkoutID: string): Promise<Hold[]> {
  const res = await tx.query<{ account_id: string; source_id: string; kind: string; amount_minor: bigint; note: string | null }>(
    `SELECT account_id::text, source_id, kind, amount_minor, note FROM stored_value_entries
      WHERE source_kind = 'checkout' AND source_id IN (SELECT id::text FROM quotes WHERE checkout_id = $1::uuid)
      ORDER BY source_id, account_id, kind`,
    [checkoutID],
  );
  const byID = new Map((await accounts(tx, res.rows.map((r) => r.account_id))).map((a) => [a.id, a]));
  const out: Hold[] = [];
  for (const r of res.rows.filter((x) => x.kind === "reserve")) {
    const same = res.rows.filter((x) => x.account_id === r.account_id && x.source_id === r.source_id);
    const redeemed = same.find((x) => x.kind === "redeem");
    out.push({
      account: byID.get(r.account_id) as Account,
      quoteID: r.source_id,
      amount: r.amount_minor,
      settled: redeemed !== undefined ? "redeem" : same.some((x) => x.kind === "release") ? "release" : null,
      orderID: redeemed?.note ?? null,
    });
  }
  return out;
}

const metaFor = (svc: ServiceCaller, merchantID: string): Meta => ({
  tenantID: svc.tenantID,
  merchantID,
  correlationID: svc.correlationID,
  causationID: svc.requestID,
});

const redemptionView = (r: Redemption) => ({ id: r.id, promotion_id: r.promotion_id, code_id: r.code_id, status: r.status, order_id: r.order_id });
const holdView = (h: Hold) => ({
  account_id: h.account.id,
  code_last4: h.account.code_last4,
  quote_id: h.quoteID,
  amount_minor: h.amount.toString(),
  status: h.settled === null ? "reserved" : h.settled === "redeem" ? "redeemed" : "released",
});

async function state(tx: Tx, checkoutID: string, extra: Record<string, unknown>) {
  const rs = await redemptions(tx, checkoutID);
  const hs = await holds(tx, checkoutID);
  return { checkout_id: checkoutID, ...extra, redemptions: rs.map(redemptionView), gift_cards: hs.map(holdView) };
}

function redemptionEvent(m: Meta, type: typeof E.TYPES.codeRedeemed | typeof E.TYPES.codeReleased, r: Redemption, checkoutID: string, orderID = ""): OutboxRow {
  return E.redemption(m, type, {
    redemptionId: r.id,
    promotionId: r.promotion_id,
    codeId: r.code_id ?? "",
    checkoutId: checkoutID,
    orderId: orderID,
    customerId: r.customer_id ?? "",
  });
}

async function settle(tx: Tx, svc: ServiceCaller, m: Meta, h: Hold, kind: "redeem" | "release", orderID: string | null): Promise<OutboxRow> {
  const { entry: e } = await entry(tx, h.account.id, kind, h.amount, "checkout", h.quoteID, `service:${svc.service}`, orderID);
  const [a] = await accounts(tx, [h.account.id]);
  return movement(m, kind === "redeem" ? E.TYPES.storedValueRedeemed : E.TYPES.storedValueReleased, a as Account, e, orderID ?? "");
}

/**
 * Reserves what the binding quote applied, plus the gift-card amounts. Reserving again with the same
 * quote and cards changes nothing; with a newer quote of the same checkout, what it no longer holds
 * is released and what it adds is reserved. A checkout that became an order reserves nothing.
 */
export async function reserve(tx: Tx, svc: ServiceCaller, keys: GiftCardKey[], checkoutID: string, b: S.Reserve) {
  await lockCheckout(tx, checkoutID);
  const s = await storedQuote(tx, b.quote_id);
  if (s.checkout_id !== checkoutID) {
    throw notFound("quote");
  }
  const rs = await redemptions(tx, checkoutID);
  const hs = await holds(tx, checkoutID);
  if (rs.some((r) => r.status === "redeemed") || hs.some((h) => h.settled === "redeem")) {
    throw conflict("checkout_redeemed", "this checkout already became an order");
  }
  const q = reprice(s);
  const ownHold = (accountID: string) => hs.some((h) => h.quoteID === s.id && h.account.id === accountID && h.settled === null);

  // Gift cards: each at most once; together they may not exceed what is due.
  let total = 0n;
  const cards = new Map<string, bigint>();
  for (const g of b.gift_cards) {
    const a = await giftCardByCode(tx, keys, s.merchant_id, g.code);
    if (a === undefined) {
      throw unprocessable("gift_card_unknown", "no gift card has that code");
    }
    if (a.currency !== s.inputs.currency) {
      throw unprocessable("gift_card_currency", `the gift card is in ${a.currency}, the quote in ${s.inputs.currency}`);
    }
    // A card this quote already holds is only being replayed: its state since changes nothing here.
    if ((a.status !== "active" || a.expired) && !ownHold(a.id)) {
      throw conflict("gift_card_unavailable", `the gift card ending ${a.code_last4 ?? "?"} is ${a.expired ? "expired" : a.status}`);
    }
    if (cards.has(a.id)) {
      throw unprocessable("gift_card_repeated", "each gift card at most once");
    }
    cards.set(a.id, BigInt(g.amount_minor));
    total += BigInt(g.amount_minor);
  }
  if (total > q.total_minor) {
    throw unprocessable("gift_cards_exceed_total", "the gift-card amounts are more than the quote's total");
  }
  // This quote's own holds are kept when asked for again with the same amount; a quote's hold, once
  // settled or changed, is not taken again (its entries are idempotent by quote): re-quote instead.
  const kept = new Set<string>();
  for (const h of hs.filter((x) => x.quoteID === s.id && cards.has(x.account.id))) {
    if (h.settled !== null || cards.get(h.account.id) !== h.amount) {
      throw conflict("requote_to_change_gift_cards", "this quote already held another amount on that gift card: re-quote to change it");
    }
    kept.add(h.account.id);
  }
  const stale = hs.filter((h) => h.settled === null && !(h.quoteID === s.id && kept.has(h.account.id)));

  const wanted = new Set(q.applied.map((a) => a.promotion_id));
  const dropped = rs.filter((r) => live(r) && !wanted.has(r.promotion_id));
  const held = new Set(rs.filter(live).map((r) => r.promotion_id));
  const added = q.applied.filter((a) => !held.has(a.promotion_id));
  // An expired quote may still be replayed; it may not change what the checkout holds.
  if (s.expired && (dropped.length > 0 || added.length > 0 || stale.length > 0 || kept.size < cards.size)) {
    throw conflict("quote_expired", "the quote has expired: re-quote");
  }
  await lockPromotions(tx, [...dropped.map((r) => r.promotion_id), ...added.map((a) => a.promotion_id)]);
  await lockAccounts(tx, [...stale.map((h) => h.account.id), ...cards.keys()]);

  const m = metaFor(svc, s.merchant_id);
  const events: OutboxRow[] = [];
  for (const r of dropped) {
    await tx.query(`UPDATE promotion_redemptions SET status = 'released' WHERE id = $1::uuid`, [r.id]);
    events.push(redemptionEvent(m, E.TYPES.codeReleased, r, checkoutID));
  }
  for (const a of added) {
    try {
      await tx.query(
        `INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, single_use, checkout_id, customer_id)
         VALUES (app_current_tenant(), $1, $2, coalesce((SELECT single_use FROM promotion_codes WHERE id = $2::uuid), false), $3, $4)`,
        [a.promotion_id, a.code_id, checkoutID, s.inputs.customer_id],
      );
    } catch (err) {
      if (sqlState(err) === "23505" && constraintOf(err) === "single_use_code_once") {
        throw conflict("code_unavailable", "the code was used by another checkout meanwhile: re-quote", { promotion_id: a.promotion_id });
      }
      if (sqlState(err) === "23514") {
        throw conflict("promotion_limit_reached", "the promotion reached its usage limit meanwhile: re-quote", { promotion_id: a.promotion_id });
      }
      throw err;
    }
  }
  for (const h of stale) {
    events.push(await settle(tx, svc, m, h, "release", null));
  }
  for (const id of sortedIDs(cards.keys())) {
    if (!kept.has(id)) {
      await entry(tx, id, "reserve", cards.get(id) as bigint, "checkout", s.id, `service:${svc.service}`);
    }
  }
  await appendOutbox(tx, events);
  return state(tx, checkoutID, { quote_id: s.id, total_minor: q.total_minor.toString(), amount_due_minor: (q.total_minor - total).toString() });
}

/** The order was placed: what the checkout holds becomes the order's. */
export async function redeem(tx: Tx, svc: ServiceCaller, checkoutID: string, b: S.Redeem) {
  await lockCheckout(tx, checkoutID);
  const rs = await redemptions(tx, checkoutID);
  const hs = await holds(tx, checkoutID);
  if (rs.some((r) => r.status === "redeemed" && r.order_id !== b.order_id) || hs.some((h) => h.settled === "redeem" && h.orderID !== b.order_id)) {
    throw conflict("order_mismatch", "this checkout was redeemed for another order");
  }
  const toRedeem = rs.filter((r) => r.status === "reserved");
  const toSettle = hs.filter((h) => h.settled === null);
  if (toRedeem.length > 0 || toSettle.length > 0) {
    await lockPromotions(tx, toRedeem.map((r) => r.promotion_id));
    await lockAccounts(tx, toSettle.map((h) => h.account.id));
    const m = metaFor(svc, await merchantOf(tx, toRedeem, toSettle));
    const events: OutboxRow[] = [];
    for (const r of toRedeem) {
      await tx.query(`UPDATE promotion_redemptions SET status = 'redeemed', order_id = $2::uuid WHERE id = $1::uuid`, [r.id, b.order_id]);
      events.push(redemptionEvent(m, E.TYPES.codeRedeemed, r, checkoutID, b.order_id));
    }
    for (const h of toSettle) {
      events.push(await settle(tx, svc, m, h, "redeem", b.order_id));
    }
    await appendOutbox(tx, events);
  }
  return state(tx, checkoutID, { order_id: b.order_id });
}

/** The checkout ended without an order: give back what it holds. Redeemed holds are refunds' business. */
export async function release(tx: Tx, svc: ServiceCaller, checkoutID: string) {
  await lockCheckout(tx, checkoutID);
  const rs = await redemptions(tx, checkoutID);
  const hs = await holds(tx, checkoutID);
  if (rs.some((r) => r.status === "redeemed") || hs.some((h) => h.settled === "redeem")) {
    throw conflict("checkout_redeemed", "this checkout became an order: refund instead");
  }
  const toRelease = rs.filter((r) => r.status === "reserved");
  const toSettle = hs.filter((h) => h.settled === null);
  if (toRelease.length > 0 || toSettle.length > 0) {
    await lockPromotions(tx, toRelease.map((r) => r.promotion_id));
    await lockAccounts(tx, toSettle.map((h) => h.account.id));
    const m = metaFor(svc, await merchantOf(tx, toRelease, toSettle));
    const events: OutboxRow[] = [];
    for (const r of toRelease) {
      await tx.query(`UPDATE promotion_redemptions SET status = 'released' WHERE id = $1::uuid`, [r.id]);
      events.push(redemptionEvent(m, E.TYPES.codeReleased, r, checkoutID));
    }
    for (const h of toSettle) {
      events.push(await settle(tx, svc, m, h, "release", null));
    }
    await appendOutbox(tx, events);
  }
  return state(tx, checkoutID, {});
}

async function merchantOf(tx: Tx, rs: Redemption[], hs: Hold[]): Promise<string> {
  if (hs[0] !== undefined) {
    return hs[0].account.merchant_id;
  }
  const res = await tx.query<{ merchant_id: string }>(`SELECT merchant_id::text FROM promotions WHERE id = $1::uuid`, [(rs[0] as Redemption).promotion_id]);
  return (res.rows[0] as { merchant_id: string }).merchant_id;
}
