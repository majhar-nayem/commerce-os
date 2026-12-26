// The API's answers as the console reads them. Every amount in minor units is a string here, whatever
// it was on the wire (api.ts).

export interface Money {
  amount_minor: string;
  currency: string;
}

export interface Me {
  principal: { type: "user" | "api_key"; id: string; email: string | null; display_name: string | null };
  tenant: { id: string; slug: string; name: string };
  roles: { role: string; merchant_id: string | null }[];
}

export interface Merchant {
  id: string;
  name: string;
  timezone: string;
  reporting_currency: string;
  approval_threshold_minor: string;
  review_variance_threshold_minor: string;
  status: string;
  version: number;
}

export interface Member {
  id: string;
  display_name: string;
  roles: string[];
}

export interface Account {
  id: string;
  merchant_id: string;
  provider: string;
  account_kind: "psp" | "wallet" | "bank" | "order_source";
  external_account_id: string;
  display_name: string;
  currency: string | null;
  settlement_tz: string | null;
  status: string;
  version: number;
}

export interface Subject {
  kind: string;
  id: string;
  account_id: string;
  external_id: string;
  group_id?: string;
  revision?: number;
  related?: true;
}

export interface Exception {
  id: string;
  merchant_id: string;
  scope_id: string;
  type: string;
  severity: "low" | "medium" | "high" | "critical";
  status: string;
  amount: Money;
  subjects: Subject[];
  finding_kind: string | null;
  finding_reason: string | null;
  age_days: number;
  occurrence_count: number;
  last_run_id: string;
  first_seen_at: string;
  last_seen_at: string;
  assignee_user_id: string | null;
  snoozed_until: string | null;
  current_resolution_id: string | null;
  closed_reason: string | null;
  closed_at: string | null;
  opened_at: string;
  version: number;
}

export interface Transition {
  seq: string | number;
  from_status: string | null;
  to_status: string;
  actor: string;
  cause: string;
  occurred_at: string;
}

export interface Resolution {
  id: string;
  kind: string;
  status: string;
  reason_code: string;
  note: string | null;
  evidence: { kind: string; id: string }[];
  parameters: { record_ids?: string[]; external_reference?: string; until?: string; suppress_days?: number };
  proposed_by: string;
  suggested_by: string | null;
  requires_approval: boolean;
  approved_by: string | null;
  rejected_by: string | null;
  failure_code: string | null;
  created_at: string;
  version: number;
  transitions: Transition[];
}

export interface ExceptionDetail {
  exception: Exception;
  occurrences: { run_id: string; amount: Money; age_days: number; observed_at: string }[];
  comments: { id: string; author_id: string; body: string; created_at: string }[];
  resolutions: Resolution[];
}

export interface Scope {
  id: string;
  merchant_id: string;
  name: string;
  version: number;
  account_ids: string[];
  head_run_id: string | null;
  active_rule_set_version_id: string | null;
  status: string;
}

export interface Run {
  id: string;
  scope_id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "superseded";
  rule_set_version_id: string;
  engine_version: string;
  as_of: string;
  input_snapshots: number;
  result_hash?: string;
  counts?: { Items: number; Matched: number; Variance: number; Proposed: number; Unmatched: number; Duplicate: number; Excluded: number };
  requested_by: string;
  requested_at: string;
  completed_at: string | null;
  failure_code: string | null;
}

export interface Item {
  record_id: string;
  revision: number;
  kind: string;
  account_id: string;
  outcome: string;
  group_id?: string;
  amount_minor: string;
  currency: string;
  variance_minor: string;
  age_days: number;
  rule_key?: string;
}

export interface Candidate {
  record_id: string;
  rule_key: string;
  amount_gap_minor?: string;
  date_gap_hours: number;
  failed?: string;
}

