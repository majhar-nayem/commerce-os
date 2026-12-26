// The orders API. Controllers are thin: they validate, open the caller's tenant transaction and hand over
// to the domain functions, which check authority and write state and events together.
//
//   /v1/...              the console, through the edge: orders, returns, refunds, captures
//   /v1/storefront/...   signed-in shoppers, through the edge: their own orders
//   /internal/v1/...     other services, with the service token: placing (checkout), shipping (fulfilment),
//                        reading (fulfilment, support, dispatcher)
import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Query, Res } from "@nestjs/common";
import { inTenant, type Tx } from "@commerceos/runtime";
import type { FastifyReply } from "fastify";
import { authorize, CONTACT_READERS, hasAnyRole, MANAGERS, type Need } from "../access.js";
import { loadCancellation, requestCancellation } from "../cancellation.js";
import { audit, type Trace } from "../events.js";
import { idempotent } from "../idempotency.js";
import { customer, forbidden, notFound, staff, wire, type Principal, type RequestInfo, type ServiceCaller } from "../model.js";
import { open } from "../pii.js";
import { orderByCheckout, placeOrder, type Deps } from "../placement.js";
import { approveRefund, refundable, rejectRefund, requestRefund, requireUser, retryRefund, sum } from "../refunds.js";
import { approveReturn, createReturn, inspectReturn, receiveReturn, rejectReturn, settleReturn, windowEnds } from "../returns.js";
import * as S from "../schemas.js";
import { recordShipment, retryCapture } from "../shipments.js";
import { capturesOf, failedCaptures, loadOrder, lockOrder, pendingRefunds, refundsOf, returnsOf, type Order, type Refund, type Return } from "../store.js";
import { Customer, Id, Service, Who, Zod, type SignedIn } from "./context.js";

export const DEPS = Symbol("deps");
export const READY = Symbol("ready");

const ORDER = new Id("order");
const RETURN = new Id("return");
const REFUND = new Id("refund");
const MERCHANT = new Id("merchant");
const ZERO = "00000000-0000-0000-0000-000000000000";
const MAX = "ffffffff-ffff-ffff-ffff-ffffffffffff";

const trace = (c: { tenantID: string } & RequestInfo): Trace => ({ tenantID: c.tenantID, correlationID: c.correlationID, causationID: c.requestID });

/** Newest first: IDs are UUIDv7, so a page starts below the last ID of the one before. */
async function listOrders(tx: Tx, by: "merchant_id" | "customer_id", id: string, q: S.FindOrders): Promise<unknown> {
  const params: unknown[] = [id, q.after ?? MAX, q.limit];
  const where: string[] = [];
  for (const [column, value] of [["order_status", q.status], ["order_number", q.order_number]] as const) {
    if (value !== undefined) {
      params.push(value);
      where.push(`AND ${column} = $${params.length}`);
    }
  }
  const res = await tx.query<{ id: string }>(
    `SELECT id::text, merchant_id::text, order_number, currency, total_minor, order_status, payment_status, fulfilment_status, placed_at
       FROM orders WHERE ${by} = $1::uuid AND id < $2::uuid ${where.join(" ")}
      ORDER BY id DESC LIMIT $3`,
    params,
  );
  return { items: res.rows, next: res.rows.length === q.limit ? (res.rows.at(-1)?.id ?? null) : null };
}

/** Everything staff see. Personal data has its own route. */
async function detail(tx: Tx, o: Order, windowMs: number): Promise<unknown> {
  const refunds = await refundsOf(tx, o.id);
  const shipments = await tx.query(
    `SELECT s.shipment_id::text, s.recorded_at, jsonb_agg(jsonb_build_object('line_no', l.line_no, 'quantity', l.quantity) ORDER BY l.line_no) AS lines
       FROM order_shipments s JOIN order_shipment_lines l ON l.tenant_id = s.tenant_id AND l.shipment_id = s.shipment_id
      WHERE s.order_id = $1::uuid GROUP BY s.shipment_id, s.recorded_at ORDER BY s.recorded_at`,
    [o.id],
  );
  const timeline = await tx.query(`SELECT kind, actor, payload, occurred_at FROM order_events WHERE order_id = $1::uuid ORDER BY seq`, [o.id]);
  return {
    ...o,
    refundable_minor: sum(refundable(o.tenders, refunds).values()),
    returnable_until: windowEnds(o, windowMs),
    cancellation: (await loadCancellation(tx, o.id)) ?? null,
    returns: await returnsOf(tx, o.id),
    refunds,
    shipments: shipments.rows,
    captures: await capturesOf(tx, o.id),
    timeline: timeline.rows,
  };
}

