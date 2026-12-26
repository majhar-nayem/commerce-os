// Stored value (M9.8): gift cards and store credit as a liability ledger. Balances move only by
// entries (0001's stored_value_apply trigger, under the account's row lock), so an overdraft is
// a CHECK violation, never a race. Entries are idempotent by source: one (account, source, kind)
// at most, so a retried call finds its first entry instead of moving money twice.
//
// A gift card's code is shown once, at issue, and stored only as an HMAC under a key that is not in
// the database (a short code space is cheap to brute-force against a plain hash). key_ref names the
// key, so codes issued before a rotation still resolve.
import { createHmac, randomInt } from "node:crypto";
import { appendOutbox, constraintOf, sqlState, type Meta, type Tx } from "@commerceos/runtime";
import { ADMINS, authorize } from "./access.js";
import type { GiftCardKey } from "./config.js";
import * as E from "./events.js";
import { conflict, notFound, unprocessable, type Principal, type ServiceCaller } from "./model.js";
import { audit } from "./prices.js";
import type * as S from "./schemas.js";

// Crockford-style: no 0/O, 1/I/L or U, so a code read aloud or retyped survives.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 16; // 30^16 ≈ 2^78 codes

export function newCode(): string {
  let s = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    s += ALPHABET[randomInt(ALPHABET.length)];
  }
  return s.match(/.{4}/g)?.join("-") ?? s;
}

/** As typed: case, spaces and dashes do not matter. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "");
}

export function codeHmac(key: GiftCardKey, code: string): Buffer {
  return createHmac("sha256", key.key).update(normalizeCode(code), "utf8").digest();
}

export interface Account {
  id: string;
  merchant_id: string;
  kind: "gift_card" | "store_credit";
  currency: string;
  code_last4: string | null;
  customer_id: string | null;
  status: "active" | "frozen" | "expired";
  balance_minor: bigint;
  reserved_minor: bigint;
  expires_at: Date | null;
  expired: boolean;
}

const ACCOUNT = `id::text, merchant_id::text, kind, currency, code_last4, customer_id::text, status, balance_minor, reserved_minor, expires_at,
                 (expires_at IS NOT NULL AND expires_at <= now()) AS expired`;

export async function account(tx: Tx, id: string): Promise<Account> {
  const [a] = await accounts(tx, [id]);
  if (a === undefined) {
    throw notFound("stored-value account");
  }
  return a;
}

/** The accounts with these ids, in one read (no lock). */
export async function accounts(tx: Tx, ids: readonly string[]): Promise<Account[]> {
  if (ids.length === 0) {
    return [];
  }
  const res = await tx.query<Account>(`SELECT ${ACCOUNT} FROM stored_value_accounts WHERE id = ANY ($1::uuid[]) ORDER BY id`, [[...new Set(ids)]]);
  return res.rows;
}

/** The gift card a shopper typed, tried under every configured key (current first). */
export async function giftCardByCode(tx: Tx, keys: GiftCardKey[], merchantID: string, code: string): Promise<Account | undefined> {
  const res = await tx.query<Account & { code_key_ref: string; code_hmac: Buffer }>(
    `SELECT ${ACCOUNT}, code_key_ref, code_hmac FROM stored_value_accounts
      WHERE merchant_id = $1::uuid AND kind = 'gift_card' AND code_hmac = ANY ($2::bytea[])`,
    [merchantID, keys.map((k) => codeHmac(k, code))],
  );
  // A code matches only under the key it was issued with.
  return res.rows.find((r) => {
    const k = keys.find((x) => x.ref === r.code_key_ref);
    return k !== undefined && codeHmac(k, code).equals(r.code_hmac);
  });
}

export type EntryKind = "issue" | "reserve" | "release" | "redeem" | "refund_credit";
export type SourceKind = "checkout" | "order" | "refund" | "purchase" | "support";

