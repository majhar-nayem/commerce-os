// Saga S4, the checkout (Part 05 §5.14.5, CK-1..3). One orchestrator owns the outcome:
//
//   start     copy the cart's lines, seal the contact details, price a binding quote        status open
//   pay       the shopper accepts that quote: reserve stock, hold promotions and gift cards,
//             create the payment intent for what the gift cards do not cover              awaiting_payment
//   payment   retrieve the intent (PAY-1: the provider's word, never the browser's); once it is
//             authorised or captured for exactly the provider amount, start the pivot         placing_order
//   pivot     PlaceOrder, idempotent per checkout (INV-CK-1)                               completed
//   after     confirm the stock reservation to the order, redeem the holds: forward only
//
// Before the pivot every failure compensates in reverse (cancel the intent, release the holds, release
// the stock) and the checkout ends abandoned, failed or expired. After the pivot nothing is undone
// (CK-3): a post-pivot step that fails is retried by the sweeper and never rolls the order back.
//
// Every step is written to checkout_steps before its call (CK-2) and carries the key derived from the
// checkout and step, so whichever driver resumes it, the callee's idempotency makes the retry harmless.
// A call's outcome is ok, refused (definite) or unknown, and unknown is never read as either: an
// unknown reservation is undone like a success, an unknown PlaceOrder is settled by asking orders.
//
// One driver at a time per checkout, by a fenced lease (src/saga/store.ts). An HTTP request drives
// what the shopper waits for; the sweeper (src/saga/sweeper.ts) drives the rest: payments that settle
// late, pivots and compensations interrupted by a crash, post-pivot steps, and expiry.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendOutbox, inTenant, sqlState, type Meta, type OutboxRow, type Pool, type Tx } from "@commerceos/runtime";
import type { Logger } from "pino";
import { v4 as uuidv4, v7 as uuidv7 } from "uuid";
import { CartError, type Cart, type CartStore } from "../carts/port.js";
import type { Outcome } from "../clients/http.js";
import type { PlacedOrder, Services, Tender } from "../clients/services.js";
import type { Config } from "../config.js";
import * as E from "../events.js";
import { ApiError, conflict, notFound, retryLater, unprocessable, type ServiceCaller, type Shopper } from "../model.js";
import { accessToken, accessTokenMatches, open, seal } from "../pii.js";
import type * as S from "../schemas.js";
import * as db from "./store.js";

export interface Deps {
  pool: Pool;
  svc: Services;
  carts: CartStore;
  cfg: Config;
  log: Logger;
}

/** One driver's hold on one checkout, for the length of one drive. */
interface Drive {
  tenantID: string;
  correlationID: string;
  requestID: string;
  id: string;
  owner: string;
}

/** What one call of a forward step came to. */
type StepResult<T> = { kind: "ok"; body: T | null } | { kind: "refused"; code: string; status: number } | { kind: "unknown"; reason: string };

/** Inline tries for a step the shopper waits on; the sweeper retries the rest later. */
const TRIES = 3;
/** Unknown PlaceOrder attempts before orders is asked whether the order exists. */
const PLACE_ATTEMPTS = 6;
/** Post-pivot attempts after which every further failure is logged for an operator. */
const OPERATOR_AFTER = 10;
/** A stock hold outlives its checkout by this much, so it is released by checkout, not by expiry. */
const HOLD_MARGIN_S = 300;
/** What src/clients/http.ts reports when the breaker stopped a call before it was sent. */
const CIRCUIT_OPEN = "circuit open";

export interface View {
  id: string;
  status: db.Status;
  cart_id: string;
  cart_version: string;
  currency: string;
  customer_id: string | null;
  quote: { id: string; total_minor: string; expires_at: string } | null;
  stored_value_minor: string;
  provider_amount_minor: string | null;
  payment: { intent_id: string; status_seen: string | null } | null;
  order_id: string | null;
  /** What the shopper calls the order by. */
  order_number: string | null;
  failure_reason: string | null;
  expires_at: string;
}

export function view(r: db.Row): View {
  return {
    id: r.id,
    status: r.status,
    cart_id: r.cart_ref,
    cart_version: r.cart_version.toString(),
    currency: r.currency,
    customer_id: r.customer_id,
    quote:
      r.quote_id === null || r.quote_total_minor === null || r.quote_expires_at === null
        ? null
        : { id: r.quote_id, total_minor: r.quote_total_minor.toString(), expires_at: r.quote_expires_at.toISOString() },
    stored_value_minor: r.stored_value_minor.toString(),
    provider_amount_minor: r.provider_amount_minor?.toString() ?? null,
    payment: r.payment_intent_id === null ? null : { intent_id: r.payment_intent_id, status_seen: r.payment_status_seen },
    order_id: r.order_id,
    order_number: r.order_number,
    failure_reason: r.failure_reason,
    expires_at: r.expires_at.toISOString(),
  };
}

