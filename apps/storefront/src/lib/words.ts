// The shop's refusals, as a shopper should read them.
const WHY: Record<string, string> = {
  out_of_stock: "There is not enough left of something in your bag. Try fewer of it, or take it out.",
  variant_unavailable: "Something in your bag is no longer for sale.",
  variant_not_priced: "Something in your bag is not for sale right now.",
  no_price_list: "This shop is not selling right now.",
  merchant_inactive: "This shop is not taking orders right now.",
  cart_changed: "Your bag changed in the meantime. Look it over and go on.",
  cart_empty: "Your bag is empty.",
  cart_full: "Your bag holds as many different things as it can.",
  quantity_out_of_range: "That is more than one order can hold.",
  quote_expired: "The price was held for you for a while, and that time is over. Start again to get today's price.",
  expired: "This checkout waited too long and was closed. Nothing was charged.",
  abandoned: "You cancelled this checkout. Nothing was charged.",
  payment_canceled: "The payment was cancelled. Nothing was charged.",
  shipping_rate_unavailable: "That way of delivery is not available for this address. Choose another.",
  payment_amount_mismatch: "The payment did not match the order, so the order was not placed. Whatever was taken goes back to you.",
  payment_intent_mismatch: "The payment did not belong to this order, so the order was not placed.",
  order_not_placed: "The shop could not take the order.",
  order_data_unavailable: "The shop could not take the order.",
};

/** The refusals about accounts. */
const ACCOUNT: Record<string, string> = {
  wrong_credentials: "That email and password do not go together. Try again, or choose a new password.",
  too_many_attempts: "There were too many tries. Wait a quarter of an hour, or choose a new password by email.",
  too_many_links: "We have sent several emails to that address already. Look for them, or try again in a quarter of an hour.",
  link_over: "This link was used already, or it is too old. Ask for a new one.",
  password_is_email: "Choose a password that is not your email address.",
  name_required: "Enter your name.",
  too_many_addresses: "Your address book is full. Remove an address you no longer need first.",
  already_shipped: "Part of this order was sent already, so it can no longer be cancelled.",
  wrong_status: "This order can no longer be cancelled.",
  accounts_unavailable: "This shop has no accounts at the moment.",
};
export const whyAccount = (code: string): string | undefined => (Object.hasOwn(ACCOUNT, code) ? ACCOUNT[code] : undefined);

export const why = (code: string | null): string => (Object.hasOwn(WHY, code ?? "") ? WHY[code ?? ""] : undefined) ?? "The order could not be placed.";
export const UNREACHABLE = "The shop is not answering right now. Try again in a moment.";
/** For a checkout that ended after the bank had already said yes. */
export const GIVEN_BACK = "Your bank had already agreed to the payment. It is cancelled or paid back in full, and your statement may show it for a few days. There is no order.";