export interface Entry {
  id: string;
  account_id: string;
  kind: EntryKind;
  amount_minor: bigint;
  source_kind: SourceKind;
  source_id: string;
  balance_after: bigint;
  reserved_after: bigint;
  /** The order a redeem or a refund credit belongs to. */
  note: string | null;
  recorded_at: Date;
}

const ENTRY = `id::text, account_id::text, kind, amount_minor, source_kind, source_id, balance_after, reserved_after, note, recorded_at`;

/**
 * Writes one entry, or finds the one this source already wrote, under the account's row lock so a
 * concurrent retry waits and then finds it. `created` is false for a replay;
 * a replay with another amount is a 409, since the caller would otherwise believe it moved it.
 * 409 insufficient_balance when it would overdraw the account; 409 account_unavailable when the
 * account is frozen or expired. An issue or refund credit is recorded once per source in the whole
 * tenant when it is store credit for an order or a refund: a retry naming another customer cannot
 * credit twice.
 */
export async function entry(
  tx: Tx,
  accountID: string,
  kind: EntryKind,
  amount: bigint,
  sourceKind: SourceKind,
  sourceID: string,
  actor: string,
  note: string | null = null,
): Promise<{ entry: Entry; created: boolean }> {
  await tx.query(`SELECT 1 FROM stored_value_accounts WHERE id = $1::uuid FOR NO KEY UPDATE`, [accountID]);
  const prior = await tx.query<Entry>(
    `SELECT ${ENTRY} FROM stored_value_entries WHERE account_id = $1::uuid AND source_kind = $2 AND source_id = $3 AND kind = $4`,
    [accountID, sourceKind, sourceID, kind],
  );
  const e = prior.rows[0];
  if (e !== undefined) {
    if (e.amount_minor !== amount) {
      throw conflict("source_already_recorded", `this ${sourceKind} already recorded a ${kind} of ${e.amount_minor.toString()} on the account`);
    }
    return { entry: e, created: false };
  }
  // A plain INSERT: 0002's trigger refuses a duplicate before it moves anything. Only the refusals
  // below are answered; anything else propagates and aborts the transaction.
  await tx.query(`SAVEPOINT entry`);
  try {
    const res = await tx.query<Entry>(
      `INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, balance_after, reserved_after, actor, note)
       VALUES (app_current_tenant(), $1, $2, $3, $4, $5, 0, 0, $6, $7) RETURNING ${ENTRY}`,
      [accountID, kind, amount, sourceKind, sourceID, actor, note],
    );
    await tx.query(`RELEASE SAVEPOINT entry`);
    return { entry: res.rows[0] as Entry, created: true };
  } catch (err) {
    const state = sqlState(err);
    if (state !== "23505" && state !== "23514") {
      throw err;
    }
    await tx.query(`ROLLBACK TO SAVEPOINT entry`);
    if (state === "23505" && constraintOf(err) === "stored_value_credit_once_per_source") {
      throw conflict("source_already_recorded", `this ${sourceKind} already credited another account`);
    }
    if (state === "23514") {
      const c = constraintOf(err);
      if (c === "reserved_within_balance" || c === "stored_value_accounts_balance_minor_check" || c === "stored_value_accounts_reserved_minor_check") {
        throw conflict("insufficient_balance", "the account's available balance does not cover this");
      }
      throw conflict("account_unavailable", "the account is not active");
    }
    throw err;
  }
}

export function movement(meta: Meta, type: E.MovementType, a: Account, e: Entry, orderID = "") {
  return E.movement(meta, type, {
    accountId: a.id,
    entryId: e.id,
    accountKind: a.kind,
    currency: a.currency,
    amountMinor: e.amount_minor,
    balanceAfterMinor: e.balance_after,
    sourceKind: e.source_kind,
    sourceId: e.source_id,
    orderId: orderID,
    customerId: a.customer_id ?? "",
  });
}