async function contactOf(d: Deps, tx: Tx, tenantID: string, orderID: string): Promise<unknown> {
  const res = await tx.query<{ contact_sealed: Buffer | null; key_ref: string }>(`SELECT contact_sealed, key_ref FROM order_details WHERE order_id = $1::uuid`, [orderID]);
  const row = res.rows[0];
  if (row === undefined) {
    throw notFound("order");
  }
  return row.contact_sealed === null ? { erased: true } : { erased: false, contact: open(d.cfg.piiKeys, row.key_ref, tenantID, orderID, row.contact_sealed) };
}

@Controller()
export class ProbeController {
  constructor(@Inject(READY) private readonly ready: () => Promise<void>) {}

  @Get("healthz")
  @HttpCode(204)
  health(): void {}

  @Get("readyz")
  @HttpCode(204)
  async readiness(@Res({ passthrough: true }) reply: FastifyReply): Promise<void> {
    try {
      await this.ready();
    } catch {
      void reply.code(503);
    }
  }
}

abstract class Base {
  constructor(@Inject(DEPS) protected readonly d: Deps) {}

  protected async tx(c: { tenantID: string }, fn: (tx: Tx) => Promise<unknown>): Promise<unknown> {
    return wire(await inTenant(this.d.pool, c.tenantID, fn));
  }

  /** Reads see one snapshot, so an order's parts always agree. */
  protected async read(c: { tenantID: string }, fn: (tx: Tx) => Promise<unknown>): Promise<unknown> {
    return wire(await inTenant(this.d.pool, c.tenantID, fn, { snapshot: true }));
  }
}

// ---------------------------------------------------------------------------- console

@Controller("v1")
export class ConsoleController extends Base {
  private async orderFor(tx: Tx, p: Principal, id: string, need: Need, lock: boolean, read = need === "read"): Promise<Order> {
    const o = await (lock ? lockOrder(tx, id) : loadOrder(tx, id));
    if (o === undefined) {
      throw notFound("order");
    }
    await authorize(tx, p, o.merchant_id, need, "order", read);
    return o;
  }

  /** Creates run once per Idempotency-Key, which is this principal's alone. */
  private async once(p: Principal, reply: FastifyReply, scope: string, key: string | undefined, request: unknown, fn: (tx: Tx) => Promise<unknown>): Promise<unknown> {
    const out = await idempotent(
      this.d.pool,
      p.tenantID,
      `${scope}|${p.type}:${p.id}`,
      key,
      { scope, request },
      async (tx) => {
        if (!(await hasAnyRole(tx, p))) {
          throw forbidden("the principal no longer holds a role in this tenant");
        }
      },
      async (tx) => wire(await fn(tx)),
    );
    void reply.code(201);
    if (out.replayed) {
      void reply.header("Idempotent-Replayed", "true");
    }
    return out.body;
  }

  @Get("merchants/:m/orders")
  list(@Who() p: Principal, @Param("m", MERCHANT) m: string, @Query(new Zod(S.FindOrders)) q: S.FindOrders) {
    return this.read(p, async (tx) => {
      await authorize(tx, p, m, "read", "merchant");
      return listOrders(tx, "merchant_id", m, q);
    });
  }

  @Get("orders/:id")
  get(@Who() p: Principal, @Param("id", ORDER) id: string) {
    return this.read(p, async (tx) => detail(tx, await this.orderFor(tx, p, id, "read", false), this.d.cfg.returnWindowMs));
  }

  /** Who the shopper is. Only for the roles that need it, and each look is on the order's timeline and in the audit log. */
  @Get("orders/:id/contact")
  contact(@Who() p: Principal, @Param("id", ORDER) id: string) {
    return this.tx(p, async (tx) => {
      requireUser(p);
      const o = await this.orderFor(tx, p, id, CONTACT_READERS, false);
      await tx.query(`INSERT INTO order_events (tenant_id, order_id, kind, actor) VALUES (app_current_tenant(), $1::uuid, 'contact_viewed', $2)`, [id, staff(p).label]);
      await audit(tx, trace(p), o.merchant_id, staff(p), { action: "order.contact_viewed", subjectType: "order", subjectID: id });
      return contactOf(this.d, tx, p.tenantID, id);
    });
  }

