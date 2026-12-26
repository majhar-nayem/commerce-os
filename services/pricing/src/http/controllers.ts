// The pricing API. Controllers are thin: they validate, open the caller's tenant transaction and
// hand over to the domain functions, which check authority and write state and events together.
//
//   /v1/...              the console (merchandisers, admins), through the edge
//   /v1/storefront/...   shoppers, through the edge: display quotes and shipping options
//   /internal/v1/...     checkout and orders, with the service token: binding quotes, holds, credit
import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Put, Query, Res } from "@nestjs/common";
import { inTenant, type Pool, type Tx } from "@commerceos/runtime";
import type { FastifyReply } from "fastify";
import { hasAnyRole } from "../access.js";
import type { Config } from "../config.js";
import { digest, type Json } from "../engine/canonical.js";
import * as holds from "../holds.js";
import { idempotent, validKey, type Answer } from "../idempotency.js";
import { ApiError, forbidden, wire, type Principal, type ServiceCaller, type Shopper } from "../model.js";
import * as prices from "../prices.js";
import * as promotions from "../promotions.js";
import * as quotes from "../quotes.js";
import * as rules from "../rules.js";
import * as S from "../schemas.js";
import * as sv from "../storedvalue.js";
import { Id, Service, ShopperOf, Who, Zod } from "./context.js";

export const POOL = Symbol("pool");
export const CONFIG = Symbol("config");
export const READY = Symbol("ready");

const M = new Id("merchant");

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
  constructor(@Inject(POOL) protected readonly pool: Pool) {}

  protected tx<T>(c: { tenantID: string }, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return inTenant(this.pool, c.tenantID, fn);
  }
}

/**
 * Console creates and actions run once per Idempotency-Key when one is sent (Part 09). The key is
 * required where a retry would otherwise move money (issuing a gift card).
 */
abstract class Console extends Base {
  protected async once(
    p: Principal,
    reply: FastifyReply,
    scope: string,
    key: string | undefined,
    request: unknown,
    status: number,
    fn: (tx: Tx) => Promise<unknown>,
    opts: { required?: boolean; stored?: (a: Answer) => Answer } = {},
  ): Promise<unknown> {
    if (key === undefined || key === "") {
      if (opts.required === true) {
        throw new ApiError(428, "idempotency_key_required", "send an Idempotency-Key: a retry of this request must not issue twice");
      }
      void reply.code(status);
      return wire(await this.tx(p, fn));
    }
    if (!validKey(key)) {
      throw new ApiError(400, "invalid_idempotency_key", "an Idempotency-Key is 8 to 255 printable ASCII characters");
    }
    const hash = digest(JSON.parse(JSON.stringify({ scope, request })) as Json);
    // A stored answer is its principal's: another principal's same key is a different request, so
    // nobody replays an answer (a gift card's balance, say) they were not given.
    const out = await idempotent(
      this.pool,
      p.tenantID,
      `${scope}|${p.type}:${p.id}`,
      key,
      hash,
      async (tx) => {
        if (!(await hasAnyRole(tx, p))) {
          throw forbidden("the principal no longer holds a role in this tenant");
        }
      },
      async (tx) => ({ status, body: wire(await fn(tx)) }),
      opts.stored,
    );
    void reply.code(out.answer.status);
    if (out.replayed) {
      void reply.header("Idempotent-Replayed", "true");
    }
    return out.answer.body;
  }
}

type Reply = FastifyReply;
const Res_ = () => Res({ passthrough: true });

