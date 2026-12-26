// The saga's durable state (db/checkout 0001 + 0002), read and written inside one tenant transaction
// at a time. The database holds the saga's shape (legal moves, the frozen quote, INV-CK-1..3); this
// module holds the queries, and src/saga/saga.ts the order of things.
//
// Fencing: remote calls happen outside any transaction, so drivers are serialised by a lease, not a
// row lock. claim() takes the lease when it is free or lapsed; fence() starts every later
// transaction of the driver by renewing it, which also locks the row, and finds nothing when the lease
// went to someone else meanwhile: that driver throws LeaseLost and stops before it writes.
import type { Tx } from "@commerceos/runtime";

export type Status = "open" | "awaiting_payment" | "placing_order" | "completed" | "compensating" | "abandoned" | "failed" | "expired";
export const ENDED: readonly Status[] = ["abandoned", "failed", "expired"];

export type StepName =
  | "quote"
  | "reserve_stock"
  | "reserve_promotions"
  | "reserve_stored_value"
  | "create_payment_intent"
  | "place_order"
  | "confirm_stock"
  | "redeem_promotions"
  | "redeem_stored_value";
export type StepState = "started" | "succeeded" | "failed" | "unknown" | "compensating" | "compensated";

/** Undone in this order (the reverse of how they were taken). pricing holds codes and stored value in one call. */
export const RESERVATIONS: readonly StepName[] = ["create_payment_intent", "reserve_promotions", "reserve_stock"];
export const POST_PIVOT: readonly StepName[] = ["confirm_stock", "redeem_promotions"];

export interface Row {
  id: string;
  merchant_id: string;
  cart_ref: string;
  cart_version: bigint;
  customer_id: string | null;
  currency: string;
  status: Status;
  quote_id: string | null;
  quote_hash: Buffer | null;
  quote_total_minor: bigint | null;
  quote_expires_at: Date | null;
  stored_value_minor: bigint;
  provider_amount_minor: bigint | null;
  payment_intent_id: string | null;
  payment_status_seen: string | null;
  payment_amount_seen_minor: bigint | null;
  order_id: string | null;
  order_number: string | null;
  placed_at: Date | null;
  failure_reason: string | null;
  expires_at: Date;
  created_at: Date;
  /** expires_at has passed, by the database's clock. */
  past_expiry: boolean;
  /** The quote has expired, by the database's clock (false without a quote). */
  quote_past: boolean;
}

export interface Step {
  step: StepName;
  state: StepState;
  attempts: number;
  remote_ref: string | null;
  error_code: string | null;
  idempotency_key: string;
  /** Set by begin() when the step already existed: an earlier attempt may have been sent. */
  resumed?: boolean;
}

export class LeaseLost extends Error {
  constructor(id: string) {
    super(`checkout ${id}: another driver holds it`);
  }
}

const COLS = `id::text, merchant_id::text, cart_ref, cart_version, customer_id::text, currency, status, quote_id::text, quote_hash,
  quote_total_minor, quote_expires_at, stored_value_minor, provider_amount_minor, payment_intent_id::text, payment_status_seen,
  payment_amount_seen_minor, order_id::text, order_number, placed_at, failure_reason, expires_at, created_at,
  expires_at <= clock_timestamp() AS past_expiry, coalesce(quote_expires_at <= clock_timestamp(), false) AS quote_past`;
const STEP_COLS = `step, state, attempts, remote_ref, error_code, idempotency_key`;

export async function load(tx: Tx, id: string): Promise<Row | null> {
  const r = await tx.query<Row>(`SELECT ${COLS} FROM checkouts WHERE id = $1::uuid`, [id]);
  return r.rows[0] ?? null;
}

/** The checkout a StartCheckout key created, with the hash of the request that created it. */
export async function byKey(tx: Tx, key: string): Promise<{ row: Row; requestHash: Buffer } | null> {
  const r = await tx.query<Row & { request_hash: Buffer }>(
    `SELECT ${COLS}, (SELECT d.request_hash FROM checkout_details d WHERE d.tenant_id = checkouts.tenant_id AND d.checkout_id = checkouts.id) AS request_hash
       FROM checkouts WHERE idempotency_key = $1`,
    [key],
  );
  const row = r.rows[0];
  return row === undefined ? null : { row, requestHash: row.request_hash };
}