  @Post("orders/:id/cancel")
  @HttpCode(202)
  cancel(@Who() p: Principal, @Param("id", ORDER) id: string, @Body(new Zod(S.Cancel)) b: S.Cancel) {
    return this.tx(p, async (tx) => requestCancellation(tx, trace(p), await this.orderFor(tx, p, id, MANAGERS, true), staff(p), b.reason_code));
  }

  @Post("orders/:id/returns")
  createReturn(@Who() p: Principal, @Param("id", ORDER) id: string, @Body(new Zod(S.CreateReturn)) b: S.CreateReturn, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    return this.once(p, r, `return.create:${id}`, key, b, async (tx) => createReturn(tx, trace(p), await this.orderFor(tx, p, id, MANAGERS, true), staff(p), b, this.d.cfg.returnWindowMs));
  }

  @Post("returns/:id/approve")
  @HttpCode(200)
  approveReturn(@Who() p: Principal, @Param("id", RETURN) id: string) {
    return this.tx(p, (tx) => approveReturn(tx, trace(p), p, id));
  }

  @Post("returns/:id/reject")
  @HttpCode(200)
  rejectReturn(@Who() p: Principal, @Param("id", RETURN) id: string, @Body(new Zod(S.Reject)) b: S.Reject) {
    return this.tx(p, (tx) => rejectReturn(tx, trace(p), p, id, b.reason));
  }

  @Post("returns/:id/receive")
  @HttpCode(200)
  receive(@Who() p: Principal, @Param("id", RETURN) id: string, @Body(new Zod(S.Receive)) b: S.Receive) {
    return this.tx(p, (tx) => receiveReturn(tx, trace(p), p, id, b));
  }

  @Post("returns/:id/inspect")
  @HttpCode(200)
  inspect(@Who() p: Principal, @Param("id", RETURN) id: string, @Body(new Zod(S.Inspect)) b: S.Inspect) {
    return this.tx(p, (tx) => inspectReturn(tx, trace(p), p, id, b));
  }

  @Post("returns/:id/settle")
  @HttpCode(200)
  settle(@Who() p: Principal, @Param("id", RETURN) id: string, @Body(new Zod(S.Settle)) b: S.Settle) {
    return this.tx(p, (tx) => settleReturn(tx, trace(p), p, id, b));
  }

  @Post("orders/:id/refunds")
  refund(@Who() p: Principal, @Param("id", ORDER) id: string, @Body(new Zod(S.RequestRefund)) b: S.RequestRefund, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    // The key also names the refund itself, so it holds after the stored answer has expired.
    return this.once(p, r, `refund.create:${id}`, key, b, (tx) => requestRefund(tx, trace(p), p, id, `console:${p.id}:${key ?? ""}`, b));
  }

  @Get("merchants/:m/refunds/pending")
  pending(@Who() p: Principal, @Param("m", MERCHANT) m: string, @Query(new Zod(S.Page)) q: S.Page) {
    return this.read(p, async (tx) => {
      await authorize(tx, p, m, "read", "merchant");
      const items = await pendingRefunds(tx, m, q.after ?? ZERO, q.limit);
      return { items, next: items.length === q.limit ? (items.at(-1)?.id ?? null) : null };
    });
  }

  @Post("refunds/:id/approve")
  @HttpCode(200)
  approveRefund(@Who() p: Principal, @Param("id", REFUND) id: string) {
    return this.tx(p, (tx) => approveRefund(tx, trace(p), p, id));
  }

  @Post("refunds/:id/reject")
  @HttpCode(200)
  rejectRefund(@Who() p: Principal, @Param("id", REFUND) id: string, @Body(new Zod(S.Reject)) b: S.Reject) {
    return this.tx(p, (tx) => rejectRefund(tx, trace(p), p, id, b.reason));
  }

  @Post("refunds/:id/retry")
  @HttpCode(200)
  retryRefund(@Who() p: Principal, @Param("id", REFUND) id: string) {
    return this.tx(p, (tx) => retryRefund(tx, trace(p), p, id));
  }