@Controller("v1")
export class PriceListController extends Console {
  @Post("merchants/:m/price-lists")
  create(@Who() p: Principal, @Param("m", M) m: string, @Body(new Zod(S.CreatePriceList)) b: S.CreatePriceList, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `price_list.create:${m}`, key, b, 201, (tx) => prices.createPriceList(tx, p, m, b));
  }

  @Get("merchants/:m/price-lists")
  async list(@Who() p: Principal, @Param("m", M) m: string) {
    return wire(await this.tx(p, (tx) => prices.listPriceLists(tx, p, m)));
  }

  @Get("price-lists/:id")
  async get(@Who() p: Principal, @Param("id", new Id("price list")) id: string) {
    return wire(await this.tx(p, (tx) => prices.getPriceList(tx, p, id)));
  }

  @Post("price-lists/:id/versions")
  version(@Who() p: Principal, @Param("id", new Id("price list")) id: string, @Body(new Zod(S.CreatePriceListVersion)) b: S.CreatePriceListVersion, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `price_list.version:${id}`, key, b, 201, (tx) => prices.createVersion(tx, p, id, b));
  }

  /** What each variant costs now, by SKU, and which of them has no price. */
  @Get("price-lists/:id/prices")
  async current(@Who() p: Principal, @Param("id", new Id("price list")) id: string, @Query(new Zod(S.CurrentPrices)) q: S.CurrentPrices) {
    return wire(await this.tx(p, (tx) => prices.currentPrices(tx, p, id, q)));
  }

  /** Some prices, from now on; the rest stay. */
  @Post("price-lists/:id/changes")
  change(@Who() p: Principal, @Param("id", new Id("price list")) id: string, @Body(new Zod(S.ChangePrices)) b: S.ChangePrices, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `price_list.change:${id}`, key, b, 201, (tx) => prices.changePrices(tx, p, id, b));
  }

  @Get("price-list-versions/:id")
  async getVersion(@Who() p: Principal, @Param("id", new Id("price-list version")) id: string) {
    return wire(await this.tx(p, (tx) => prices.getVersion(tx, p, id)));
  }

  @Put("price-list-versions/:id/prices")
  async setPrices(@Who() p: Principal, @Param("id", new Id("price-list version")) id: string, @Body(new Zod(S.SetPrices)) b: S.SetPrices) {
    return wire(await this.tx(p, (tx) => prices.setPrices(tx, p, id, b)));
  }

  @Post("price-list-versions/:id/publish")
  publish(@Who() p: Principal, @Param("id", new Id("price-list version")) id: string, @Body(new Zod(S.Publish)) b: S.Publish, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `price_list_version.publish:${id}`, key, b, 200, (tx) => prices.publishVersion(tx, p, id, b));
  }
}

@Controller("v1")
export class TaxController extends Console {
  @Post("merchants/:m/tax-regions")
  create(@Who() p: Principal, @Param("m", M) m: string, @Body(new Zod(S.CreateTaxRegion)) b: S.CreateTaxRegion, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `tax_region.create:${m}`, key, b, 201, (tx) => rules.createTaxRegion(tx, p, m, b));
  }

  @Get("merchants/:m/tax-regions")
  async list(@Who() p: Principal, @Param("m", M) m: string) {
    return wire(await this.tx(p, (tx) => rules.listTaxRegions(tx, p, m)));
  }

  @Get("tax-regions/:id")
  async get(@Who() p: Principal, @Param("id", new Id("tax region")) id: string) {
    return wire(await this.tx(p, (tx) => rules.getTaxRegion(tx, p, id)));
  }

  @Patch("tax-regions/:id")
  async rounding(@Who() p: Principal, @Param("id", new Id("tax region")) id: string, @Body(new Zod(S.SetRounding)) b: S.SetRounding) {
    return wire(await this.tx(p, (tx) => rules.setRounding(tx, p, id, b)));
  }

  @Post("tax-regions/:id/versions")
  version(@Who() p: Principal, @Param("id", new Id("tax region")) id: string, @Body(new Zod(S.CreateTaxRuleVersion)) b: S.CreateTaxRuleVersion, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `tax_region.version:${id}`, key, b, 201, (tx) => rules.createTaxRuleVersion(tx, p, id, b));
  }

  @Get("tax-rule-versions/:id")
  async getVersion(@Who() p: Principal, @Param("id", new Id("tax rule version")) id: string) {
    return wire(await this.tx(p, (tx) => rules.getTaxRuleVersion(tx, p, id)));
  }

  @Post("tax-rule-versions/:id/publish")
  publish(@Who() p: Principal, @Param("id", new Id("tax rule version")) id: string, @Body(new Zod(S.Publish)) b: S.Publish, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `tax_rule_version.publish:${id}`, key, b, 200, (tx) => rules.publishTaxRuleVersion(tx, p, id, b));
  }
}

