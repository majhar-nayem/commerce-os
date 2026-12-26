// The checkout API. Controllers are thin: they validate and hand over to the cart store or the saga.
//
//   /v1/storefront/carts/...       shoppers, through the edge: carts
//   /v1/storefront/checkouts/...   shoppers, through the edge: start, pay, return from payment, abandon
//   /internal/v1/checkouts/...     payments, with the service token: GetOrderByCheckout, payment changed
import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { v4 as uuidv4 } from "uuid";
import type { Cart, CartStore } from "../carts/port.js";
import { ApiError, forbiddenService, notFound, wire, type ServiceCaller, type Shopper } from "../model.js";
import { Checkouts } from "../saga/saga.js";
import * as S from "../schemas.js";
import { Id, Service, ShopperOf, Zod } from "./context.js";

export const CARTS = Symbol("carts");
export const CHECKOUTS = Symbol("checkouts");
export const READY = Symbol("ready");

const CART = new Id("cart");
const CHECKOUT = new Id("checkout");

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

const cartView = (c: Cart) => ({
  id: c.id,
  merchant_id: c.merchantID,
  currency: c.currency,
  version: c.version,
  customer_id: c.customerID,
  lines: [...c.lines.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([variant_id, quantity]) => ({ variant_id, quantity })),
  merged_into: c.mergedInto,
});

@Controller("v1/storefront/carts")
export class CartController {
  constructor(
    @Inject(CARTS) private readonly carts: CartStore,
    @Inject(CHECKOUTS) private readonly checkouts: Checkouts,
  ) {}

  /** The customer's newest cart, unless they bought it: then it is an order, and they have no cart. */
  private async currentOf(tenantID: string, customerID: string): Promise<string | null> {
    const id = await this.carts.current(tenantID, customerID);
    return id === null || (await this.checkouts.bought(tenantID, id)) ? null : id;
  }

  private async mine(s: Shopper, id: string): Promise<Cart> {
    const c = await this.carts.read(s.tenantID, id);
    if (c === null || !Checkouts.ownsCart(s, c)) {
      throw notFound("cart");
    }
    return c;
  }

  /** A signed-in shopper's cart is theirs; an anonymous one gets a token, shown once, to send as X-Cart-Token. */
  @Post()
  @HttpCode(201)
  async create(@ShopperOf() s: Shopper, @Body(new Zod(S.CreateCart)) b: S.CreateCart) {
    const t = s.customerID === null ? Checkouts.cartToken() : null;
    try {
      const c = await this.carts.create(s.tenantID, { id: uuidv4(), merchantID: b.merchant_id, currency: b.currency, customerID: s.customerID, tokenHash: t?.hash ?? null });
      return { ...cartView(c), ...(t === null ? {} : { token: t.token }) };
    } catch (err) {
      return Checkouts.cartError(err);
    }
  }

  /** The signed-in shopper's current cart. */
  @Get("current")
  async current(@ShopperOf() s: Shopper) {
    if (s.customerID === null) {
      throw notFound("cart");
    }
    const id = await this.currentOf(s.tenantID, s.customerID);
    if (id === null) {
      throw notFound("cart");
    }
    return cartView(await this.mine(s, id));
  }

  @Get(":id")
  async get(@ShopperOf() s: Shopper, @Param("id", CART) id: string) {
    return cartView(await this.mine(s, id));
  }

  /** Adds delta (negative removes) to one line; with expected_version, only to that version. */
  @Post(":id/lines")
  @HttpCode(200)
  async change(@ShopperOf() s: Shopper, @Param("id", CART) id: string, @Body(new Zod(S.ChangeLine)) b: S.ChangeLine) {
    await this.mine(s, id);
    try {
      await this.carts.add(s.tenantID, id, b.variant_id, b.delta, b.expected_version);
    } catch (err) {
      return Checkouts.cartError(err);
    }
    return cartView(await this.mine(s, id));
  }