  @Get("merchants/:m/captures/failed")
  failedCaptures(@Who() p: Principal, @Param("m", MERCHANT) m: string, @Query(new Zod(S.Page)) q: S.Page) {
    return this.read(p, async (tx) => {
      await authorize(tx, p, m, "read", "merchant");
      const items = await failedCaptures(tx, m, q.after ?? ZERO, q.limit);
      return { items, next: items.length === q.limit ? (items.at(-1)?.shipment_id ?? null) : null };
    });
  }

  @Post("captures/:id/retry")
  @HttpCode(200)
  retryCapture(@Who() p: Principal, @Param("id", new Id("capture")) id: string) {
    return this.tx(p, (tx) => retryCapture(tx, trace(p), p, id));
  }
}

// ---------------------------------------------------------------------------- storefront

/** What shoppers see of their own order: no staff names, internal IDs or timeline. */
async function shopperView(tx: Tx, o: Order, windowMs: number): Promise<unknown> {
  const refunds = await refundsOf(tx, o.id);
  return {
    id: o.id,
    order_number: o.order_number,
    currency: o.currency,
    subtotal_minor: o.subtotal_minor,
    discount_minor: o.discount_minor,
    shipping_minor: o.shipping_minor,
    tax_minor: o.tax_minor,
    tax_inclusive: o.tax_inclusive,
    total_minor: o.total_minor,
    refunded_minor: sum(refunds.filter((r) => r.status === "succeeded").map((r) => r.amount_minor)),
    order_status: o.order_status,
    payment_status: o.payment_status,
    fulfilment_status: o.fulfilment_status,
    fulfilment_method: o.fulfilment_method,
    placed_at: o.placed_at,
    returnable_until: windowEnds(o, windowMs),
    cancellation: (await loadCancellation(tx, o.id))?.status ?? null,
    lines: o.lines.map(({ line_no, variant_id, sku, title, quantity, unit_price_minor, total_minor, fulfilled_qty, returned_qty }) => ({
      line_no,
      variant_id,
      sku,
      title,
      quantity,
      unit_price_minor,
      total_minor,
      fulfilled_qty,
      returned_qty,
    })),
    returns: (await returnsOf(tx, o.id)).map(shopperReturn),
  };
}

const shopperReturn = (r: Return) => ({
  id: r.id,
  status: r.status,
  method: r.method,
  resolution: r.resolution,
  rejection_reason: r.rejection_reason,
  requested_at: r.requested_at,
  closed_at: r.closed_at,
  lines: r.lines.map(({ line_no, quantity, received_qty }) => ({ line_no, quantity, received_qty })),
});

@Controller("v1/storefront")
export class StorefrontController extends Base {
  private async own(tx: Tx, c: SignedIn, id: string, lock: boolean): Promise<Order> {
    const o = await (lock ? lockOrder(tx, id) : loadOrder(tx, id));
    if (o === undefined || o.customer_id !== c.customerID) {
      throw notFound("order");
    }
    return o;
  }

  @Get("orders")
  list(@Customer() c: SignedIn, @Query(new Zod(S.ListOrders)) q: S.ListOrders) {
    return this.read(c, (tx) => listOrders(tx, "customer_id", c.customerID, q));
  }

  @Get("orders/:id")
  get(@Customer() c: SignedIn, @Param("id", ORDER) id: string) {
    return this.read(c, async (tx) => shopperView(tx, await this.own(tx, c, id, false), this.d.cfg.returnWindowMs));
  }

  @Post("orders/:id/cancel")
  @HttpCode(202)
  cancel(@Customer() c: SignedIn, @Param("id", ORDER) id: string) {
    return this.tx(c, async (tx) => {
      const x = await requestCancellation(tx, trace(c), await this.own(tx, c, id, true), customer(c.customerID), "customer_request");
      return { order_id: id, status: x.status };
    });
  }

  @Post("orders/:id/returns")
  async createReturn(@Customer() c: SignedIn, @Param("id", ORDER) id: string, @Body(new Zod(S.CreateReturn)) b: S.CreateReturn, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    const scope = `return.create:${id}`;
    const out = await idempotent(
      this.d.pool,
      c.tenantID,
      `${scope}|customer:${c.customerID}`,
      key,
      { scope, request: b },
      async () => undefined, // the scope already names this customer
      async (tx) => wire(shopperReturn(await createReturn(tx, trace(c), await this.own(tx, c, id, true), customer(c.customerID), b, this.d.cfg.returnWindowMs))),
    );
    void r.code(201);
    if (out.replayed) {
      void r.header("Idempotent-Replayed", "true");
    }
    return out.body;
  }
}

