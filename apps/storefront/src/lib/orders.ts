// What became of an order, in a shopper's words.
import type { Order, OrderItem } from "./api";

const GOODS: Record<OrderItem["fulfilment_status"], string> = {
  unfulfilled: "Being prepared",
  partially_fulfilled: "Partly sent",
  fulfilled: "Sent",
  returned_partially: "Partly returned",
  returned: "Returned",
};

export const stateOf = (o: Pick<OrderItem, "order_status" | "fulfilment_status">): string =>
  o.order_status === "cancelled" ? "Cancelled" : o.order_status === "cancellation_pending" ? "Being cancelled" : GOODS[o.fulfilment_status];

const MONEY: Record<OrderItem["payment_status"], string> = {
  pending: "Not paid yet",
  authorised: "Agreed by your bank",
  partially_captured: "Partly paid",
  captured: "Paid",
  partially_refunded: "Partly paid back",
  refunded: "Paid back",
  voided: "Nothing was charged",
};
export const paymentOf = (o: Pick<OrderItem, "payment_status">): string => MONEY[o.payment_status];

/** Until something is sent. The shop has the last word: it may be sending it right now. */
export const cancellable = (o: Pick<Order, "order_status" | "fulfilment_status" | "cancellation">): boolean => o.order_status === "placed" && o.fulfilment_status === "unfulfilled" && o.cancellation === null;

export const dated = (at: string, locale: string, timeZone: string): string => new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone }).format(new Date(at));