@Controller("v1")
export class ShippingController extends Console {
  @Post("merchants/:m/shipping-zones")
  create(@Who() p: Principal, @Param("m", M) m: string, @Body(new Zod(S.CreateShippingZone)) b: S.CreateShippingZone, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `shipping_zone.create:${m}`, key, b, 201, (tx) => rules.createShippingZone(tx, p, m, b));
  }

  @Get("merchants/:m/shipping-zones")
  async list(@Who() p: Principal, @Param("m", M) m: string) {
    return wire(await this.tx(p, (tx) => rules.listShippingZones(tx, p, m)));
  }

  @Get("shipping-zones/:id")
  async get(@Who() p: Principal, @Param("id", new Id("shipping zone")) id: string) {
    return wire(await this.tx(p, (tx) => rules.getShippingZone(tx, p, id)));
  }

  @Post("shipping-zones/:id/rates")
  rate(@Who() p: Principal, @Param("id", new Id("shipping zone")) id: string, @Body(new Zod(S.CreateShippingRate)) b: S.CreateShippingRate, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `shipping_zone.rate:${id}`, key, b, 201, (tx) => rules.createShippingRate(tx, p, id, b));
  }

  @Post("shipping-rates/:id/retire")
  @HttpCode(200)
  async retire(@Who() p: Principal, @Param("id", new Id("shipping rate")) id: string) {
    return wire(await this.tx(p, (tx) => rules.retireShippingRate(tx, p, id)));
  }
}

@Controller("v1")
export class PromotionController extends Console {
  @Post("merchants/:m/promotions")
  create(@Who() p: Principal, @Param("m", M) m: string, @Body(new Zod(S.CreatePromotion)) b: S.CreatePromotion, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `promotion.create:${m}`, key, b, 201, (tx) => promotions.createPromotion(tx, p, m, b));
  }

  @Get("merchants/:m/promotions")
  async list(@Who() p: Principal, @Param("m", M) m: string) {
    return wire(await this.tx(p, (tx) => promotions.listPromotions(tx, p, m)));
  }

  @Get("promotions/:id")
  async get(@Who() p: Principal, @Param("id", new Id("promotion")) id: string) {
    return wire(await this.tx(p, (tx) => promotions.getPromotion(tx, p, id)));
  }

  @Post("promotions/:id/versions")
  version(@Who() p: Principal, @Param("id", new Id("promotion")) id: string, @Body(new Zod(S.CreatePromotionVersion)) b: S.CreatePromotionVersion, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `promotion.version:${id}`, key, b, 201, (tx) => promotions.createPromotionVersion(tx, p, id, b));
  }

  @Get("promotion-versions/:id")
  async getVersion(@Who() p: Principal, @Param("id", new Id("promotion version")) id: string) {
    return wire(await this.tx(p, (tx) => promotions.getPromotionVersion(tx, p, id)));
  }

  @Post("promotion-versions/:id/publish")
  publish(@Who() p: Principal, @Param("id", new Id("promotion version")) id: string, @Body(new Zod(S.Publish)) b: S.Publish, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `promotion_version.publish:${id}`, key, b, 200, (tx) => promotions.publishPromotionVersion(tx, p, id, b));
  }

  @Post("promotion-versions/:id/retire")
  @HttpCode(200)
  async retire(@Who() p: Principal, @Param("id", new Id("promotion version")) id: string) {
    return wire(await this.tx(p, (tx) => promotions.retirePromotionVersion(tx, p, id)));
  }

  @Get("promotions/:id/codes")
  async codes(@Who() p: Principal, @Param("id", new Id("promotion")) id: string, @Query(new Zod(S.CodePage)) q: S.CodePage) {
    return wire(await this.tx(p, (tx) => promotions.listCodes(tx, p, id, q.after)));
  }

  @Post("promotions/:id/codes")
  code(@Who() p: Principal, @Param("id", new Id("promotion")) id: string, @Body(new Zod(S.CreateCode)) b: S.CreateCode, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `promotion.code:${id}`, key, b, 201, (tx) => promotions.createCode(tx, p, id, b));
  }

  @Post("promotion-codes/:id/disable")
  @HttpCode(200)
  async disable(@Who() p: Principal, @Param("id", new Id("promotion code")) id: string) {
    return wire(await this.tx(p, (tx) => promotions.disableCode(tx, p, id)));
  }
}

@Controller("v1")
export class StoredValueController extends Console {
  constructor(
    @Inject(POOL) pool: Pool,
    @Inject(CONFIG) private readonly cfg: Config,
  ) {
    super(pool);
  }

  /** The answer shows the code once; a replay of it does not (the code is never stored). */
  @Post("merchants/:m/gift-cards")
  issue(@Who() p: Principal, @Param("m", M) m: string, @Body(new Zod(S.CreateGiftCard)) b: S.CreateGiftCard, @Headers("idempotency-key") key: string | undefined, @Res_() r: Reply) {
    return this.once(p, r, `gift_card.issue:${m}`, key, b, 201, (tx) => sv.issueGiftCard(tx, p, this.cfg.giftCardKeys, m, b), {
      required: true,
      stored: (a) => ({ status: a.status, body: { ...(a.body as Record<string, unknown>), code: null, code_shown: "at issue only" } }),
    });
  }