/** Canonical JSON (sorted keys, bigints as strings) for the StartCheckout request hash. */
function canonical(v: unknown): string {
  if (typeof v === "bigint") {
    return JSON.stringify(v.toString());
  }
  if (Array.isArray(v)) {
    return `[${v.map(canonical).join(",")}]`;
  }
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

const backoff = (attempt: number) => new Promise<void>((resolve) => setTimeout(resolve, 100 * 4 ** attempt));

/** Payment statuses as checkout records them (payment_status_seen); null when there is nothing to record. */
function seenAs(status: string): "requires_action" | "authorised" | "captured" | "failed" | null {
  switch (status) {
    case "authorised":
    case "captured":
    case "failed":
      return status;
    case "requires_action":
    case "processing":
      return "requires_action";
    default:
      return null;
  }
}

export class Checkouts {
  constructor(private readonly d: Deps) {}

  // ------------------------------------------------------------------ plumbing

  private meta(dr: { tenantID: string; correlationID: string; requestID: string }, merchantID: string): Meta {
    return { tenantID: dr.tenantID, merchantID, correlationID: dr.correlationID, causationID: dr.requestID };
  }

  /** One transaction of the driver: renews the lease (or throws LeaseLost) and hands over the row. */
  private step<T>(dr: Drive, fn: (tx: Tx, row: db.Row) => Promise<T>): Promise<T> {
    return inTenant(this.d.pool, dr.tenantID, async (tx) => fn(tx, await db.fence(tx, dr.id, dr.owner, this.d.cfg.leaseMs)));
  }

  /** Runs fn as the checkout's one driver, or answers 503 when another driver holds it. */
  private async drive<T>(c: { tenantID: string; correlationID: string; requestID: string }, id: string, fn: (dr: Drive, row: db.Row) => Promise<T>): Promise<T> {
    const dr: Drive = { ...c, id, owner: uuidv4() };
    const row = await inTenant(this.d.pool, c.tenantID, (tx) => db.claim(tx, id, dr.owner, this.d.cfg.leaseMs));
    if (row === null) {
      throw retryLater("checkout_busy", "the checkout is being worked on: retry shortly", { checkout_id: id });
    }
    try {
      return await fn(dr, row);
    } catch (err) {
      if (err instanceof db.LeaseLost) {
        throw retryLater("checkout_busy", "the checkout is being worked on: retry shortly", { checkout_id: id });
      }
      throw err;
    } finally {
      await inTenant(this.d.pool, c.tenantID, (tx) => db.letGo(tx, id, dr.owner)).catch((err: unknown) => this.d.log.warn({ err, checkout_id: id }, "lease release failed; it will lapse"));
    }
  }

  private async current(dr: Drive): Promise<db.Row> {
    return this.step(dr, async (_, row) => row);
  }

  /**
   * One call of a forward step, written before and after (CK-2), retried with the same key while its
   * outcome is unknown. On success the step is recorded first, with the remote reference `ref` picks,
   * and `onOk` then runs in the same transaction: the pivot needs place_order succeeded before the
   * checkout may complete (0001). What `onOk` returns goes into the step's event. A step that already succeeded is not called again.
   */
  private async forward<T>(
    dr: Drive,
    name: db.StepName,
    call: (key: string) => Promise<Outcome<T>>,
    ref: (body: T) => string | null,
    onOk: (tx: Tx, row: db.Row, body: T) => Promise<{ coversTotal: boolean } | void> = async () => undefined,
    tries = TRIES,
  ): Promise<StepResult<T>> {
    for (let i = 0; ; i++) {
      const s = await this.step(dr, (tx) => db.begin(tx, dr.id, name));
      if (s.state === "succeeded") {
        return { kind: "ok", body: null };
      }
      if (s.state === "compensating" || s.state === "compensated") {
        throw conflict("checkout_compensating", `the checkout is being undone: ${name} cannot run`);
      }
      const out = await call(s.idempotency_key);
      if (out.kind === "unknown" && out.reason.endsWith(CIRCUIT_OPEN)) {
        // Nothing was sent: not an attempt, and the step stays as it was (finished_at moves for backoff).
        await this.step(dr, (tx) => db.touch(tx, dr.id, name));
        return { kind: "unknown", reason: out.reason };
      }
      if (out.kind === "refused" && out.code === "dependency_auth") {
        // checkout's own credentials are wrong: an operator's problem, not the shopper's. Nothing happened
        // at the callee; the step stays as it was and the shopper can retry once it is fixed.
        this.d.log.error({ checkout_id: dr.id, step: name, detail: out.detail }, "a dependency refused checkout's credentials");
        await this.step(dr, (tx) => db.touch(tx, dr.id, name));
        return { kind: "unknown", reason: "dependency_auth" };
      }
      if (out.kind === "ok") {
        await this.step(dr, async (tx, row) => {
          const done = await db.finish(tx, dr.id, name, { state: "succeeded", ref: ref(out.body) });
          const said = await onOk(tx, row, out.body);
          await appendOutbox(tx, [E.stepCompleted(this.meta(dr, row.merchant_id), { checkoutId: dr.id, cartRef: row.cart_ref, step: name, attempts: done.attempts, ...said })]);
        });
        return { kind: "ok", body: out.body };
      }
      if (out.kind === "refused") {
        // A step resumed in `started` was interrupted mid-call (a crash) or short-circuited: we cannot
        // tell which, so it is treated like unknown. Undoing a call that never landed is harmless.
        // Post-pivot steps are begun ahead of time by completeIn and are never undone, so they are left out.
        if (s.state === "unknown" || (s.state === "started" && s.resumed === true && !(db.POST_PIVOT as readonly string[]).includes(name))) {
          // An earlier attempt may have landed: a refusal now (say, "key in flight") does not prove it
          // did not. The step stays unknown, so compensation undoes it like a success.
          await this.step(dr, (tx) => db.finish(tx, dr.id, name, { state: "unknown", code: `refused_after_unknown:${out.code}` }));
        } else {
          await this.step(dr, (tx) => db.finish(tx, dr.id, name, { state: "failed", code: out.code }));
        }
        return { kind: "refused", code: out.code, status: out.status };
      }
      await this.step(dr, (tx) => db.finish(tx, dr.id, name, { state: "unknown", code: out.reason }));
      this.d.log.warn({ checkout_id: dr.id, step: name, reason: out.reason, attempt: i + 1 }, "step outcome unknown; retrying with the same key");
      if (i + 1 >= tries) {
        return { kind: "unknown", reason: out.reason };
      }
      await backoff(i);
    }
  }

  private ctx(dr: Drive) {
    return { tenantID: dr.tenantID, correlationID: dr.correlationID };
  }

  // ------------------------------------------------------------------ access

  private async visible(s: Shopper, id: string): Promise<db.Row> {
    const row = await inTenant(this.d.pool, s.tenantID, (tx) => db.load(tx, id));
    if (row === null || !this.mayAccess(s, row)) {
      throw notFound("checkout");
    }
    return row;
  }

  /** A customer's checkout is theirs alone; a guest's needs its access token. Anyone else learns nothing (404). */
  private mayAccess(s: Shopper, row: db.Row): boolean {
    if (row.customer_id !== null) {
      return s.customerID === row.customer_id;
    }
    return accessTokenMatches(this.d.cfg.accessKey, s.tenantID, row.id, s.checkoutToken);
  }

  async get(s: Shopper, id: string): Promise<View> {
    return view(await this.visible(s, id));
  }

  /** Whether a cart became an order, or is becoming one. */
  async bought(tenantID: string, cartID: string): Promise<boolean> {
    return inTenant(this.d.pool, tenantID, async (tx) => (await tx.query(`SELECT 1 FROM checkouts WHERE cart_ref = $1 AND status IN ('placing_order', 'completed') LIMIT 1`, [cartID])).rowCount === 1);
  }

  // ------------------------------------------------------------------ start

  /**
   * StartCheckout (idempotent per Idempotency-Key): copies the cart as it is at cart_version, then
   * prices a binding quote. The same key with another request is refused; with the same request it
   * resumes and returns the same checkout.
   */
  async start(s: Shopper, key: string, b: S.StartCheckout): Promise<{ status: number; body: View & { access_token?: string } }> {
    // Keyed, so the stored hash cannot be used to confirm a guessed email or gift-card code offline.
    const requestHash = createHmac("sha256", this.d.cfg.accessKey).update(`checkout-request/v1\n${s.tenantID}\n${canonical({ ...b, customer_id: s.customerID })}`, "utf8").digest();
    const prior = await inTenant(this.d.pool, s.tenantID, (tx) => db.byKey(tx, key));
    let id: string;
    if (prior !== null) {
      // A replay hands back the checkout, and a guest's access token with it: only to whoever holds the cart.
      const cart = await this.d.carts.read(s.tenantID, b.cart_id);
      if (cart === null || cart.id !== prior.row.cart_ref || !Checkouts.ownsCart(s, cart)) {
        throw notFound("cart");
      }
      if (!timingSafeEqual(prior.requestHash, requestHash) || prior.row.customer_id !== s.customerID) {
        throw unprocessable("idempotency_key_reused", "this Idempotency-Key started a different checkout");
      }
      id = prior.row.id;
    } else {
      id = await this.create(s, key, b, requestHash);
    }
    const row = await this.priced(s, id);
    const body = { ...view(row), ...(row.customer_id === null ? { access_token: accessToken(this.d.cfg.accessKey, s.tenantID, id) } : {}) };
    if (row.quote_id === null && row.status !== "open") {
      throw unprocessable(row.failure_reason ?? "quote_refused", "the cart could not be priced", { checkout: body });
    }
    return { status: prior === null ? 201 : 200, body };
  }

  private async create(s: Shopper, key: string, b: S.StartCheckout, requestHash: Buffer): Promise<string> {
    const cart = await this.d.carts.read(s.tenantID, b.cart_id);
    if (cart === null || !Checkouts.ownsCart(s, cart)) {
      throw notFound("cart");
    }
    if (cart.mergedInto !== null) {
      throw conflict("cart_closed", "the cart was merged into the customer's cart: check out that one", { merged_into: cart.mergedInto });
    }
    if (cart.version !== b.cart_version) {
      throw conflict("cart_changed", "the cart changed since it was shown: review it and start again", { current_version: cart.version });
    }
    if (cart.lines.size === 0) {
      throw unprocessable("cart_empty", "the cart has no lines");
    }
    const id = uuidv7();
    const contact = seal(this.d.cfg.piiKeys, s.tenantID, id, "contact", b.contact);
    const gifts = b.gift_cards.length === 0 ? null : seal(this.d.cfg.piiKeys, s.tenantID, id, "gift_cards", b.gift_cards.map((g) => ({ code: g.code, amount_minor: g.amount_minor.toString() })));
    return inTenant(this.d.pool, s.tenantID, async (tx) => {
      const m = await tx.query<{ status: string }>(`SELECT status FROM replica_merchants WHERE id = $1::uuid`, [cart.merchantID]);
      if (m.rows[0] === undefined) {
        throw notFound("cart");
      }
      if (m.rows[0].status !== "active") {
        throw conflict("merchant_inactive", "this shop is not taking orders");
      }
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, customer_id, idempotency_key, currency, expires_at)
         VALUES (app_current_tenant(), $1::uuid, $2::uuid, $3, $4, $5::uuid, $6, $7, now() + $8 * interval '1 millisecond')
         ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
         RETURNING id::text`,
        [id, cart.merchantID, cart.id, cart.version, s.customerID, key, cart.currency, this.d.cfg.checkoutTtlMs],
      );
      if (ins.rows[0] === undefined) {
        // A concurrent request with the same key won: it decides, this one replays it.
        const won = await db.byKey(tx, key);
        if (won === null || !won.requestHash.equals(requestHash)) {
          throw unprocessable("idempotency_key_reused", "this Idempotency-Key started a different checkout");
        }
        return won.row.id;
      }
      const ls = [...cart.lines.entries()].sort(([a], [b2]) => (a < b2 ? -1 : 1));
      await tx.query(
        `INSERT INTO checkout_lines (tenant_id, checkout_id, variant_id, quantity)
         SELECT app_current_tenant(), $1::uuid, v, q FROM unnest($2::uuid[], $3::int[]) AS x (v, q)`,
        [id, ls.map(([v]) => v), ls.map(([, q]) => q)],
      );
      await tx.query(
        `INSERT INTO checkout_details (tenant_id, checkout_id, request_hash, codes, ship_country, ship_subdivision, shipping_rate_id, key_ref, contact_sealed, gift_cards_sealed,
                                       fulfilment_method)
         VALUES (app_current_tenant(), $1::uuid, $2, $3, $4, $5, $6::uuid, $7, $8, $9, $10)`,
        [
          id,
          requestHash,
          b.codes,
          b.ship_to?.country ?? null,
          b.ship_to?.subdivision ?? "",
          b.shipping_rate_id ?? null,
          contact.keyRef,
          contact.sealed,
          gifts?.sealed ?? null,
          b.fulfilment_method ?? (b.ship_to === undefined ? null : "ship"),
        ],
      );
      return id;
    });
  }

  /** Prices the checkout once (the quote step); a refusal ends it as failed, nothing being held yet. */
  private async priced(c: Shopper, id: string): Promise<db.Row> {
    return this.drive(c, id, async (dr, row) => {
      if (row.quote_id !== null || row.status !== "open") {
        return row;
      }
      const ls = await this.step(dr, (tx) => db.lines(tx, id));
      const det = await this.step(dr, (tx) => db.details(tx, id));
      const r = await this.forward(
        dr,
        "quote",
        () =>
          this.d.svc.pricing.quote(this.ctx(dr), {
            checkout_id: id,
            merchant_id: row.merchant_id,
            currency: row.currency,
            customer_id: row.customer_id,
            lines: ls.map((l) => ({ line_id: l.variant_id, variant_id: l.variant_id, quantity: l.quantity })),
            codes: det.codes,
            ship_to: det.ship_country === null ? null : { country: det.ship_country, subdivision: det.ship_subdivision },
            shipping_rate_id: det.shipping_rate_id,
          }),
        (q) => q.id,
        async (tx, cur, q) => {
          if (q.checkout_id !== id || q.currency !== cur.currency) {
            throw new Error(`pricing returned a quote for checkout ${q.checkout_id} in ${q.currency}`);
          }
          const up = await tx.query<db.Row>(
            `UPDATE checkouts SET quote_id = $2::uuid, quote_hash = decode($3, 'hex'), quote_total_minor = $4, quote_expires_at = $5
              WHERE id = $1::uuid RETURNING id`,
            [id, q.id, q.quote_hash, q.total_minor, q.expires_at],
          );
          if (up.rowCount !== 1) {
            throw new Error(`checkout ${id} vanished while pricing`);
          }
          await appendOutbox(tx, [
            E.started(this.meta(dr, cur.merchant_id), {
              checkoutId: id,
              cartRef: cur.cart_ref,
              cartVersion: cur.cart_version,
              customerId: cur.customer_id ?? "",
              currency: cur.currency,
              quoteId: q.id,
              quoteTotalMinor: q.total_minor,
              expiresAt: E.ts(cur.expires_at),
            }),
          ]);
        },
      );
      if (r.kind === "refused") {
        await this.end(dr, r.code, "failed", "quote");
      } else if (r.kind === "unknown") {
        throw retryLater("dependency_unavailable", "pricing did not answer: send the same request again", { checkout_id: id });
      }
      return this.current(dr);
    });
  }

  // ------------------------------------------------------------------ pay

  /**
   * The shopper accepts the quote they were shown (A4: a changed price is shown before anything is
   * reserved): reserve stock, hold promotions and gift cards, create the intent for the rest.
   * Returns the client secret reference the storefront hands the provider's hosted fields; checkout
   * neither stores nor logs it.
   */
  async pay(s: Shopper, id: string, b: S.Pay): Promise<{ checkout: View; payment: { intent_id: string; client_secret_ref: string } | null }> {
    await this.visible(s, id);
    return this.drive(s, id, async (dr, row) => {
      if (row.quote_id !== b.quote_id) {
        throw conflict("quote_changed", "this is not the checkout's quote: reload the checkout", { quote_id: row.quote_id });
      }
      if (row.status === "awaiting_payment" || row.status === "placing_order" || row.status === "completed") {
        return { checkout: view(row), payment: row.status === "awaiting_payment" ? await this.secret(dr, row) : null };
      }
      if (row.status !== "open") {
        throw conflict("checkout_ended", `the checkout is ${row.status}`, { checkout: view(row) });
      }
      if (row.quote_past || row.past_expiry) {
        await this.end(dr, row.quote_past ? "quote_expired" : "expired", row.quote_past ? "failed" : "expired");
        throw conflict("quote_expired", "the quote has expired: start a new checkout", { checkout: view(await this.current(dr)) });
      }
      const failed = async (code: string, step: db.StepName, status: number) => {
        await this.end(dr, code, "failed", step);
        throw new ApiError(status === 422 ? 422 : 409, code, `the checkout failed at ${step}`, { checkout: view(await this.current(dr)) });
      };
      const unknown = (step: db.StepName) => {
        throw retryLater("dependency_unavailable", `${step} did not complete: retry the payment`, { checkout_id: id });
      };

      // Stock first: it is the most likely refusal, and the cheapest to undo.
      const ls = await this.step(dr, (tx) => db.lines(tx, id));
      const holdS = Math.min(3600, Math.max(60, Math.ceil((row.expires_at.getTime() - Date.now()) / 1000) + HOLD_MARGIN_S));
      const stock = await this.forward(
        dr,
        "reserve_stock",
        () => this.d.svc.inventory.reserve(this.ctx(dr), row.merchant_id, `checkout:${id}`, ls, holdS),
        (r) => r.id,
        async (_, __, r) => {
          if (r.owner !== `checkout:${id}` || r.status !== "held") {
            throw new Error(`inventory returned reservation ${r.id} of ${r.owner} in ${r.status}`);
          }
        },
      );
      if (stock.kind === "refused") {
        return failed(stock.code, "reserve_stock", stock.status);
      }
      if (stock.kind === "unknown") {
        return unknown("reserve_stock");
      }

      // Promotions and gift cards: pricing holds both in one all-or-nothing call.
      const det = await this.step(dr, (tx) => db.details(tx, id));
      const giftCards =
        det.gift_cards_sealed === null || det.key_ref === null
          ? []
          : (open(this.d.cfg.piiKeys, det.key_ref, dr.tenantID, id, "gift_cards", det.gift_cards_sealed) as { code: string; amount_minor: string }[]);
      const quoteID = row.quote_id;
      const holds = await this.forward(
        dr,
        "reserve_promotions",
        () => this.d.svc.pricing.reserve(this.ctx(dr), id, quoteID, giftCards),
        () => null,
        async (tx, cur, h) => {
          const mine = h.gift_cards.filter((g) => g.quote_id === quoteID && g.status === "reserved");
          const total = mine.reduce((sum, g) => sum + g.amount_minor, 0n);
          // The declared total and the tenders change together: the deferred check sees both (0001).
          await tx.query(`UPDATE checkouts SET stored_value_minor = $2 WHERE id = $1::uuid`, [id, total]);
          if (mine.length > 0) {
            await tx.query(
              `INSERT INTO checkout_stored_value (tenant_id, checkout_id, account_id, amount_minor)
               SELECT app_current_tenant(), $1::uuid, a, m FROM unnest($2::uuid[], $3::bigint[]) AS x (a, m)
               ON CONFLICT (tenant_id, checkout_id, account_id) DO UPDATE SET amount_minor = EXCLUDED.amount_minor`,
              [id, mine.map((g) => g.account_id), mine.map((g) => g.amount_minor.toString())],
            );
          }
          // The codes have done their job: pricing holds the amounts now.
          await tx.query(`UPDATE checkout_details SET gift_cards_sealed = NULL WHERE checkout_id = $1::uuid AND gift_cards_sealed IS NOT NULL`, [id]);
          return { coversTotal: total === cur.quote_total_minor };
        },
      );
      if (holds.kind === "refused") {
        // Every gift-card refusal looks the same to the shopper, so a refusal is no oracle for which
        // codes exist; the precise code is in the step log.
        return failed(/gift_card|stored_value/.test(holds.code) ? "gift_card_unavailable" : holds.code, "reserve_promotions", holds.status);
      }
      if (holds.kind === "unknown") {
        return unknown("reserve_promotions");
      }

      const priced = await this.current(dr);
      if (priced.provider_amount_minor === 0n) {
        // Gift cards cover everything (A1): no intent; straight to the pivot.
        const moved = await this.toPivot(dr, null);
        if (moved !== null) {
          await this.place(dr);
        }
        return { checkout: view(await this.current(dr)), payment: null };
      }
      const created = await this.createIntent(dr, priced);
      if (created.kind === "refused") {
        return failed(created.code, "create_payment_intent", created.status);
      }
      if (created.kind === "unknown") {
        return unknown("create_payment_intent");
      }
      const after = await this.current(dr);
      if (after.status !== "awaiting_payment") {
        return { checkout: view(after), payment: null };
      }
      return { checkout: view(after), payment: created.body === null ? await this.secret(dr, after) : { intent_id: created.body.id, client_secret_ref: created.body.client_secret_ref } };
    });
  }

  private async createIntent(dr: Drive, row: db.Row) {
    const amount = row.provider_amount_minor as bigint;
    const r = await this.forward(
      dr,
      "create_payment_intent",
      (key) => this.d.svc.payments.create(this.ctx(dr), key, { merchant_id: row.merchant_id, currency: row.currency, amount_minor: amount, checkout_id: dr.id }),
      (intent) => intent.id,
      async (tx, cur, intent) => {
        await tx.query(`UPDATE checkouts SET payment_intent_id = $2::uuid WHERE id = $1::uuid`, [dr.id, intent.id]);
        // In the same transaction: a crash here must not leave an open checkout with a live intent,
        // which the sweeper would only expire, never poll.
        if (cur.status === "open") {
          await db.setStatus(tx, dr.id, "awaiting_payment");
        }
      },
    );
    if (r.kind !== "ok") {
      return r;
    }
    if (r.body !== null && (r.body.amount_minor !== amount || r.body.currency !== row.currency || r.body.status === "canceled")) {
      // Payments made an intent checkout did not ask for: it exists, so it is cancelled like any other.
      this.d.log.error({ checkout_id: dr.id, intent_id: r.body.id }, "payment intent does not match the checkout; compensating");
      await this.end(dr, "payment_intent_mismatch", "failed");
      return r;
    }
    await this.step(dr, (tx, cur) => (cur.status === "open" ? db.setStatus(tx, dr.id, "awaiting_payment") : Promise.resolve(cur)));
    if (r.body?.status === "authorised" || r.body?.status === "captured") {
      await this.settle(dr); // a wallet can authorise on creation
    }
    return r;
  }

  /** The intent's client secret reference again (payments returns it on an idempotent replay of create). */
  private async secret(dr: Drive, row: db.Row): Promise<{ intent_id: string; client_secret_ref: string } | null> {
    if (row.payment_intent_id === null || row.provider_amount_minor === null) {
      return null;
    }
    const key = `checkout:${dr.id}:create_payment_intent`;
    const out = await this.d.svc.payments.create(this.ctx(dr), key, { merchant_id: row.merchant_id, currency: row.currency, amount_minor: row.provider_amount_minor, checkout_id: dr.id });
    if (out.kind !== "ok" || out.body.id !== row.payment_intent_id) {
      throw retryLater("dependency_unavailable", "payments did not answer: retry", { checkout_id: dr.id });
    }
    return { intent_id: out.body.id, client_secret_ref: out.body.client_secret_ref };
  }

  // ------------------------------------------------------------------ payment

  /** The storefront's return from 3-D Secure or a redirect: checkout asks payments, it does not take the browser's word. */
  async paymentReturn(s: Shopper, id: string): Promise<View> {
    await this.visible(s, id);
    return this.drive(s, id, async (dr) => {
      await this.settle(dr);
      return view(await this.current(dr));
    });
  }

  /** payments says the intent changed (event, then retrieve: PAY-1). Nothing in the request is trusted. */
  async paymentChanged(c: ServiceCaller, id: string): Promise<{ checkout_id: string; status: db.Status }> {
    const row = await inTenant(this.d.pool, c.tenantID, (tx) => db.load(tx, id));
    if (row === null) {
      throw notFound("checkout");
    }
    try {
      return await this.drive(c, id, async (dr) => {
        await this.settle(dr);
        const cur = await this.current(dr);
        return { checkout_id: id, status: cur.status };
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === "checkout_busy") {
        return { checkout_id: id, status: row.status }; // the driver holding it will see the payment, or the sweeper will
      }
      throw err;
    }
  }

  /**
   * Retrieves the intent and acts on it: authorised or captured for exactly the provider amount →
   * the pivot; failed → the shopper may retry on the same intent until the checkout expires;
   * canceled, or any other amount → compensate.
   */
  private async settle(dr: Drive): Promise<void> {
    const row = await this.current(dr);
    if (row.status !== "awaiting_payment" || row.payment_intent_id === null) {
      if (row.status === "placing_order") {
        await this.place(dr);
      }
      return;
    }
    const out = await this.d.svc.payments.get(this.ctx(dr), row.payment_intent_id);
    if (out.kind !== "ok") {
      this.d.log.warn({ checkout_id: dr.id, outcome: out }, "payment status not available; will ask again");
      return;
    }
    const intent = out.body;
    if (intent.id !== row.payment_intent_id || intent.currency !== row.currency) {
      this.d.log.error({ checkout_id: dr.id, intent_id: intent.id }, "payments answered for another intent; not acting on it");
      return;
    }
    const seen = seenAs(intent.status);
    if (intent.status === "canceled") {
      await this.end(dr, "payment_canceled", "failed");
      return;
    }
    if ((seen === "authorised" || seen === "captured") && intent.amount_minor !== row.provider_amount_minor) {
      // INV-CK-2: never an order against a payment of another amount. The money goes back through payments.
      await this.step(dr, (tx) =>
        tx.query(`UPDATE checkouts SET payment_status_seen = $2, payment_amount_seen_minor = $3 WHERE id = $1::uuid`, [dr.id, seen, intent.amount_minor]),
      );
      this.d.log.error({ checkout_id: dr.id, intent_id: intent.id }, "payment amount differs from the provider amount; compensating");
      await this.end(dr, "payment_amount_mismatch", "failed");
      return;
    }
    if (seen === "authorised" || seen === "captured") {
      const moved = await this.toPivot(dr, { status: seen, amount: intent.amount_minor });
      if (moved !== null) {
        await this.place(dr);
      }
      return;
    }
    if (seen !== null && seen !== row.payment_status_seen) {
      await this.step(dr, (tx) => tx.query(`UPDATE checkouts SET payment_status_seen = $2 WHERE id = $1::uuid`, [dr.id, seen]));
    }
  }

  /**
   * awaiting_payment → placing_order with the payment recorded. The database refuses it on an
   * expired quote (INV-CK-2, by its own clock); that compensates. Returns null when it did not move.
   */
  private async toPivot(dr: Drive, payment: { status: "authorised" | "captured"; amount: bigint } | null): Promise<db.Row | null> {
    try {
      return await this.step(dr, async (tx, row) => {
        if (row.status === "open") {
          await db.setStatus(tx, dr.id, "awaiting_payment");
        }
        if (payment !== null) {
          await tx.query(`UPDATE checkouts SET payment_status_seen = $2, payment_amount_seen_minor = $3 WHERE id = $1::uuid`, [dr.id, payment.status, payment.amount]);
        }
        const moved = await db.setStatus(tx, dr.id, "placing_order");
        if (payment !== null) {
          await appendOutbox(tx, [E.stepCompleted(this.meta(dr, row.merchant_id), { checkoutId: dr.id, cartRef: row.cart_ref, step: "payment_confirmed", attempts: 0 })]);
        }
        return moved;
      });
    } catch (err) {
      if (sqlState(err) === "23514" && /quote expired/.test(String((err as Error).message))) {
        if (payment !== null) {
          await this.step(dr, (tx) => tx.query(`UPDATE checkouts SET payment_status_seen = $2, payment_amount_seen_minor = $3 WHERE id = $1::uuid`, [dr.id, payment.status, payment.amount]));
        }
        await this.end(dr, "quote_expired", "failed");
        return null;
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------ pivot

  /**
   * PlaceOrder (CK-3). ok → completed, with the post-pivot steps written in the same transaction.
   * An unknown outcome is retried with the same key; after PLACE_ATTEMPTS, or on any refusal (a 409
   * may mean the key already made an order), orders is asked: an order found completes the checkout,
   * a definite "none, and none will be" lets it compensate.
   */
  private async place(dr: Drive, tries = TRIES): Promise<void> {
    const row = await this.current(dr);
    if (row.status !== "placing_order") {
      if (row.status === "completed") {
        await this.afterPivot(dr);
      }
      return;
    }
    // Past the attempt budget, ask before trying again: another PlaceOrder could spend the one trial
    // call a half-open breaker allows, and GetOrderByCheckout would never get through.
    const prior = (await this.step(dr, (tx) => db.steps(tx, dr.id))).get("place_order");
    if (prior?.state === "unknown" && prior.attempts >= PLACE_ATTEMPTS) {
      await this.settleOrder(dr, "place_order_unknown");
      return;
    }
    const det = await this.step(dr, (tx) => db.details(tx, dr.id));
    const reservation = (await this.step(dr, (tx) => db.steps(tx, dr.id))).get("reserve_stock")?.remote_ref ?? null;
    let contact: unknown = null;
    let unusable = det.contact_sealed === null || det.key_ref === null ? "no contact details" : reservation === null ? "no stock reservation" : "";
    if (unusable === "") {
      try {
        contact = open(this.d.cfg.piiKeys, det.key_ref as string, dr.tenantID, dr.id, "contact", det.contact_sealed as Buffer);
      } catch (err) {
        unusable = `contact details cannot be opened: ${(err as Error).message}`;
      }
    }
    if (unusable !== "") {
      // Retrying cannot fix this (a sealing key was dropped, or the data is not what the saga wrote), and
      // waiting would hold the shopper's payment with no order. Fail closed: if no PlaceOrder was ever
      // sent, compensate now; if one was, ask orders whether it made the order.
      this.d.log.error({ checkout_id: dr.id, why: unusable }, "cannot build the order; failing the checkout");
      if (prior === undefined || prior.state === "failed") {
        await this.end(dr, "order_data_unavailable", "failed", "place_order");
      } else {
        await this.settleOrder(dr, "order_data_unavailable");
      }
      return;
    }
    const tenders: Tender[] = (await this.step(dr, (tx) => db.storedValue(tx, dr.id))).map((t) => ({ kind: "stored_value", account_id: t.account_id, amount_minor: t.amount_minor.toString() }));
    if ((row.provider_amount_minor ?? 0n) > 0n && row.payment_intent_id !== null) {
      tenders.unshift({ kind: "provider", payment_intent_id: row.payment_intent_id, amount_minor: (row.provider_amount_minor as bigint).toString() });
    }
    const body = {
      checkout_id: dr.id,
      merchant_id: row.merchant_id,
      customer_id: row.customer_id,
      currency: row.currency,
      quote_id: row.quote_id as string,
      quote_hash: (row.quote_hash as Buffer).toString("hex"),
      quote_total_minor: (row.quote_total_minor as bigint).toString(),
      tenders,
      reservation_id: reservation as string,
      // Left out when unsaid, so a checkout from before the field asks for the same order on every retry.
      ...(det.fulfilment_method === null ? {} : { fulfilment_method: det.fulfilment_method }),
      contact,
    };
    const r = await this.forward(
      dr,
      "place_order",
      (key) => this.d.svc.orders.place(this.ctx(dr), key, body),
      (o) => o.id,
      async (tx, cur, o) => this.completeIn(tx, dr, cur, o),
      tries,
    );
    if (r.kind === "ok") {
      await this.afterPivot(dr);
      return;
    }
    const s = (await this.step(dr, (tx) => db.steps(tx, dr.id))).get("place_order");
    if (r.kind === "unknown" && (s?.attempts ?? 0) < PLACE_ATTEMPTS) {
      return; // still placing: the sweeper retries with the same key
    }
    await this.settleOrder(dr, r.kind === "refused" ? r.code : "place_order_unknown");
  }

  /** GetOrderByCheckout: the order exists (complete), definitely does not (compensate), or nobody knows yet (wait). */
  private async settleOrder(dr: Drive, why: string): Promise<void> {
    const q = await this.d.svc.orders.byCheckout(this.ctx(dr), dr.id);
    if (q.kind === "ok") {
      await this.step(dr, async (tx, cur) => {
        const s = (await db.steps(tx, dr.id)).get("place_order");
        if (s?.state === "failed") {
          await db.begin(tx, dr.id, "place_order"); // failed → started, so it can succeed
        }
        // place_order first: the checkout may complete only once it has succeeded (0001).
        const done = await db.finish(tx, dr.id, "place_order", { state: "succeeded", ref: q.body.id });
        await this.completeIn(tx, dr, cur, q.body);
        await appendOutbox(tx, [E.stepCompleted(this.meta(dr, cur.merchant_id), { checkoutId: dr.id, cartRef: cur.cart_ref, step: "place_order", attempts: done.attempts })]);
      });
      await this.afterPivot(dr);
      return;
    }
    if (q.kind === "refused" && q.status === 404) {
      this.d.log.warn({ checkout_id: dr.id, why }, "orders has no order for this checkout; compensating");
      await this.step(dr, async (tx) => {
        const s = (await db.steps(tx, dr.id)).get("place_order");
        if (s !== undefined && s.state !== "failed") {
          await db.finish(tx, dr.id, "place_order", { state: "failed", code: why === "place_order_unknown" ? "no_order" : why });
        }
      });
      await this.end(dr, why === "place_order_unknown" ? "order_not_placed" : why, "failed");
      return;
    }
    this.d.log.warn({ checkout_id: dr.id, outcome: q }, "cannot tell whether the order exists; still placing");
  }

  /** In the pivot's transaction: completed with the order, the post-pivot steps begun, CheckoutCompleted. */
  private async completeIn(tx: Tx, dr: Drive, cur: db.Row, order: PlacedOrder): Promise<void> {
    if (cur.status === "completed") {
      return;
    }
    const done = await tx.query<db.Row>(`UPDATE checkouts SET status = 'completed', order_id = $2::uuid, order_number = $3 WHERE id = $1::uuid RETURNING placed_at`, [dr.id, order.id, order.order_number]);
    for (const s of db.POST_PIVOT) {
      await db.begin(tx, dr.id, s);
    }
    const placedAt = (done.rows[0] as { placed_at: Date }).placed_at;
    await appendOutbox(tx, [
      E.completed(this.meta(dr, cur.merchant_id), {
        checkoutId: dr.id,
        cartRef: cur.cart_ref,
        orderId: order.id,
        currency: cur.currency,
        quoteTotalMinor: cur.quote_total_minor ?? 0n,
        storedValueMinor: cur.stored_value_minor,
        providerAmountMinor: cur.provider_amount_minor ?? 0n,
        paymentIntentId: cur.payment_intent_id ?? "",
        placedAt: E.ts(placedAt),
      }),
    ]);
  }

  /** Post-pivot steps (forward only): confirm the stock to the order, redeem the holds. */
  private async afterPivot(dr: Drive): Promise<void> {
    const row = await this.current(dr);
    if (row.status !== "completed" || row.order_id === null) {
      return;
    }
    const orderID = row.order_id;
    const all = await this.step(dr, (tx) => db.steps(tx, dr.id));
    const reservation = all.get("reserve_stock")?.remote_ref ?? null;
    const calls: Record<string, (key: string) => Promise<Outcome<unknown>>> = {
      confirm_stock: async () =>
        reservation === null ? { kind: "refused", status: 409, code: "no_reservation", detail: "" } : this.d.svc.inventory.confirm(this.ctx(dr), reservation, orderID),
      redeem_promotions: () => this.d.svc.pricing.redeem(this.ctx(dr), dr.id, orderID),
    };
    for (const name of db.POST_PIVOT) {
      if (all.get(name)?.state === "succeeded") {
        continue;
      }
      const call = calls[name] as (key: string) => Promise<Outcome<unknown>>;
      const r = await this.forward(dr, name, call, () => null, undefined, 1);
      if (r.kind !== "ok") {
        const s = (await this.step(dr, (tx) => db.steps(tx, dr.id))).get(name);
        // A refusal will not go away by retrying (a lapsed stock hold, say): an operator must look now.
        const loud = r.kind === "refused" || (s?.attempts ?? 0) >= OPERATOR_AFTER;
        const log = loud ? this.d.log.error.bind(this.d.log) : this.d.log.warn.bind(this.d.log);
        log({ checkout_id: dr.id, order_id: orderID, step: name, outcome: r, attempts: s?.attempts }, "post-pivot step did not complete; the order stands and the sweeper retries");
      }
    }
  }

  // ------------------------------------------------------------------ abandon, compensate, end

  async abandon(s: Shopper, id: string): Promise<View> {
    await this.visible(s, id);
    return this.drive(s, id, async (dr, row) => {
      if (row.status === "placing_order" || row.status === "completed") {
        throw conflict("too_late", "the order is being placed or was placed: cancel the order instead", { checkout: view(row) });
      }
      if (row.status === "open" || row.status === "awaiting_payment" || row.status === "compensating") {
        await this.end(dr, "abandoned", "abandoned");
      }
      return view(await this.current(dr));
    });
  }

  /**
   * Compensates every reservation in reverse and ends the checkout. Each undo is written before its
   * call; an undo whose outcome is unknown stops here, leaving the checkout compensating for the
   * sweeper. The end itself is checked by the database (INV-CK-3): nothing may still be held.
   */
  private async end(dr: Drive, reason: string, final: "abandoned" | "failed" | "expired", failedStep = ""): Promise<void> {
    // The stored reason tells a resumed compensation which end to reach (see `target`), so a code a
    // dependency sent can never read as the shopper leaving or the checkout timing out.
    if (final === "failed" && (reason === "abandoned" || reason === "expired")) {
      reason = `refused_${reason}`;
    }
    const start = await this.step(dr, async (tx, row) => {
      if (row.status === "compensating" || db.ENDED.includes(row.status)) {
        return row;
      }
      return db.setStatus(tx, dr.id, "compensating", reason);
    });
    if (db.ENDED.includes(start.status)) {
      return;
    }
    const target: "abandoned" | "failed" | "expired" = start.failure_reason === "abandoned" ? "abandoned" : start.failure_reason === "expired" ? "expired" : final;
    const fromStatus = start.status === "compensating" ? "" : start.status;
    for (const name of db.RESERVATIONS) {
      const s = (await this.step(dr, (tx) => db.steps(tx, dr.id))).get(name);
      if (s === undefined || s.state === "failed" || s.state === "compensated") {
        continue;
      }
      await this.step(dr, (tx) => db.compensating(tx, dr.id, name));
      const undone = await this.undo(dr, name, s);
      if (!undone) {
        this.d.log.warn({ checkout_id: dr.id, step: name }, "undo outcome unknown; the sweeper will retry it");
        return;
      }
      await this.step(dr, (tx) => db.compensated(tx, dr.id, name));
    }
    await this.step(dr, async (tx, row) => {
      const ended = await db.setStatus(tx, dr.id, target);
      const meta = this.meta(dr, row.merchant_id);
      const from = fromStatus === "" ? "compensating" : fromStatus;
      const ev: OutboxRow =
        target === "abandoned"
          ? E.abandoned(meta, { checkoutId: dr.id, cartRef: row.cart_ref, fromStatus: from })
          : target === "expired"
            ? E.expired(meta, { checkoutId: dr.id, cartRef: row.cart_ref, fromStatus: from, paymentStatusSeen: row.payment_status_seen ?? "" })
            : E.failed(meta, { checkoutId: dr.id, cartRef: row.cart_ref, reasonCode: ended.failure_reason ?? reason, step: failedStep });
      await appendOutbox(tx, [ev]);
    });
  }

  /** Undoes one reservation; true when it is certainly undone (or certainly never happened). */
  private async undo(dr: Drive, name: db.StepName, s: db.Step): Promise<boolean> {
    const ctx = this.ctx(dr);
    switch (name) {
      case "reserve_stock": {
        let ref = s.remote_ref;
        if (ref === null) {
          const found = await this.d.svc.inventory.byOwner(ctx, `checkout:${dr.id}`);
          if (found.kind === "refused" && found.status === 404) {
            return true; // the reserve never landed
          }
          if (found.kind !== "ok") {
            return false;
          }
          ref = found.body.id;
        }
        const r = await this.d.svc.inventory.release(ctx, ref);
        if (r.kind === "ok") {
          return r.body.status === "released" || r.body.status === "expired";
        }
        if (r.kind === "refused" && r.status === 404) {
          return true;
        }
        return false;
      }
      case "reserve_promotions": {
        const r = await this.d.svc.pricing.release(ctx, dr.id);
        return r.kind === "ok";
      }
      case "create_payment_intent": {
        const row = await this.current(dr);
        let intentID = row.payment_intent_id ?? s.remote_ref;
        if (intentID === null) {
          // The create's outcome was unknown: replay it with its key to learn the intent (payments is
          // idempotent), then cancel that. Never leave an authorisation behind (INV-CK-3).
          const amount = row.provider_amount_minor;
          if (amount === null) {
            return true;
          }
          const c = await this.d.svc.payments.create(ctx, s.idempotency_key, { merchant_id: row.merchant_id, currency: row.currency, amount_minor: amount, checkout_id: dr.id });
          if (c.kind === "refused" && c.status === 422) {
            return true; // payments' definite "there is no payment": nothing to cancel
          }
          if (c.kind !== "ok") {
            return false;
          }
          intentID = c.body.id;
        }
        const r = await this.d.svc.payments.cancel(ctx, `${s.idempotency_key}:cancel`, intentID, row.failure_reason ?? "checkout_ended");
        if (r.kind === "ok") {
          return r.body.status === "canceled";
        }
        if (r.kind === "refused" && r.status === 404) {
          return true;
        }
        this.d.log.error({ checkout_id: dr.id, intent_id: intentID, outcome: r }, "payment intent could not be cancelled");
        return false;
      }
      default:
        return true;
    }
  }

  // ------------------------------------------------------------------ internal and recovery

  /**
   * GetOrderByCheckout for payments (saga S9): whether this checkout has an order, and whether that
   * answer is final. A checkout still in flight may yet place one, so only an ended checkout says
   * "none, finally"; payments voids or refunds an orphaned payment only then.
   */
  async orderFor(c: ServiceCaller, id: string): Promise<{ checkout_id: string; status: db.Status; order_id: string | null; final: boolean }> {
    const row = await inTenant(this.d.pool, c.tenantID, (tx) => db.load(tx, id));
    if (row === null) {
      throw notFound("checkout");
    }
    return { checkout_id: id, status: row.status, order_id: row.order_id, final: row.status === "completed" || db.ENDED.includes(row.status) };
  }

  /** The sweeper's entry: whatever this checkout is waiting on, drive it one step further. */
  async recover(tenantID: string, id: string): Promise<void> {
    const c = { tenantID, correlationID: uuidv4(), requestID: `sweeper-${randomBytes(6).toString("hex")}` };
    try {
      await this.drive(c, id, async (dr, row) => {
        switch (row.status) {
          case "open":
            if (row.past_expiry) {
              await this.end(dr, "expired", "expired");
            }
            return;
          case "awaiting_payment":
            await this.settle(dr);
            if ((await this.current(dr)).status === "awaiting_payment" && row.past_expiry) {
              await this.end(dr, "expired", "expired");
            }
            return;
          case "placing_order":
            await this.place(dr, 1);
            return;
          case "compensating":
            await this.end(dr, row.failure_reason ?? "failed", "failed");
            return;
          case "completed":
            await this.afterPivot(dr);
            return;
          default:
            return;
        }
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === "checkout_busy") {
        return;
      }
      if (err instanceof ApiError && err.status < 500) {
        this.d.log.warn({ checkout_id: id, code: err.code, err: err.message }, "sweeper could not drive a checkout");
        return;
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------ carts

  static cartToken(): { token: string; hash: string } {
    const token = randomBytes(32).toString("base64url");
    return { token, hash: createHash("sha256").update(token, "utf8").digest("hex") };
  }

  /** A customer's cart is theirs alone; an anonymous one opens with its token. */
  static ownsCart(s: Shopper, cart: Cart): boolean {
    if (cart.customerID !== null) {
      return cart.customerID === s.customerID;
    }
    if (cart.tokenHash === null || s.cartToken === null) {
      return false;
    }
    const got = createHash("sha256").update(s.cartToken, "utf8").digest();
    return timingSafeEqual(got, Buffer.from(cart.tokenHash, "hex"));
  }

  static cartError(err: unknown): never {
    if (err instanceof CartError) {
      switch (err.code) {
        case "cart_not_found":
          throw notFound("cart");
        case "version_mismatch":
          throw conflict(err.code, err.message, { current_version: err.current });
        case "cart_closed":
        case "cart_exists":
          throw conflict(err.code, err.message);
        default:
          throw unprocessable(err.code, err.message);
      }
    }
    throw err;
  }
}