export interface Explanation {
  rule_set_version_id: string;
  item: Item;
  group?: { id: string; cardinality: string; status: string; rule_key?: string; directive_id?: string; variance_minor: string; currency: string; member_count: number };
  trace?: {
    id: string;
    rule_key?: string;
    reason: string;
    detail: {
      counterparts?: string[];
      variance_minor?: string;
      tolerance_minor?: string;
      candidates?: Candidate[];
      note?: string;
      tender?: { captured_minor: string; captures_seen_minor: string; refunded_minor: string; refunds_seen_minor: string };
    };
  };
  counterpart_count: number;
  compared: Item[];
}

export interface Decomposition {
  payout_id: string;
  account_id: string;
  payout_amount_minor: string;
  currency: string;
  components: { component: string; amount_minor: string; record_count: number }[];
  components_sum_minor: string;
  residual_minor: string;
  bank_line_ids: string[] | null;
  status: "balanced" | "residual" | "awaiting_deposit";
  member_count: number;
}

export interface LedgerRecord {
  id: string;
  kind: string;
  account_id: string;
  external_id: string;
  identity: string;
  revision: number;
  currency: string;
  ingested_at: string;
  order?: { ordered_at: string; amount_minor: string; merchant_status: string; payment_reference?: string };
  provider_transaction?: {
    occurred_at: string;
    kind: string;
    amount_minor: string;
    fee_minor: string;
    net_minor: string;
    settlement_date?: string;
    payout_external_id?: string;
    order_reference?: string;
    payment_reference?: string;
    description?: string;
  };
  payout?: { initiated_at: string; amount_minor: string; status: string; arrival_date?: string; reported_member_count?: number };
  bank_statement_line?: { booked_date: string; amount_minor: string; value_date?: string; description: string; counterparty_name?: string; bank_reference?: string };
}

export interface RecordView {
  record: LedgerRecord;
  tender_id?: string;
  current_revision: number;
  revisions: { revision: number; record_id: string; ingested_at: string }[];
}

export interface User {
  id: string;
  email: string;
  display_name: string;
  status: "invited" | "active" | "disabled";
  last_login_at: string | null;
}