  @Get("stored-value/:id")
  async get(@Who() p: Principal, @Param("id", new Id("stored-value account")) id: string) {
    return wire(await this.tx(p, (tx) => sv.getAccount(tx, p, id)));
  }
}

@Controller("v1/storefront")
export class StorefrontController extends Base {
  /**
   * A display quote: what the cart would cost now. Not stored, not binding (INV-P-1). The customer
   * is the edge's X-Customer-Id; a customer_id in the body is ignored.
   */
  @Post("quotes")
  @HttpCode(200)
  async quote(@ShopperOf() s: Shopper, @Body(new Zod(S.DisplayQuote)) b: S.DisplayQuote) {
    return wire(await this.tx(s, (tx) => quotes.shopperQuote(tx, b, s.customerID)));
  }

  @Get("merchants/:m/shipping-options")
  async options(@ShopperOf() s: Shopper, @Param("m", M) m: string, @Query(new Zod(S.ShippingOptions)) q: S.ShippingOptions) {
    return wire(await this.tx(s, (tx) => rules.shippingOptions(tx, m, q)));
  }
}

@Controller("internal/v1")
export class InternalController extends Base {
  constructor(
    @Inject(POOL) pool: Pool,
    @Inject(CONFIG) private readonly cfg: Config,
  ) {
    super(pool);
  }

  /** A binding quote for a checkout: stored with its inputs and hash, cited by the order. */
  @Post("quotes")
  async quote(@Service() s: ServiceCaller, @Body(new Zod(S.BindingQuote)) b: S.BindingQuote, @Res_() r: Reply) {
    void r.code(201);
    return wire(await this.tx(s, (tx) => quotes.bindingQuote(tx, b, this.cfg.quoteTtlMs)));
  }

  @Get("quotes/:id")
  async get(@Service() s: ServiceCaller, @Param("id", new Id("quote")) id: string) {
    return wire(await this.tx(s, (tx) => quotes.getQuote(tx, id)));
  }

  /** D7: re-prices the stored inputs and says whether the hash still matches. */
  @Get("quotes/:id/verify")
  async verify(@Service() s: ServiceCaller, @Param("id", new Id("quote")) id: string) {
    return wire(await this.tx(s, (tx) => quotes.verifyQuote(tx, id)));
  }

  @Get("merchants/:m/shipping-options")
  async options(@Service() s: ServiceCaller, @Param("m", M) m: string, @Query(new Zod(S.ShippingOptions)) q: S.ShippingOptions) {
    return wire(await this.tx(s, (tx) => rules.shippingOptions(tx, m, q)));
  }

  @Post("checkouts/:id/reserve")
  @HttpCode(200)
  async reserve(@Service() s: ServiceCaller, @Param("id", new Id("checkout")) id: string, @Body(new Zod(S.Reserve)) b: S.Reserve) {
    return wire(await this.tx(s, (tx) => holds.reserve(tx, s, this.cfg.giftCardKeys, id, b)));
  }

  @Post("checkouts/:id/redeem")
  @HttpCode(200)
  async redeem(@Service() s: ServiceCaller, @Param("id", new Id("checkout")) id: string, @Body(new Zod(S.Redeem)) b: S.Redeem) {
    return wire(await this.tx(s, (tx) => holds.redeem(tx, s, id, b)));
  }

  @Post("checkouts/:id/release")
  @HttpCode(200)
  async release(@Service() s: ServiceCaller, @Param("id", new Id("checkout")) id: string) {
    return wire(await this.tx(s, (tx) => holds.release(tx, s, id)));
  }

  @Post("merchants/:m/store-credit")
  @HttpCode(200)
  async credit(@Service() s: ServiceCaller, @Param("m", M) m: string, @Body(new Zod(S.IssueStoreCredit)) b: S.IssueStoreCredit) {
    return wire(await this.tx(s, (tx) => sv.issueStoreCredit(tx, s, m, b)));
  }

  @Post("stored-value/:id/refund-credit")
  @HttpCode(200)
  async refund(@Service() s: ServiceCaller, @Param("id", new Id("stored-value account")) id: string, @Body(new Zod(S.RefundCredit)) b: S.RefundCredit) {
    return wire(await this.tx(s, (tx) => sv.refundCredit(tx, s, id, b)));
  }
}

export const CONTROLLERS = [
  ProbeController,
  PriceListController,
  TaxController,
  ShippingController,
  PromotionController,
  StoredValueController,
  StorefrontController,
  InternalController,
];