/** Takes the driver lease when it is free, lapsed or already ours; null when another driver holds it. */
export async function claim(tx: Tx, id: string, owner: string, leaseMs: number): Promise<Row | null> {
  const r = await tx.query<Row>(
    `UPDATE checkouts SET lease_owner = $2::uuid, lease_until = clock_timestamp() + $3 * interval '1 millisecond'
      WHERE id = $1::uuid AND (lease_until IS NULL OR lease_until <= clock_timestamp() OR lease_owner = $2::uuid)
      RETURNING ${COLS}`,
    [id, owner, leaseMs],
  );
  return r.rows[0] ?? null;
}

/** Renews our lease and locks the row; throws LeaseLost when the lease is no longer ours. */
export async function fence(tx: Tx, id: string, owner: string, leaseMs: number): Promise<Row> {
  const r = await tx.query<Row>(
    `UPDATE checkouts SET lease_until = clock_timestamp() + $3 * interval '1 millisecond'
      WHERE id = $1::uuid AND lease_owner = $2::uuid AND lease_until > clock_timestamp()
      RETURNING ${COLS}`,
    [id, owner, leaseMs],
  );
  const row = r.rows[0];
  if (row === undefined) {
    throw new LeaseLost(id);
  }
  return row;
}

/** Gives the lease back so the next driver need not wait for it to lapse. */
export async function letGo(tx: Tx, id: string, owner: string): Promise<void> {
  await tx.query(`UPDATE checkouts SET lease_owner = NULL, lease_until = NULL WHERE id = $1::uuid AND lease_owner = $2::uuid`, [id, owner]);
}

export async function steps(tx: Tx, id: string): Promise<Map<StepName, Step>> {
  const r = await tx.query<Step>(`SELECT ${STEP_COLS} FROM checkout_steps WHERE checkout_id = $1::uuid`, [id]);
  return new Map(r.rows.map((s) => [s.step, s]));
}

/**
 * Records that a step is about to be called (CK-2: before the call). A new step starts; a failed one
 * starts again; started and unknown ones are retried as they are, with the same key; succeeded and
 * compensating ones are returned for the caller to act on, not to call again.
 */
export async function begin(tx: Tx, id: string, step: StepName): Promise<Step> {
  // Read first: the step guard runs before an ON CONFLICT is detected, so inserting a step that
  // already exists could raise from the checkout's status instead of returning the step.
  const existing = (await steps(tx, id)).get(step);
  if (existing !== undefined && existing.state !== "failed") {
    return { ...existing, resumed: true };
  }
  const ins = await tx.query<Step>(
    `INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key)
     VALUES (app_current_tenant(), $1::uuid, $2, 'checkout:' || $1 || ':' || $2)
     ON CONFLICT (tenant_id, checkout_id, step) DO NOTHING
     RETURNING ${STEP_COLS}`,
    [id, step],
  );
  if (ins.rows[0] !== undefined) {
    return ins.rows[0];
  }
  const cur = (await steps(tx, id)).get(step);
  if (cur === undefined) {
    throw new Error(`step ${step} of checkout ${id} vanished`);
  }
  if (cur.state !== "failed") {
    return cur;
  }
  const r = await tx.query<Step>(`UPDATE checkout_steps SET state = 'started', error_code = NULL WHERE checkout_id = $1::uuid AND step = $2 RETURNING ${STEP_COLS}`, [id, step]);
  return r.rows[0] as Step;
}

export type Finish = { state: "succeeded"; ref?: string | null } | { state: "failed" | "unknown"; code: string };

/**
 * Notes that a call was not sent (the breaker was open, or our credentials were refused): no attempt
 * is counted and the state stays, but finished_at moves, so the sweeper's backoff still applies.
 */
export async function touch(tx: Tx, id: string, step: StepName): Promise<void> {
  await tx.query(`UPDATE checkout_steps SET finished_at = now() WHERE checkout_id = $1::uuid AND step = $2`, [id, step]);
}