export interface Binding {
  id: string;
  principal_type: "user" | "api_key";
  principal_id: string;
  role: string;
  merchant_id: string | null;
  granted_at: string;
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface AuditEntry {
  seq: string;
  recorded_at: string;
  actor: { type: string; id: string };
  action: string;
  subject: { type: string; id: string };
  merchant_id: string | null;
  source_service: string;
  client_ip: string | null;
  details: Record<string, unknown>;
  hash: string;
}

// ---------------------------------------------------------------------------- orders

export interface OrderRow {
  id: string;
  order_number: string;
  currency: string;
  total_minor: string;
  order_status: string;
  payment_status: string;
  fulfilment_status: string;
  placed_at: string;
}

export interface OrderLine {
  line_no: number;
  sku: string;
  title: string;
  quantity: number;
  unit_price_minor: string;
  total_minor: string;
  fulfilled_qty: number;
  cancelled_qty: number;
  returned_qty: number;
}

export interface Tender {
  tender_index: number;
  kind: string;
  amount_minor: string;
  authorised_minor: string;
  captured_minor: string;
  refunded_minor: string;
  voided: boolean;
}

export interface Refund {
  id: string;
  order_id: string;
  source: string;
  return_id: string | null;
  destination: string;
  amount_minor: string;
  reason: string;
  requested_by: string;
  requires_approval: boolean;
  approved_by: string | null;
  status: string;
  created_at: string;
  allocations: { id: string; amount_minor: string; status: string; failure_code: string | null; outcome_unknown_at: string | null }[];
}

export interface OrderReturn {
  id: string;
  status: string;
  method: string;
  reason: string;
  resolution: string | null;
  rejection_reason: string | null;
  requested_by: string;
  requested_at: string;
  lines: { line_no: number; quantity: number; received_qty: number; restock: boolean | null }[];
}

export interface Capture {
  shipment_id: string;
  order_id: string;
  amount_minor: string;
  status: string;
  failure_code: string | null;
  outcome_unknown_at: string | null;
  created_at: string;
}

/** What a list over many orders says of each row's order. */
export interface OfOrder {
  order_number: string;
  currency: string;
}

export interface Happened {
  kind: string;
  actor: string;
  payload: Record<string, unknown>;
  occurred_at: string;
}

export interface Order extends OrderRow {
  merchant_id: string;
  customer_id: string | null;
  tax_inclusive: boolean;
  subtotal_minor: string;
  discount_minor: string;
  shipping_minor: string;
  tax_minor: string;
  fulfilment_method: string | null;
  lines: OrderLine[];
  tenders: Tender[];
  refundable_minor: string;
  returnable_until: string | null;
  cancellation: { status: string; reason_code: string | null; refusal_code: string | null; requested_at: string } | null;
  returns: OrderReturn[];
  refunds: Refund[];
  shipments: { shipment_id: string; recorded_at: string; lines: { line_no: number; quantity: number }[] }[];
  captures: Capture[];
  timeline: Happened[];
}

export type Contact = { erased: true } | { erased: false; contact: { email: string; name: string; phone?: string; address?: Record<string, string> } };

// ---------------------------------------------------------------------------- support

/** Numbers that can grow without end (number, version) arrive as text. */
export interface Ticket {
  id: string;
  number: string;
  merchant_id: string;
  channel: string;
  status: string;
  priority: string;
  subject: string;
  customer_id: string | null;
  has_email: boolean;
  assignee_user_id: string | null;
  team: string | null;
  tags: string[];
  language: string | null;
  merged_into_id: string | null;
  follow_up_of_id: string | null;
  created_at: string;
  updated_at: string;
  version: string;
}
export type TicketRow = Ticket & { due_at?: string | null };

export interface Message {
  id: string;
  direction: "inbound" | "outbound" | "internal_note";
  author_id: string | null;
  drafted_by: string | null;
  body: string;
  redactions: number;
  attachments: unknown[];
  superseded: boolean;
  sender_verified: boolean | null;
  auto_submitted: boolean;
  delivery: string | null;
  created_at: string;
}

export interface TicketAction {
  id: string;
  kind: string;
  goodwill: boolean;
  order_id: string;
  requested_by: string;
  status: string;
  reason_code: string | null;
  requested_at: string;
}

export interface TicketDetail extends Ticket {
  merged_ticket_ids: string[];
  follow_up_ids: string[];
  messages: Message[];
  truncated: boolean;
  links: { ticket_id: string; kind: string; ref_id: string }[];
  sla_clocks: { id: string; metric: string; status: string; due_at: string }[];
  actions: TicketAction[];
  csat: { score: number; comment: string | null; received_at: string } | null;
  timeline: Happened[];
}

export interface Step {
  step: string;
  source: string;
  ref_id: string | null;
  status: "ok" | "not_found" | "unavailable" | "not_connected";
  read_at: string;
  data: unknown;
}

export interface Evidence {
  steps: Step[];
  truncated: boolean;
  customer_orders: { order_id: string; order_number: string; order_status: string; placed_at: string }[];
}

/** An order as its owner shows it to support: a part that is not there is not known. */
export interface SeenOrder extends OrderRow {
  lines: OrderLine[];
  tenders: Tender[];
  refunds?: Pick<Refund, "id" | "source" | "amount_minor" | "status" | "allocations">[];
  returns?: Pick<OrderReturn, "id" | "status" | "lines">[];
}

export interface MacroAction {
  type: string;
  status?: string;
  priority?: string;
  tag?: string;
  user_id?: string;
}
export interface Macro {
  id: string;
  merchant_id: string | null;
  name: string;
  body_template: string;
  actions: MacroAction[];
  active: boolean;
}

export interface SupportSettings {
  business_hours: { id: string; name: string; timezone: string; /** Open from and to, in minutes since Monday 00:00. */ week: [number, number][]; holidays: string[] }[];
  sla_policies: { id: string; name: string; active: boolean; targets: { priority: string; channel: string; first_response_minutes: number; next_response_minutes: number; resolution_minutes: number }[] }[];
  routing_rules: { id: string; position: number; name: string; strategy: string; target_team: string | null; target_user_id: string | null; active: boolean }[];
  teams: { team: string; user_id: string; active: boolean }[];
  macros: Macro[];
  mailboxes: { id: string; name: string; address: string; active: boolean }[];
}

interface Text {
  text: string;
}
/** What ai answered: its words, and where the figures in them come from. */
export interface Assistance {
  id: string;
  drafted_by: string;
  status: "completed" | "refused" | "failed";
  failure_code?: string | null;
  missing_evidence: unknown[];
  older_messages_left_out: boolean;
  result?: {
    category?: string;
    priority?: string;
    reason?: Text;
    summary?: Text;
    open_questions?: Text[];
    body?: Text;
    check_before_sending?: Text[];
    citations: { claim_id: string; kind: string; field: string; shown: string }[];
  };
}

// ---------------------------------------------------------------------------- what is sold

export interface ProductRow {
  id: string;
  handle: string;
  title: string;
  status: string;
  version: number;
  updated_at: string;
}

export interface Variant {
  id: string;
  sku: string;
  option_values: string[];
  status: "active" | "archived";
  tax_class: string;
  weight_grams: number | null;
  barcode?: string;
}

export interface Product extends ProductRow {
  merchant_id: string;
  description: string;
  publish_at: string | null;
  attributes: Record<string, unknown>;
  options: string[];
  variants: Variant[];
  media: { id: string; object_key: string; content_type: string; alt_text: string }[];
  categories: Category[];
}

export interface Category {
  id: string;
  path: string;
  name: string;
}

export interface PriceList {
  id: string;
  name: string;
  currency: string;
  prices_include_tax: boolean;
  priority: number;
}

export interface InForce {
  id: string;
  status: "draft" | "published" | "retired";
  valid_from: string;
  valid_until: string | null;
}

export interface PriceListDetail extends PriceList {
  versions: (InForce & { price_count: number })[];
}

/** What a variant costs now in one list; without an amount it cannot be bought in that currency. */
export interface PriceRow {
  variant_id: string;
  product_id: string;
  sku: string;
  variant_status: string;
  amount_minor: string | null;
  compare_at_minor: string | null;
}

export interface CurrentPrices {
  price_list_id: string;
  currency: string;
  version: InForce | null;
  /** Prepared earlier: it begins as it was written, whatever is changed before. */
  upcoming: InForce | null;
  items: PriceRow[];
  next: string | null;
}

export interface PromotionRow {
  id: string;
  name: string;
  stacking_class: string;
  priority: number;
  total_usage_limit: number | null;
  per_customer_limit: number | null;
  used_count: number;
  /** It has no code, so every cart that fits gets it. */
  automatic: boolean;
}

/** As the list gives them: with what runs now. */
export type ListedPromotion = PromotionRow & { in_force: PromotionVersion | null };

export interface PromotionVersion extends InForce {
  kind: string;
  scope: string;
  /** A share of one, exact: "0.1" is 10%. */
  percent: string | null;
  amount_minor: string | null;
  currency: string | null;
  conditions: { eligibility?: Record<string, unknown>; applies_to?: { variant_ids: string[] }; buy_quantity?: number; get_quantity?: number };
}

export interface Promotion extends PromotionRow {
  versions: PromotionVersion[];
}

export interface PromotionCode {
  id: string;
  code: string;
  single_use: boolean;
  status: string;
}

export interface Location {
  id: string;
  code: string;
  name: string;
  kind: "warehouse" | "store";
  country: string;
  pickup_enabled: boolean;
  status: "active" | "inactive";
}

export interface StockItem {
  id: string;
  variant_id: string;
  product_id: string;
  sku: string;
  variant_status: string;
  location_id: string;
  on_hand: number;
  reserved: number;
  available: number;
  backorder_limit: number;
  low_stock_threshold: number | null;
  settings_version: number;
}

export interface Movement {
  id: string;
  kind: string;
  quantity: number;
  delta_on_hand: number;
  delta_reserved: number;
  on_hand_after: number;
  reserved_after: number;
  reference: string | null;
  reason: string | null;
  actor: string;
  recorded_at: string;
}
