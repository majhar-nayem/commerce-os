// The codes the services answer with, in words. A code without words is shown readable but as it is,
// so a new one is never hidden behind a guess.

export const plain = (code: string): string => {
  const s = code.replaceAll("_", " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

const lookup = (table: Record<string, string>) => (code: string): string => table[code] ?? plain(code);

/** The services that write to the audit log, and what a person calls that part of the system. */
const PARTS: Record<string, string> = {
  platform: "People and settings",
  catalog: "Catalog",
  pricing: "Prices and promotions",
  inventory: "Stock",
  orders: "Orders",
  payments: "Payments",
  fulfilment: "Fulfilment",
  support: "Support",
  dispatcher: "Messages and webhooks",
  ingestion: "Imports",
  recon: "Reconciliation",
  exceptions: "Exceptions",
  ai: "AI",
};
export const AUDITED = Object.keys(PARTS);
export const auditedPart = lookup(PARTS);

export const exceptionType = lookup({
  unmatched_order: "Order without a payment",
  unmatched_capture: "Payment without an order",
  unsettled_capture: "Payment not yet paid out",
  payout_residual: "Payout does not add up",
  payout_without_deposit: "Payout not in the bank",
  deposit_without_payout: "Unexplained bank deposit",
  amount_variance: "Amounts differ",
  proposed_match: "Possible match to confirm",
  duplicate_record: "Duplicate record",
  record_revised: "Record changed after matching",
  data_quality: "Data problem",
  fx_unexplained: "Unexplained currency difference",
  unsettled_refund: "Refund not reported",
});
export const EXCEPTION_TYPES = [
  "unmatched_order",
  "unmatched_capture",
  "unsettled_capture",
  "payout_residual",
  "payout_without_deposit",
  "deposit_without_payout",
  "amount_variance",
  "proposed_match",
  "duplicate_record",
  "record_revised",
  "data_quality",
  "fx_unexplained",
  "unsettled_refund",
];

export const exceptionStatus = lookup({ open: "Open", reopened: "Reopened", pending_approval: "Waiting for approval", applying: "Being applied" });
export const OPEN_STATUSES = ["open", "assigned", "investigating", "snoozed", "pending_approval", "applying", "reopened"];

export const recordKind = lookup({
  order: "Order",
  order_tender: "Order payment",
  provider_transaction: "Provider transaction",
  payout: "Payout",
  bank_statement_line: "Bank line",
});

export const accountKind = lookup({ psp: "Payment provider", wallet: "Wallet", bank: "Bank account", order_source: "Order source" });

export const outcome = lookup({ matched: "Matched", matched_with_variance: "Matched, amounts differ", proposed: "To confirm", unmatched: "Not matched", duplicate: "Duplicate", excluded: "Left out" });
export const OUTCOMES = ["unmatched", "matched_with_variance", "proposed", "duplicate", "excluded", "matched"];

/** Why a run decided as it did (the decision trace's reason), as a sentence. */
export const reason = lookup({
  matched_by_rule: "A rule matched it.",
  proposed_by_rule: "A rule found a possible match, and asks a person to confirm it.",
  matched_by_directive: "A person decided this match.",
  matched_by_payment_intent: "It belongs to the same payment.",
  payout_settled: "The payout and the bank deposit belong together.",
  payout_residual: "The payout's transactions do not add up to the amount paid out.",
  awaiting_deposit: "The payout adds up, but no bank deposit was found for it.",
  payout_not_paid: "The provider says this payout was not paid.",
  no_rule: "No rule and no payout accounts for it.",
  nothing_due: "Nothing was due for it.",
  block_too_large: "Too many records share its reference to compare them all.",
  candidates_rejected: "Records with the same reference were found, but none fits.",
  no_candidate: "No record with the same reference was found.",
  duplicate_natural_key: "Another record has the same identity.",
  exceeds_tender: "The provider reports more than the order took.",
  no_tender: "No order has a payment with this reference.",
  ambiguous_payment_intent: "More than one order claims this payment.",
  nothing_captured: "The order's payment was never captured.",
  capture_not_reported: "The order was paid, but the provider reports no capture.",
  captures_differ: "The provider's captures differ from what the order took.",
  refund_not_reported: "The order was refunded, but the provider reports no refund.",
  refunds_differ: "The provider's refunds differ from the order's.",
});

/** The first check a candidate failed. */
export const failedCheck = lookup({
  currency: "Another currency",
  date_window: "Too far apart in time",
  amount_tolerance: "Amounts differ by more than the rule allows",
  amount_overflow: "Amounts too large to compare",
  forbidden_by_directive: "A person decided that they do not belong together",
  subject_revised: "One of them has changed since",
  transactions_missing: "Some of the transactions are missing",
});

export const component = lookup({ capture: "Payments", refund: "Refunds", fee: "Fees", dispute: "Disputes", dispute_reversal: "Disputes won", reserve_hold: "Held in reserve", reserve_release: "Released from reserve" });

export interface Kind {
  label: string;
  /** What it does, for the person about to propose it. */
  effect: string;
  note: boolean;
  records: boolean;
  reasons: string[];
}
export const KINDS: Record<string, Kind> = {
  confirm_proposed_match: { label: "Confirm the match", effect: "The next run matches these records.", note: false, records: true, reasons: ["same_payment", "verified_with_provider"] },
  manual_match: { label: "Match with another record", effect: "The next run matches these records, whatever the rules say.", note: false, records: true, reasons: ["wrong_reference", "missing_reference", "split_payment", "verified_with_provider"] },
  accept_variance: { label: "Accept the difference", effect: "The next run matches these records and records the difference.", note: true, records: true, reasons: ["rounding_difference", "provider_fee", "agreed_discount"] },
  unmatch: { label: "Undo a match", effect: "The next run keeps these two records apart. Always needs a second person.", note: false, records: true, reasons: ["wrong_match"] },
  mark_resolved_externally: { label: "Resolved elsewhere", effect: "Closes the exception with a reference to where it was settled.", note: false, records: false, reasons: ["journal_entry", "settled_with_provider", "written_off"] },
  expected_later: { label: "Expected later", effect: "Hides the exception until the date you give. It comes back if it is still there.", note: false, records: false, reasons: ["payout_in_transit", "provider_delay", "bank_holiday"] },
  dismiss_false_positive: { label: "Not a problem", effect: "Closes the exception, and keeps the same finding from opening another for as long as you say.", note: true, records: false, reasons: ["known_behaviour", "test_transaction", "outside_scope"] },
};
export const kindLabel = (k: string): string => KINDS[k]?.label ?? plain(k);

const MATCHABLE = ["manual_match", "expected_later", "mark_resolved_externally", "dismiss_false_positive"];
/** The decisions that make sense for a type of exception, the likeliest first. */
export function kindsFor(type: string, finding: string | null = null): string[] {
  switch (type) {
    case "proposed_match":
      return ["confirm_proposed_match", "unmatch", "dismiss_false_positive"];
    case "amount_variance":
      return ["accept_variance", "unmatch", "mark_resolved_externally", "dismiss_false_positive"];
    case "unmatched_order":
    case "unmatched_capture":
      // Something nearly fitted: most often the same payment for another amount.
      return [...(finding === "candidates_rejected" ? ["accept_variance", "manual_match"] : ["manual_match", "accept_variance"]), "expected_later", "mark_resolved_externally", "dismiss_false_positive"];
    case "payout_without_deposit":
    case "deposit_without_payout":
      return MATCHABLE;
    case "record_revised":
      return ["unmatch", "mark_resolved_externally", "dismiss_false_positive"];
    default:
      return ["expected_later", "mark_resolved_externally", "dismiss_false_positive"];
  }
}

export const ROLES: Record<string, string> = {
  viewer: "Reads reconciliation and exceptions",
  reconciler: "Works on exceptions and proposes decisions",
  rule_author: "Writes and activates matching rules",
  approver: "Approves other people's decisions",
  integrator: "Manages accounts, imports and API keys",
  order_manager: "Cancels orders, runs returns and asks for refunds",
  fulfilment_operator: "Packs and ships, and receives returned goods",
  inventory_manager: "Receives and adjusts stock, and returned goods",
  merchandiser: "Manages the catalog, prices and promotions",
  support_agent: "Answers shoppers and asks for refunds and returns",
  support_lead: "Runs the support queue: macros, teams, merging tickets",
  admin: "Everything, including people and roles",
};

export const failure = lookup({
  effect_not_observed: "It was undone: the next run still showed the problem.",
  deadline_passed: "It was undone: no run confirmed it in time.",
  directive_refused: "Reconciliation refused it, so nothing changed.",
});

/** What a record of a kind can belong with. */
export const COUNTERPART: Record<string, string> = { order: "provider_transaction", order_tender: "provider_transaction", provider_transaction: "order", payout: "bank_statement_line", bank_statement_line: "payout" };

// ---------------------------------------------------------------------------- orders

export const orderStatus = lookup({ placed: "Placed", cancellation_pending: "Being cancelled", cancelled: "Cancelled", completed: "Completed" });
export const ORDER_STATUSES = ["placed", "cancellation_pending", "cancelled", "completed"];
export const paymentStatus = lookup({ pending: "Not paid yet", authorised: "Payment held", partially_captured: "Partly paid", captured: "Paid", partially_refunded: "Partly refunded", refunded: "Refunded", voided: "Payment released" });
export const fulfilmentStatus = lookup({ unfulfilled: "Not shipped", partially_fulfilled: "Partly shipped", fulfilled: "Shipped", returned_partially: "Partly returned", returned: "Returned" });
export const tenderKind = lookup({ provider: "Card or wallet", stored_value: "Gift card or store credit" });
export const refundSource = lookup({ return: "For a return", cancellation: "For the cancellation", support: "Refund", goodwill: "Goodwill", exception: "From reconciliation" });
export const refundStatus = lookup({ pending_approval: "Waiting for approval", approved: "Approved", rejected: "Rejected", processing: "On its way", succeeded: "Refunded", failed: "Did not go through" });
export const returnStatus = lookup({ requested: "Asked for", approved: "Approved, waiting for the goods", in_transit: "On its way back", received: "Arrived, to be inspected", inspected: "Inspected, to be settled", settling: "Being settled", closed: "Closed", rejected: "Refused" });
export const returnMethod = lookup({ ship_back: "Sent back by courier", drop_off: "Brought back by hand" });
export const resolution = lookup({ refund: "Refund", store_credit: "Store credit", exchange: "Exchange" });
/** Why, as a code that may travel in events. The first is the likeliest. */
export const reasonCode = lookup({ customer_request: "The customer asked", customer_changed_mind: "The customer changed their mind", arrived_damaged: "It arrived damaged", wrong_item: "The wrong item came", not_as_described: "It is not as described", late_delivery: "It came late, or not at all", fraud_suspected: "We suspect fraud", out_of_stock: "We cannot deliver it" });
export const CANCEL_REASONS = ["customer_request", "out_of_stock", "fraud_suspected"];
export const REFUND_REASONS = ["arrived_damaged", "wrong_item", "not_as_described", "late_delivery", "customer_request"];
export const RETURN_REASONS = ["customer_changed_mind", "arrived_damaged", "wrong_item", "not_as_described"];
export const orderEvent = lookup({
  placed: "Order placed",
  shipped: "Parcel shipped",
  completed: "Order completed",
  cancelled: "Order cancelled",
  contact_viewed: "Looked at who ordered",
  cancellation_requested: "Cancellation asked for",
  cancellation_refused: "Cancellation refused: something had shipped",
  capture_failed: "A parcel's payment did not go through",
  capture_retried: "Asked for a parcel's payment again",
  refund_requested: "Refund asked for",
  refund_approved: "Refund approved",
  refund_rejected: "Refund rejected",
  refund_retried: "Refund tried again",
  refund_completed: "Refund done",
  refund_failed: "Refund did not go through",
  return_requested: "Return asked for",
  return_approved: "Return approved",
  return_rejected: "Return refused",
  return_received: "Returned goods arrived",
  return_inspected: "Returned goods inspected",
  return_settling: "Return being settled",
  return_closed: "Return closed",
  restock_failed: "Returned goods could not go back into stock",
});

// ---------------------------------------------------------------------------- support

export const ticketStatus = lookup({ new: "New", open: "Open", pending: "Waiting for the customer", on_hold: "On hold", solved: "Solved", closed: "Closed", merged: "Merged" });
export const TICKET_STATUSES = ["new", "open", "pending", "on_hold", "solved", "closed", "merged"];
/** Where a person may put a ticket. */
export const SETTABLE = ["open", "pending", "on_hold", "solved"];
export const PRIORITIES = ["urgent", "high", "normal", "low"];
export const channel = lookup({ web_form: "From the shop", phone: "By phone", api: "From another system" });
export const metric = lookup({ first_response: "First answer", next_response: "Next answer", resolution: "Solved" });
export const actionKind = lookup({ refund: "Refund", return: "Return", cancel: "Cancellation" });
export const actionStatus = lookup({ requested: "Sent to orders", pending_approval: "Waiting for approval", processing: "Under way", done: "Done", failed: "Did not go through", rejected: "Rejected", refused: "Refused" });
export const delivery = lookup({ queued: "To be sent", simulated: "Recorded, not sent: this installation has no mail provider for support", sent: "Sent", skipped: "Shown in the customer's account only", failed: "Not delivered" });
export const linkKind = lookup({ order: "Order", payment_intent: "Payment", order_refund: "Refund", return: "Return", shipment: "Parcel", exception: "Exception" });
export const ticketEvent = lookup({
  created: "Ticket opened",
  message_received: "The customer wrote",
  replied: "Answered",
  note_added: "Note added",
  status_changed: "Status changed",
  assigned: "Assigned",
  triaged: "Priority, tags or language changed",
  linked: "Record linked",
  unlinked: "Link removed",
  order_not_linked: "The order named is not known to be the customer's, so it was not linked",
  requester_viewed: "Looked at who asked",
  macro_applied: "Macro used",
  action_requested: "Asked orders for something",
  action_updated: "Orders answered",
  sla_warning: "A time limit is close",
  sla_breached: "A time limit passed",
  merged: "Merged into another ticket",
  merged_in: "Another ticket was merged into this one",
  csat_received: "The customer rated the help",
  reply_from_other_sender: "Seems to answer another ticket, but from another address: make sure who this is",
  reply_not_delivered: "A reply was not delivered",
  reply_never_confirmed: "Nobody knows whether a reply arrived",
});

// ---------------------------------------------------------------------------- what is sold

export const productStatus = lookup({ draft: "Draft", scheduled: "Goes on sale later", published: "On sale", archived: "Withdrawn" });
export const PRODUCT_STATUSES = ["published", "scheduled", "draft", "archived"];
/** The attributes the shop shows under these names; any other one it shows under its own. */
export const ATTRIBUTES: Record<string, string> = { material: "Material", made_in: "Made in", care: "Care", size: "Size", brand: "Brand" };
export const versionStatus = lookup({ draft: "Draft", published: "Published", retired: "Replaced" });
export const locationKind = lookup({ warehouse: "Warehouse", store: "Shop" });
export const movement = lookup({
  receive: "Received",
  adjust: "Corrected",
  reserve: "Held for an order",
  release: "No longer held",
  expire: "No longer held: the shopper did not finish",
  ship: "Shipped",
  return_restock: "Returned goods, back on the shelf",
  transfer_out: "Moved to another place",
  transfer_in: "Came from another place",
});

export const stacking = lookup({ stackable: "Together with other promotions", best_of: "Only the best of its kind", exclusive: "Never with another promotion" });