export function accountView(a: Account) {
  return {
    id: a.id,
    merchant_id: a.merchant_id,
    kind: a.kind,
    currency: a.currency,
    code_last4: a.code_last4,
    customer_id: a.customer_id,
    status: a.expired && a.status === "active" ? "expired" : a.status,
    balance_minor: a.balance_minor.toString(),
    reserved_minor: a.reserved_minor.toString(),
    available_minor: (a.balance_minor - a.reserved_minor).toString(),
    expires_at: a.expires_at?.toISOString() ?? null,
  };
}

const entryView = (e: Entry) => ({
  id: e.id,
  kind: e.kind,
  amount_minor: e.amount_minor.toString(),
  source_kind: e.source_kind,
  source_id: e.source_id,
  balance_after_minor: e.balance_after.toString(),
  reserved_after_minor: e.reserved_after.toString(),
  order_id: e.note,
  recorded_at: e.recorded_at.toISOString(),
});

const metaFor = (c: { tenantID: string; correlationID: string; requestID: string }, merchantID: string): Meta => ({
  tenantID: c.tenantID,
  merchantID,
  correlationID: c.correlationID,
  causationID: c.requestID,
});

/** Issues a gift card (an admin, in the console). The answer carries the code; nothing else ever will. */
export async function issueGiftCard(tx: Tx, p: Principal, keys: GiftCardKey[], merchantID: string, b: S.CreateGiftCard) {
  await authorize(tx, p, merchantID, ADMINS, "merchant");
  const key = keys[0] as GiftCardKey;
  if (b.expires_at !== undefined && b.expires_at !== null && new Date(b.expires_at) <= new Date()) {
    throw unprocessable("invalid_expiry", "expires_at must be in the future");
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newCode();
    const plain = normalizeCode(code);
    try {
      await tx.query(`SAVEPOINT card`);
      const res = await tx.query<{ id: string }>(
        `INSERT INTO stored_value_accounts (tenant_id, merchant_id, kind, currency, code_hmac, code_key_ref, code_last4, expires_at)
         VALUES (app_current_tenant(), $1, 'gift_card', $2, $3, $4, $5, $6) RETURNING id::text`,
        [merchantID, b.currency, codeHmac(key, code), key.ref, plain.slice(-4), b.expires_at ?? null],
      );
      await tx.query(`RELEASE SAVEPOINT card`);
      const id = (res.rows[0] as { id: string }).id;
      const { entry: e } = await entry(tx, id, "issue", BigInt(b.amount_minor), "purchase", id, `${p.type}:${p.id}`);
      const a = await account(tx, id);
      await appendOutbox(tx, [
        movement(metaFor(p, merchantID), E.TYPES.storedValueIssued, a, e),
        audit(p, merchantID, {
          action: "gift_card.issued",
          subjectType: "gift_card",
          subjectID: id,
          details: { amount_minor: e.amount_minor, currency: a.currency, expires_at: a.expires_at },
        }),
      ]);
      return { ...accountView(a), code };
    } catch (err) {
      if (sqlState(err) === "23505" && constraintOf(err) === "gift_card_code_unique") {
        await tx.query(`ROLLBACK TO SAVEPOINT card`);
        continue; // 2^78 codes: a collision is all but impossible, but never an error
      }
      throw err;
    }
  }
  throw new Error("could not draw an unused gift card code");
}

/** An account and its latest entries (admins only: the ledger is the merchant's liability). */
export async function getAccount(tx: Tx, p: Principal, id: string) {
  const a = await account(tx, id);
  await authorize(tx, p, a.merchant_id, ADMINS, "stored-value account", false);
  const es = await tx.query<Entry>(`SELECT ${ENTRY} FROM stored_value_entries WHERE account_id = $1::uuid ORDER BY recorded_at DESC, id DESC LIMIT 100`, [id]);
  return { ...accountView(a), entries: es.rows.map(entryView) };
}

/**
 * Store credit for a customer (orders, refunds or support, through their service). One account per
 * customer and currency; the credit is idempotent by source.
 */
