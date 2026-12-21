-- Built-in CSV profiles shipped with CommerceOS (tenant_id IS NULL). Spec: Part 08 §8.5, WF-06..08.
-- The definition format is documented in services/ingestion/README.md and validated by the service
-- (services/ingestion/internal/profile). Versions are immutable: a change to a built-in profile is a
-- new version row in a later migration, never an edit.
--
-- Forced RLS applies to the table owner too, so the owner needs its own INSERT policy for built-in
-- rows. Only svc_owner (migrations) may write tenant_id IS NULL; the runtime role cannot.
-- A version belongs to its profile's tenant. The plain FK on profile_id alone let a tenant add a
-- version row to another tenant's (or a built-in) profile: referential checks bypass RLS. With
-- MATCH SIMPLE, built-in versions (tenant_id NULL) are unaffected.
ALTER TABLE csv_profiles ADD CONSTRAINT csv_profiles_id_tenant UNIQUE (id, tenant_id);
ALTER TABLE csv_profile_versions ADD CONSTRAINT csv_profile_versions_profile_tenant
  FOREIGN KEY (profile_id, tenant_id) REFERENCES csv_profiles (id, tenant_id);

CREATE POLICY seed_builtin ON csv_profiles FOR INSERT TO svc_owner WITH CHECK (tenant_id IS NULL);
CREATE POLICY seed_builtin ON csv_profile_versions FOR INSERT TO svc_owner WITH CHECK (tenant_id IS NULL);

-- The definition hash is the SHA-256 of the definition's jsonb text, which Postgres normalises (key
-- order, whitespace). The service computes tenant profile hashes the same way, in SQL.
WITH builtin (id, name, provider, source_kind, definition) AS (
  VALUES
  ('00000000-0000-7000-8000-0000000c0001'::uuid, 'generic-orders', 'generic', 'orders', $j${
     "format": 1,
     "source_kind": "orders",
     "delimiter": ",",
     "decimal_mark": ".",
     "excess_precision": "reject",
     "timezone": "UTC",
     "datetime_format": "rfc3339",
     "date_format": "iso_date",
     "currency": {"column": "currency"},
     "columns": {"external_id": "order_id", "ordered_at": "ordered_at", "amount": "total",
                 "merchant_status": "status", "payment_reference": "payment_reference",
                 "customer_ref": "customer_reference"},
     "max_error_rate_bps": 100
   }$j$::jsonb),
  ('00000000-0000-7000-8000-0000000c0002'::uuid, 'generic-provider-transactions', 'generic', 'provider_transactions', $j${
     "format": 1,
     "source_kind": "provider_transactions",
     "delimiter": ",",
     "decimal_mark": ".",
     "excess_precision": "reject",
     "timezone": "UTC",
     "datetime_format": "rfc3339",
     "date_format": "iso_date",
     "currency": {"column": "currency"},
     "columns": {"external_id": "id", "occurred_at": "created_at", "kind": "type", "amount": "amount",
                 "fee": "fee", "net": "net", "settlement_date": "settlement_date",
                 "payout_external_id": "payout_id", "order_reference": "order_reference",
                 "payment_reference": "payment_reference", "description": "description"},
     "kind_map": {"capture": "capture", "refund": "refund", "refund_failure": "refund_failure", "fee": "fee",
                  "dispute": "dispute", "dispute_reversal": "dispute_reversal", "reserve_hold": "reserve_hold",
                  "reserve_release": "reserve_release", "payout_return": "payout_return",
                  "adjustment": "adjustment"},
     "max_error_rate_bps": 100
   }$j$::jsonb),
  ('00000000-0000-7000-8000-0000000c0003'::uuid, 'generic-payouts', 'generic', 'payouts', $j${
     "format": 1,
     "source_kind": "payouts",
     "delimiter": ",",
     "decimal_mark": ".",
     "excess_precision": "reject",
     "timezone": "UTC",
     "datetime_format": "rfc3339",
     "date_format": "iso_date",
     "currency": {"column": "currency"},
     "columns": {"external_id": "id", "initiated_at": "created_at", "amount": "amount", "status": "status",
                 "arrival_date": "arrival_date", "reported_member_count": "transaction_count"},
     "negate": ["amount"],
     "status_map": {"pending": "pending", "in_transit": "in_transit", "paid": "paid", "failed": "failed",
                    "canceled": "canceled"},
     "max_error_rate_bps": 100
   }$j$::jsonb),
  ('00000000-0000-7000-8000-0000000c0004'::uuid, 'generic-bank-statement', 'generic', 'bank_statement', $j${
     "format": 1,
     "source_kind": "bank_statement",
     "delimiter": ",",
     "decimal_mark": ".",
     "excess_precision": "reject",
     "timezone": "UTC",
     "datetime_format": "rfc3339",
     "date_format": "iso_date",
     "currency": {"column": "currency"},
     "columns": {"booked_date": "date", "amount": "amount", "value_date": "value_date",
                 "description": "description", "counterparty_name": "counterparty",
                 "bank_reference": "reference"},
     "max_error_rate_bps": 100
   }$j$::jsonb)
), profiles AS (
  INSERT INTO csv_profiles (id, tenant_id, name, provider, source_kind)
  SELECT id, NULL, name, provider, source_kind FROM builtin
  RETURNING id
)
INSERT INTO csv_profile_versions (profile_id, version, tenant_id, definition, definition_hash, created_by)
SELECT b.id, 1, NULL, b.definition, sha256(convert_to(b.definition::text, 'UTF8')), 'commerceos'
  FROM builtin b JOIN profiles p ON p.id = b.id;