  /** At sign-in: the anonymous cart (X-Cart-Token) joins the customer's current cart, or a new one of theirs. */
  @Post(":id/merge")
  @HttpCode(200)
  async merge(@ShopperOf() s: Shopper, @Param("id", CART) id: string) {
    if (s.customerID === null) {
      throw new ApiError(401, "sign_in_required", "merging needs a signed-in shopper");
    }
    const anon = await this.mine({ ...s, customerID: null }, id);
    if (await this.checkouts.bought(s.tenantID, id)) {
      throw new ApiError(409, "cart_closed", "the cart was bought: it is an order, and nothing to buy again");
    }
    try {
      let into = await this.currentOf(s.tenantID, s.customerID);
      if (into === null) {
        into = (await this.carts.create(s.tenantID, { id: uuidv4(), merchantID: anon.merchantID, currency: anon.currency, customerID: s.customerID, tokenHash: null })).id;
      }
      await this.carts.merge(s.tenantID, id, into);
      return cartView(await this.mine(s, into));
    } catch (err) {
      return Checkouts.cartError(err);
    }
  }
}

@Controller("v1/storefront/checkouts")
export class CheckoutController {
  constructor(@Inject(CHECKOUTS) private readonly checkouts: Checkouts) {}

  /** StartCheckout: an Idempotency-Key is required, so a retried request never starts two checkouts. */
  @Post()
  async start(
    @ShopperOf() s: Shopper,
    @Headers("idempotency-key") key: string | undefined,
    @Body(new Zod(S.StartCheckout)) b: S.StartCheckout,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (key === undefined || key === "") {
      throw new ApiError(428, "idempotency_key_required", "send an Idempotency-Key: a retry must not start a second checkout");
    }
    if (!/^[\x21-\x7e]{8,255}$/.test(key)) {
      throw new ApiError(400, "invalid_idempotency_key", "an Idempotency-Key is 8 to 255 printable ASCII characters");
    }
    const r = await this.checkouts.start(s, key, b);
    void reply.code(r.status);
    return wire(r.body);
  }

  @Get(":id")
  async get(@ShopperOf() s: Shopper, @Param("id", CHECKOUT) id: string) {
    return wire(await this.checkouts.get(s, id));
  }

  @Post(":id/pay")
  @HttpCode(200)
  async pay(@ShopperOf() s: Shopper, @Param("id", CHECKOUT) id: string, @Body(new Zod(S.Pay)) b: S.Pay) {
    return wire(await this.checkouts.pay(s, id, b));
  }

  /** Back from 3-D Secure or a redirect: checkout retrieves the payment itself. */
  @Post(":id/payment-return")
  @HttpCode(200)
  async paymentReturn(@ShopperOf() s: Shopper, @Param("id", CHECKOUT) id: string) {
    return wire(await this.checkouts.paymentReturn(s, id));
  }

  @Post(":id/abandon")
  @HttpCode(200)
  async abandon(@ShopperOf() s: Shopper, @Param("id", CHECKOUT) id: string) {
    return wire(await this.checkouts.abandon(s, id));
  }
}

/** Only payments calls checkout's internal routes. */
function onlyPayments(c: ServiceCaller): void {
  if (c.service !== "payments") {
    throw forbiddenService(c.service);
  }
}

@Controller("internal/v1/checkouts")
export class InternalController {
  constructor(@Inject(CHECKOUTS) private readonly checkouts: Checkouts) {}

  /** GetOrderByCheckout (S9): final=true only once no order can appear any more. */
  @Get(":id/order")
  async order(@Service() c: ServiceCaller, @Param("id", CHECKOUT) id: string) {
    onlyPayments(c);
    return wire(await this.checkouts.orderFor(c, id));
  }

  /** A nudge: the intent changed. checkout retrieves it; nothing in the request is trusted. */
  @Post(":id/payment-changed")
  @HttpCode(202)
  async paymentChanged(@Service() c: ServiceCaller, @Param("id", CHECKOUT) id: string) {
    onlyPayments(c);
    return wire(await this.checkouts.paymentChanged(c, id));
  }
}

export const CONTROLLERS = [ProbeController, CartController, CheckoutController, InternalController];
