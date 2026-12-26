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
