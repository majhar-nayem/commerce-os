// The services orders calls, each behind its internal API. Every reply is checked against the shape below
// before orders acts on it. Card money is not here: captures, voids and refunds go to payments as commands
// (src/events.ts), written in the transaction that decided them.
import { z } from "zod";
import type { Config } from "../config.js";
import { UUID_RE } from "../model.js";
import { Downstream, type CallContext, type Outcome } from "./http.js";

const UUID = z.string().regex(UUID_RE);
/** Minor units travel as decimal strings (M2.3). */
const MINOR = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,17})$/)
  .transform((s) => BigInt(s));
const DISCOUNT = z
  .string()
  .regex(/^(0|-[1-9][0-9]{0,17})$/)
  .transform((s) => BigInt(s));
const CURRENCY = z.string().regex(/^[A-Z]{3}$/);

// ---------------------------------------------------------------------------- pricing

const Quote = z.object({
  id: UUID,
  checkout_id: UUID,
  merchant_id: UUID,
  currency: CURRENCY,
  tax_inclusive: z.boolean(),
  lines: z
    .array(
      z.object({
        variant_id: UUID,
        quantity: z.int().min(1),
        unit_price_minor: MINOR,
        subtotal_minor: MINOR,
        line_discount_minor: DISCOUNT,
        allocated_discount_minor: DISCOUNT,
        tax_minor: MINOR,
        total_minor: MINOR,
      }),
    )
    .min(1),
  subtotal_minor: MINOR,
  discount_minor: DISCOUNT,
  shipping_minor: MINOR,
  shipping_tax_minor: MINOR,
  tax_minor: MINOR,
  total_minor: MINOR,
  quote_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type Quote = z.infer<typeof Quote>;

const Credited = z.object({ id: UUID });

export class Pricing {
  constructor(private readonly d: Downstream) {}

  quote(ctx: CallContext, id: string): Promise<Outcome<Quote>> {
    return this.d.call(ctx, "GET", `/internal/v1/quotes/${id}`, Quote);
  }

  /** Puts money back on the gift card that paid; once per refundID. */
  refundCredit(ctx: CallContext, accountID: string, b: { amount: bigint; refundID: string; orderID: string }): Promise<Outcome<z.infer<typeof Credited>>> {
    return this.d.call(ctx, "POST", `/internal/v1/stored-value/${accountID}/refund-credit`, Credited, {
      body: { amount_minor: b.amount.toString(), refund_id: b.refundID, order_id: b.orderID },
    });
  }

  /** Issues store credit to a customer; once per refundID. */
  storeCredit(ctx: CallContext, merchantID: string, b: { customerID: string; currency: string; amount: bigint; refundID: string }): Promise<Outcome<z.infer<typeof Credited>>> {
    return this.d.call(ctx, "POST", `/internal/v1/merchants/${merchantID}/store-credit`, Credited, {
      body: { customer_id: b.customerID, currency: b.currency, amount_minor: b.amount.toString(), source_kind: "refund", source_id: b.refundID },
    });
  }
}

// ---------------------------------------------------------------------------- inventory

const Reservation = z.object({
  id: UUID,
  status: z.enum(["held", "confirmed", "released", "expired", "fulfilled"]),
  order_id: UUID.nullable(),
  lines: z.array(z.object({ stock_item_id: UUID, variant_id: UUID, quantity: z.int() })),
});
export type Reservation = z.infer<typeof Reservation>;

export class Inventory {
  constructor(private readonly d: Downstream) {}

  get(ctx: CallContext, id: string): Promise<Outcome<Reservation>> {
    return this.d.call(ctx, "GET", `/internal/v1/reservations/${id}`, Reservation);
  }

  /** Lets go of a confirmed reservation; refused with already_shipped once any unit has left (INV-O-4). */
  cancel(ctx: CallContext, id: string, orderID: string): Promise<Outcome<Reservation>> {
    return this.d.call(ctx, "POST", `/internal/v1/reservations/${id}/cancel`, Reservation, { body: { order_id: orderID } });
  }

  /** Lets go of a reservation that was never confirmed for its order. */
  release(ctx: CallContext, id: string): Promise<Outcome<Reservation>> {
    return this.d.call(ctx, "POST", `/internal/v1/reservations/${id}/release`, Reservation);
  }

  /** Puts returned units back on the shelf; once per reference. */
  restock(ctx: CallContext, stockItemID: string, quantity: number, reference: string): Promise<Outcome<unknown>> {
    return this.d.call(ctx, "POST", `/internal/v1/stock-items/${stockItemID}/restock`, z.unknown(), { body: { quantity, reference } });
  }
}

// ---------------------------------------------------------------------------- payments

const Intent = z.object({
  id: UUID,
  status: z.string(),
  currency: CURRENCY,
  amount_minor: MINOR,
  authorised_minor: MINOR,
  captured_minor: MINOR,
  refunded_minor: MINOR,
  checkout_id: UUID.nullable(),
});
export type Intent = z.infer<typeof Intent>;

export class Payments {
  constructor(private readonly d: Downstream) {}

  get(ctx: CallContext, merchantID: string, id: string): Promise<Outcome<Intent>> {
    return this.d.call(ctx, "GET", `/internal/v1/payment-intents/${id}`, Intent, { headers: { "x-merchant-id": merchantID } });
  }
}

export interface Services {
  pricing: Pricing;
  inventory: Inventory;
  payments: Payments;
}

export function services(cfg: Config): Services {
  const d = (name: string, dep: Config["pricing"]) => new Downstream(name, dep, cfg.callTimeoutMs);
  return {
    pricing: new Pricing(d("pricing", cfg.pricing)),
    inventory: new Inventory(d("inventory", cfg.inventory)),
    payments: new Payments(d("payments", cfg.payments)),
  };
}
