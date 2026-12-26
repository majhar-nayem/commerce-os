// The services saga S4 calls, each behind its internal API. Every reply is checked against the shape
// below before the saga acts on it (src/clients/http.ts): a reply checkout cannot read is an unknown
// outcome, never a guess.
//
// All four are built (services/pricing, services/inventory, services/payments, services/orders) and these
// match their routes; the integration suite pins them with fakes. In short:
//
//   payments  POST /internal/v1/payment-intents            create, idempotent per Idempotency-Key (INV-PAY-2);
//                                                          422 means there is no payment, now or later
//             GET  /internal/v1/payment-intents/{id}       retrieve: the authoritative status (PAY-1)
//             POST /internal/v1/payment-intents/{id}/cancel  void an authorisation, refund a capture through
//                                                          S9, or cancel an unpaid intent: all one call
//   orders    POST /internal/v1/orders                     PlaceOrder, idempotent per checkout_id (INV-CK-1): 409 if
//                                                          the checkout placed a different order, or was closed
//             GET  /internal/v1/orders/by-checkout/{id}    GetOrderByCheckout: 404 means no order exists and
//                                                          none will: orders closes the checkout as it answers
import { z } from "zod";
import type { Config } from "../config.js";
import { Downstream, type CallContext, type Outcome } from "./http.js";

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** Minor units travel as decimal strings (M2.3); pricing and payments send them so. */
const MINOR = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,17})$/)
  .transform((s) => BigInt(s));
const INSTANT = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

// ---------------------------------------------------------------------------- pricing

const Quote = z.object({
  id: UUID,
  checkout_id: UUID,
  currency: z.string().regex(/^[A-Z]{3}$/),
  total_minor: MINOR,
  quote_hash: z.string().regex(/^[0-9a-f]{64}$/),
  expires_at: INSTANT,
});
export type Quote = z.infer<typeof Quote>;

const Holds = z.object({
  checkout_id: UUID,
  gift_cards: z.array(z.object({ account_id: UUID, quote_id: UUID, amount_minor: MINOR, status: z.enum(["reserved", "redeemed", "released"]) })),
});
export type Holds = z.infer<typeof Holds>;

export interface QuoteRequest {
  checkout_id: string;
  merchant_id: string;
  currency: string;
  customer_id: string | null;
  lines: { line_id: string; variant_id: string; quantity: number }[];
  codes: string[];
  ship_to: { country: string; subdivision: string } | null;
  shipping_rate_id: string | null;
}

export class Pricing {
  constructor(private readonly d: Downstream) {}

  quote(ctx: CallContext, req: QuoteRequest): Promise<Outcome<Quote>> {
    return this.d.call(ctx, "POST", "/internal/v1/quotes", Quote, { body: req });
  }

  /** Holds the quote's promotions and the gift-card amounts, all or nothing; idempotent per checkout and quote. */
  reserve(ctx: CallContext, checkoutID: string, quoteID: string, giftCards: { code: string; amount_minor: string }[]): Promise<Outcome<Holds>> {
    return this.d.call(ctx, "POST", `/internal/v1/checkouts/${checkoutID}/reserve`, Holds, { body: { quote_id: quoteID, gift_cards: giftCards } });
  }

  redeem(ctx: CallContext, checkoutID: string, orderID: string): Promise<Outcome<Holds>> {
    return this.d.call(ctx, "POST", `/internal/v1/checkouts/${checkoutID}/redeem`, Holds, { body: { order_id: orderID } });
  }

  /** Releases whatever the checkout holds; idempotent, and fine when it holds nothing. */
  release(ctx: CallContext, checkoutID: string): Promise<Outcome<Holds>> {
    return this.d.call(ctx, "POST", `/internal/v1/checkouts/${checkoutID}/release`, Holds);
  }
}

// ---------------------------------------------------------------------------- inventory

const Reservation = z.object({
  id: UUID,
  owner: z.string(),
  status: z.enum(["held", "confirmed", "released", "expired", "fulfilled"]),
  order_id: UUID.nullable(),
});
export type Reservation = z.infer<typeof Reservation>;

export class Inventory {
  constructor(private readonly d: Downstream) {}

  /** One hold per owner: a retry with the same owner returns the same reservation (INV-STK-3). */
  reserve(ctx: CallContext, merchantID: string, owner: string, lines: { variant_id: string; quantity: number }[], holdSeconds: number): Promise<Outcome<Reservation>> {
    return this.d.call(ctx, "POST", "/internal/v1/reservations", Reservation, { body: { merchant_id: merchantID, owner, lines, hold_seconds: holdSeconds } });
  }