/**
 * Records a call's outcome. A retry that stays unknown still counts as an attempt, and every outcome
 * stamps finished_at (the guard does so only on a change of state), which the sweeper's backoff reads.
 */
export async function finish(tx: Tx, id: string, step: StepName, f: Finish): Promise<Step> {
  const r = await tx.query<Step>(
    `UPDATE checkout_steps
        SET state = $3, remote_ref = coalesce($4, remote_ref), error_code = $5, finished_at = now(),
            attempts = attempts + CASE WHEN state = 'unknown' AND $3 = 'unknown' THEN 1 ELSE 0 END
      WHERE checkout_id = $1::uuid AND step = $2
      RETURNING ${STEP_COLS}`,
    [id, step, f.state, f.state === "succeeded" ? (f.ref ?? null) : null, f.state === "succeeded" ? null : f.code.slice(0, 200)],
  );
  const s = r.rows[0];
  if (s === undefined) {
    throw new Error(`step ${step} of checkout ${id} was never begun`);
  }
  return s;
}

/**
 * Records that a reservation is about to be undone (before the call, like any step). A step whose
 * call was interrupted (still started) may have happened at the callee, so it is first marked unknown:
 * it is undone like a success.
 */
export async function compensating(tx: Tx, id: string, step: StepName): Promise<void> {
  await tx.query(`UPDATE checkout_steps SET state = 'unknown', error_code = 'interrupted' WHERE checkout_id = $1::uuid AND step = $2 AND state = 'started'`, [id, step]);
  await tx.query(`UPDATE checkout_steps SET state = 'compensating' WHERE checkout_id = $1::uuid AND step = $2 AND state IN ('succeeded', 'unknown', 'compensating')`, [
    id,
    step,
  ]);
}

export async function compensated(tx: Tx, id: string, step: StepName): Promise<void> {
  await tx.query(`UPDATE checkout_steps SET state = 'compensated', compensated_at = now() WHERE checkout_id = $1::uuid AND step = $2 AND state = 'compensating'`, [id, step]);
}

export async function setStatus(tx: Tx, id: string, to: Status, failureReason?: string): Promise<Row> {
  const r = await tx.query<Row>(`UPDATE checkouts SET status = $2, failure_reason = coalesce($3, failure_reason) WHERE id = $1::uuid RETURNING ${COLS}`, [
    id,
    to,
    failureReason ?? null,
  ]);
  return r.rows[0] as Row;
}

export interface Line {
  variant_id: string;
  quantity: number;
}

export async function lines(tx: Tx, id: string): Promise<Line[]> {
  const r = await tx.query<Line>(`SELECT variant_id::text, quantity FROM checkout_lines WHERE checkout_id = $1::uuid ORDER BY variant_id`, [id]);
  return r.rows;
}

export interface Details {
  codes: string[];
  ship_country: string | null;
  ship_subdivision: string;
  shipping_rate_id: string | null;
  fulfilment_method: "ship" | "pickup" | null;
  key_ref: string | null;
  contact_sealed: Buffer | null;
  gift_cards_sealed: Buffer | null;
}

export async function details(tx: Tx, id: string): Promise<Details> {
  const r = await tx.query<Details>(
    `SELECT codes, ship_country, ship_subdivision, shipping_rate_id::text, fulfilment_method, key_ref, contact_sealed, gift_cards_sealed
       FROM checkout_details WHERE checkout_id = $1::uuid`,
    [id],
  );
  const d = r.rows[0];
  if (d === undefined) {
    throw new Error(`checkout ${id} has no details`);
  }
  return d;
}

export interface StoredValueTender {
  account_id: string;
  amount_minor: bigint;
}

export async function storedValue(tx: Tx, id: string): Promise<StoredValueTender[]> {
  const r = await tx.query<StoredValueTender>(`SELECT account_id::text, amount_minor FROM checkout_stored_value WHERE checkout_id = $1::uuid ORDER BY account_id`, [id]);
  return r.rows;
}