// ---------------------------------------------------------------------------- internal

/** One token opens every internal route, so what each caller may do is checked by name as well. */
function only(s: ServiceCaller, ...allowed: string[]): void {
  if (!allowed.includes(s.service)) {
    throw forbidden(`${s.service} may not call this`);
  }
}

// What support shows as evidence: codes, amounts and dates. Reasons are free text that a shopper or a
// member of staff typed, may hold personal data, and are not cleared by an erasure, so they stay here.
const evidenceRefund = (r: Refund) => ({
  id: r.id,
  source: r.source,
  return_id: r.return_id,
  destination: r.destination,
  amount_minor: r.amount_minor,
  requires_approval: r.requires_approval,
  status: r.status,
  created_at: r.created_at,
  allocations: r.allocations.map(({ id, tender_index, amount_minor, status, failure_code, outcome_unknown_at }) => ({ id, tender_index, amount_minor, status, failure_code, outcome_unknown_at })),
});

const evidenceReturn = (r: Return) => ({
  id: r.id,
  status: r.status,
  method: r.method,
  resolution: r.resolution,
  requested_at: r.requested_at,
  closed_at: r.closed_at,
  lines: r.lines.map(({ line_no, quantity, received_qty }) => ({ line_no, quantity, received_qty })),
});

@Controller("internal/v1")
export class InternalController extends Base {
  @Post("orders")
  async place(@Service() s: ServiceCaller, @Body(new Zod(S.PlaceOrder)) b: S.PlaceOrder, @Res({ passthrough: true }) r: FastifyReply) {
    only(s, "checkout");
    const { order, replayed } = await placeOrder(this.d, s, b);
    void r.code(replayed ? 200 : 201);
    return wire(order);
  }

  @Get("orders/by-checkout/:id")
  async byCheckout(@Service() s: ServiceCaller, @Param("id", new Id("order for this checkout")) id: string) {
    only(s, "checkout"); // a 404 here closes the checkout for good
    return wire(await orderByCheckout(this.d, s, id));
  }

  @Get("orders/:id")
  get(@Service() s: ServiceCaller, @Param("id", ORDER) id: string, @Headers("x-merchant-id") merchant: string | undefined) {
    only(s, "fulfilment", "dispatcher", "support");
    return this.read(s, async (tx) => {
      const o = await this.seen(tx, s, id, merchant);
      if (s.service !== "support") {
        return o;
      }
      // The evidence panel shows what became of each refund, on each tender (WF-36).
      const c = await loadCancellation(tx, id);
      return {
        ...o,
        refunds: (await refundsOf(tx, id)).map(evidenceRefund),
        returns: (await returnsOf(tx, id)).map(evidenceReturn),
        cancellation: c === undefined ? null : { status: c.status, reason_code: c.reason_code, refusal_code: c.refusal_code, requested_at: c.requested_at, finished_at: c.finished_at },
      };
    });
  }

  /** Support acts for one merchant's staff, so it names the merchant; another merchant's order is not there. */
  private async seen(tx: Tx, s: ServiceCaller, id: string, merchant: string | undefined): Promise<Order> {
    const o = await loadOrder(tx, id);
    if (o === undefined || ((s.service === "support" || merchant !== undefined) && o.merchant_id !== merchant)) {
      throw notFound("order");
    }
    return o;
  }

  /** Where to ship, or whom to write to. */
  @Get("orders/:id/contact")
  contact(@Service() s: ServiceCaller, @Param("id", ORDER) id: string, @Headers("x-merchant-id") merchant: string | undefined) {
    only(s, "fulfilment", "dispatcher", "support");
    return this.read(s, async (tx) => {
      await this.seen(tx, s, id, merchant);
      return contactOf(this.d, tx, s.tenantID, id);
    });
  }

  /** A parcel left. Provisional until the fulfilment service defines its events [OPEN]. */
  @Post("orders/:id/shipments")
  @HttpCode(200)
  shipped(@Service() s: ServiceCaller, @Param("id", ORDER) id: string, @Body(new Zod(S.Shipment)) b: S.Shipment) {
    only(s, "fulfilment");
    return this.tx(s, async (tx) => (await recordShipment(tx, trace(s), s, id, b)).order);
  }
}

export const CONTROLLERS = [ProbeController, ConsoleController, StorefrontController, InternalController];