export async function issueStoreCredit(tx: Tx, svc: ServiceCaller, merchantID: string, b: S.IssueStoreCredit) {
  const m = await tx.query<{ status: string }>(`SELECT status FROM replica_merchants WHERE id = $1::uuid`, [merchantID]);
  if (m.rows[0] === undefined) {
    throw notFound("merchant");
  }
  await tx.query(
    `INSERT INTO stored_value_accounts (tenant_id, merchant_id, kind, currency, customer_id)
     VALUES (app_current_tenant(), $1, 'store_credit', $2, $3)
     ON CONFLICT (tenant_id, merchant_id, customer_id, currency) WHERE kind = 'store_credit' DO NOTHING`,
    [merchantID, b.currency, b.customer_id],
  );
  const found = await tx.query<{ id: string }>(
    `SELECT id::text FROM stored_value_accounts WHERE merchant_id = $1::uuid AND kind = 'store_credit' AND customer_id = $2::uuid AND currency = $3`,
    [merchantID, b.customer_id, b.currency],
  );
  const id = (found.rows[0] as { id: string }).id;
  const { entry: e, created } = await entry(tx, id, "issue", BigInt(b.amount_minor), b.source_kind, b.source_id, `service:${svc.service}`);
  const a = await account(tx, id);
  if (created) {
    await appendOutbox(tx, [movement(metaFor(svc, merchantID), E.TYPES.storedValueIssued, a, e)]);
  }
  return { ...accountView(a), entry: entryView(e), replayed: !created };
}

/**
 * Puts a refund back on the gift card the order was paid with (orders/payments, WF-17), at most what
 * the order redeemed from it, over all its refunds. Store credit for a refund is issueStoreCredit's.
 * 409 refund_exceeds_redeemed when the order took less than that from this card.
 */
export async function refundCredit(tx: Tx, svc: ServiceCaller, accountID: string, b: S.RefundCredit) {
  const before = await account(tx, accountID);
  if (before.kind !== "gift_card") {
    throw conflict("refund_exceeds_redeemed", "store credit pays for nothing here: issue store credit for the refund instead");
  }
  await tx.query(`SELECT 1 FROM stored_value_accounts WHERE id = $1::uuid FOR NO KEY UPDATE`, [accountID]);
  const sums = await tx.query<{ redeemed: bigint; refunded: bigint; this_refund: bigint | null }>(
    `SELECT coalesce(sum(amount_minor) FILTER (WHERE kind = 'redeem'), 0)::bigint AS redeemed,
            coalesce(sum(amount_minor) FILTER (WHERE kind = 'refund_credit' AND source_id <> $3), 0)::bigint AS refunded,
            sum(amount_minor) FILTER (WHERE kind = 'refund_credit' AND source_id = $3)::bigint AS this_refund
       FROM stored_value_entries WHERE account_id = $1::uuid AND note = $2 AND kind IN ('redeem', 'refund_credit')`,
    [accountID, b.order_id, b.refund_id],
  );
  const t = sums.rows[0] as { redeemed: bigint; refunded: bigint; this_refund: bigint | null };
  // A replay is entry()'s to answer; only a new refund is held to what is left.
  if (t.this_refund === null && t.refunded + BigInt(b.amount_minor) > t.redeemed) {
    throw conflict("refund_exceeds_redeemed", `the order redeemed ${t.redeemed.toString()} from this card and ${t.refunded.toString()} is already refunded`);
  }
  const { entry: e, created } = await entry(tx, accountID, "refund_credit", BigInt(b.amount_minor), "refund", b.refund_id, `service:${svc.service}`, b.order_id);
  const a = await account(tx, accountID);
  if (created) {
    await appendOutbox(tx, [movement(metaFor(svc, before.merchant_id), E.TYPES.storedValueRefunded, a, e, b.order_id)]);
  }
  return { ...accountView(a), entry: entryView(e), replayed: !created };
}