  /** The owner's reservation; refused with 404 when it has none. */
  byOwner(ctx: CallContext, owner: string): Promise<Outcome<Reservation>> {
    return this.d.call(ctx, "GET", `/internal/v1/reservations?owner=${encodeURIComponent(owner)}`, Reservation);
  }

  release(ctx: CallContext, id: string): Promise<Outcome<Reservation>> {
    return this.d.call(ctx, "POST", `/internal/v1/reservations/${id}/release`, Reservation);
  }

  confirm(ctx: CallContext, id: string, orderID: string): Promise<Outcome<Reservation>> {
    return this.d.call(ctx, "POST", `/internal/v1/reservations/${id}/confirm`, Reservation, { body: { order_id: orderID } });
  }
}

// ---------------------------------------------------------------------------- payments

export const INTENT_STATUSES = ["requires_payment_method", "requires_action", "processing", "authorised", "captured", "failed", "canceled"] as const;

const Intent = z.object({
  id: UUID,
  status: z.enum(INTENT_STATUSES),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount_minor: MINOR,
});
export type Intent = z.infer<typeof Intent>;

const CreatedIntent = Intent.extend({
  /** What the storefront hands the provider's hosted fields: returned to the shopper, never stored or logged. */
  client_secret_ref: z.string().min(1).max(500),
});
export type CreatedIntent = z.infer<typeof CreatedIntent>;

export class Payments {
  constructor(private readonly d: Downstream) {}

  create(ctx: CallContext, key: string, b: { merchant_id: string; currency: string; amount_minor: bigint; checkout_id: string }): Promise<Outcome<CreatedIntent>> {
    return this.d.call(ctx, "POST", "/internal/v1/payment-intents", CreatedIntent, {
      idempotencyKey: key,
      body: { ...b, amount_minor: b.amount_minor.toString(), metadata: { cos_checkout_id: b.checkout_id } },
    });
  }

  get(ctx: CallContext, id: string): Promise<Outcome<Intent>> {
    return this.d.call(ctx, "GET", `/internal/v1/payment-intents/${id}`, Intent);
  }

  /** Voids, refunds through S9 or cancels, whichever the intent's state needs; idempotent per key. */
  cancel(ctx: CallContext, key: string, id: string, reason: string): Promise<Outcome<Intent>> {
    return this.d.call(ctx, "POST", `/internal/v1/payment-intents/${id}/cancel`, Intent, { idempotencyKey: key, body: { reason } });
  }
}

// ---------------------------------------------------------------------------- orders

const PlacedOrder = z.object({ id: UUID, checkout_id: UUID, order_number: z.string().min(1).max(40) });
export type PlacedOrder = z.infer<typeof PlacedOrder>;

export interface Tender {
  kind: "provider" | "stored_value";
  amount_minor: string;
  payment_intent_id?: string;
  account_id?: string;
}

export interface PlaceOrder {
  checkout_id: string;
  merchant_id: string;
  customer_id: string | null;
  currency: string;
  quote_id: string;
  quote_hash: string;
  quote_total_minor: string;
  tenders: Tender[];
  reservation_id: string;
  fulfilment_method?: "ship" | "pickup";
  contact: unknown;
}

export class Orders {
  constructor(private readonly d: Downstream) {}

  place(ctx: CallContext, key: string, b: PlaceOrder): Promise<Outcome<PlacedOrder>> {
    return this.d.call(ctx, "POST", "/internal/v1/orders", PlacedOrder, { idempotencyKey: key, body: b });
  }

  byCheckout(ctx: CallContext, checkoutID: string): Promise<Outcome<PlacedOrder>> {
    return this.d.call(ctx, "GET", `/internal/v1/orders/by-checkout/${checkoutID}`, PlacedOrder);
  }
}

export interface Services {
  pricing: Pricing;
  inventory: Inventory;
  payments: Payments;
  orders: Orders;
}

export function services(cfg: Config): Services {
  const d = (name: string, dep: Config["pricing"]) => new Downstream(name, dep, cfg.callTimeoutMs);
  return {
    pricing: new Pricing(d("pricing", cfg.pricing)),
    inventory: new Inventory(d("inventory", cfg.inventory)),
    payments: new Payments(d("payments", cfg.payments)),
    orders: new Orders(d("orders", cfg.orders)),
  };
}
