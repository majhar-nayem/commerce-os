// pricing.v1 outbox rows (contracts/proto/commerceos/pricing/v1/events.proto). Every event is
// written in the transaction of the change it announces; the relay publishes it after commit.
import { type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  DiscountCodeRedemptionSchema,
  PriceListVersionActivatedSchema,
  PromotionActivatedSchema,
  PromotionDeactivatedSchema,
  StoredValueMovementSchema,
  TaxRuleVersionActivatedSchema,
} from "@commerceos/contracts/pricing/v1/events";
import { envelope, type Meta, type OutboxRow, type Producer } from "@commerceos/runtime";

export const TOPIC = "pricing.v1";
export const PRODUCER: Producer = { source: "pricing", topic: TOPIC };

export const TYPES = {
  priceListActivated: "commerceos.pricing.price_list_version.activated.v1",
  promotionActivated: "commerceos.pricing.promotion.activated.v1",
  promotionDeactivated: "commerceos.pricing.promotion.deactivated.v1",
  taxRuleActivated: "commerceos.pricing.tax_rule_version.activated.v1",
  codeRedeemed: "commerceos.pricing.discount_code.redeemed.v1",
  codeReleased: "commerceos.pricing.discount_code.released.v1",
  storedValueIssued: "commerceos.pricing.stored_value.issued.v1",
  storedValueRedeemed: "commerceos.pricing.stored_value.redeemed.v1",
  storedValueReleased: "commerceos.pricing.stored_value.released.v1",
  storedValueRefunded: "commerceos.pricing.stored_value.refunded.v1",
} as const;

function row<D extends DescMessage>(meta: Meta, key: string, type: string, schema: D, data: MessageInitShape<D>): OutboxRow {
  return envelope(PRODUCER, meta, key, type, schema, data);
}

export const ts = (d: Date | null) => (d === null ? undefined : timestampFromDate(d));

export const priceListActivated = (meta: Meta, d: MessageInitShape<typeof PriceListVersionActivatedSchema>) =>
  row(meta, meta.merchantID, TYPES.priceListActivated, PriceListVersionActivatedSchema, d);
export const promotionActivated = (meta: Meta, d: MessageInitShape<typeof PromotionActivatedSchema>) =>
  row(meta, meta.merchantID, TYPES.promotionActivated, PromotionActivatedSchema, d);
export const promotionDeactivated = (meta: Meta, d: MessageInitShape<typeof PromotionDeactivatedSchema>) =>
  row(meta, meta.merchantID, TYPES.promotionDeactivated, PromotionDeactivatedSchema, d);
export const taxRuleActivated = (meta: Meta, d: MessageInitShape<typeof TaxRuleVersionActivatedSchema>) =>
  row(meta, meta.merchantID, TYPES.taxRuleActivated, TaxRuleVersionActivatedSchema, d);

export const redemption = (meta: Meta, type: typeof TYPES.codeRedeemed | typeof TYPES.codeReleased, d: MessageInitShape<typeof DiscountCodeRedemptionSchema>) =>
  row(meta, d.checkoutId ?? "", type, DiscountCodeRedemptionSchema, d);

export type MovementType = typeof TYPES.storedValueIssued | typeof TYPES.storedValueRedeemed | typeof TYPES.storedValueReleased | typeof TYPES.storedValueRefunded;
export const movement = (meta: Meta, type: MovementType, d: MessageInitShape<typeof StoredValueMovementSchema>) =>
  row(meta, d.accountId ?? "", type, StoredValueMovementSchema, d);
