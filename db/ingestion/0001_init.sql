-- ingestion service: connectors, imports, canonical records, order tenders. Read-only towards providers (ADR-003).
-- Spec: docs/spec/08-database-design.md §8.5. Money rules: docs/spec/money-and-rounding.md.
-- Canonical record tables are APPEND-ONLY: a provider correction is a new revision row.
-- `record_keys` is the unpartitioned registry that enforces natural-key identity across partitions.

-- ---------------------------------------------------------------------------
-- CSV profiles (tenant_id NULL = built-in profile shipped with CommerceOS)
-- ---------------------------------------------------------------------------
CREATE TABLE csv_profiles (
  id           uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid,
  name         text        NOT NULL,
  provider     text        NOT NULL CHECK (provider ~ '^[a-z0-9_]{2,40}$'),
  source_kind  text        NOT NULL CHECK (source_kind IN ('orders', 'provider_transactions', 'payouts', 'bank_statement')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX csv_profiles_name ON csv_profiles (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), name);

CREATE TABLE csv_profile_versions (
  profile_id       uuid        NOT NULL REFERENCES csv_profiles (id),
  version          int         NOT NULL CHECK (version >= 1),
  tenant_id        uuid,
  definition       jsonb       NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  definition_hash  bytea       NOT NULL CHECK (octet_length(definition_hash) = 32),
  created_by       text        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (profile_id, version)
);

-- Built-in profiles are readable by every tenant; writes only to the tenant's own profiles.
ALTER TABLE csv_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE csv_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY read_own_or_builtin ON csv_profiles FOR SELECT
  USING (tenant_id IS NULL OR tenant_id = app_current_tenant());
CREATE POLICY write_own ON csv_profiles FOR INSERT
  WITH CHECK (tenant_id = app_current_tenant());
ALTER TABLE csv_profile_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE csv_profile_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY read_own_or_builtin ON csv_profile_versions FOR SELECT
  USING (tenant_id IS NULL OR tenant_id = app_current_tenant());
CREATE POLICY write_own ON csv_profile_versions FOR INSERT
  WITH CHECK (tenant_id = app_current_tenant());

-- ---------------------------------------------------------------------------
-- Connectors
-- ---------------------------------------------------------------------------
CREATE TABLE connectors (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id          uuid        NOT NULL,
  provider_account_id  uuid        NOT NULL,
  mode                 text        NOT NULL CHECK (mode IN ('api', 'file')),
  provider             text        NOT NULL,
  csv_profile_id       uuid        REFERENCES csv_profiles (id),
  credentials_ref      text,       -- secret-manager path; the secret itself never enters this DB
  status               text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'failing', 'disabled')),
  sync_cursor          jsonb,
  sync_watermark       timestamptz,
  last_sync_at         timestamptz,
  last_error_code      text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  version              bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id) REFERENCES replica_provider_accounts (tenant_id, id),
  CONSTRAINT api_connectors_have_credentials CHECK (mode <> 'api' OR credentials_ref IS NOT NULL),
  CONSTRAINT file_connectors_have_profile    CHECK (mode <> 'file' OR csv_profile_id IS NOT NULL)
);
CREATE INDEX connectors_due_for_sync ON connectors (last_sync_at) WHERE mode = 'api' AND status = 'active';

-- ---------------------------------------------------------------------------
-- Imports
-- ---------------------------------------------------------------------------
CREATE SEQUENCE import_commit_seq AS bigint;   -- global commit order: the input watermark for runs

CREATE TABLE imports (
  tenant_id               uuid        NOT NULL,
  id                      uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id             uuid        NOT NULL,
  provider_account_id     uuid        NOT NULL,
  connector_id            uuid,
  source                  text        NOT NULL CHECK (source IN ('file_upload', 'api_sync', 'webhook_batch')),
  source_kind             text        NOT NULL CHECK (source_kind IN ('orders', 'provider_transactions', 'payouts', 'bank_statement')),
  status                  text        NOT NULL DEFAULT 'received'
                                      CHECK (status IN ('received', 'parsing', 'validated', 'awaiting_confirmation',
                                                        'committed', 'failed', 'rejected_duplicate')),
  file_sha256             bytea       CHECK (octet_length(file_sha256) = 32),
  file_name               text,
  file_size_bytes         bigint      CHECK (file_size_bytes >= 0),
  raw_object_uri          text,
  csv_profile_id          uuid,
  csv_profile_version     int,
  record_schema_version   int         NOT NULL DEFAULT 1,
  rows_total              int         NOT NULL DEFAULT 0 CHECK (rows_total >= 0),
  records_created         int         NOT NULL DEFAULT 0 CHECK (records_created >= 0),
  records_unchanged       int         NOT NULL DEFAULT 0 CHECK (records_unchanged >= 0),
  records_revised         int         NOT NULL DEFAULT 0 CHECK (records_revised >= 0),
  error_count             int         NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  snapshot_hash           bytea       CHECK (octet_length(snapshot_hash) = 32),
  snapshot_uri            text,
  commit_seq              bigint      UNIQUE,
  failure_code            text,
  requested_by            text        NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  committed_at            timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id) REFERENCES replica_provider_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, connector_id) REFERENCES connectors (tenant_id, id),
  -- INV-I-3: every row is accounted for
  CONSTRAINT import_rows_accounted CHECK (
    status <> 'committed'
    OR rows_total = records_created + records_unchanged + records_revised + error_count),
  CONSTRAINT import_committed_complete CHECK (
    status <> 'committed'
    OR (snapshot_hash IS NOT NULL AND snapshot_uri IS NOT NULL AND commit_seq IS NOT NULL AND committed_at IS NOT NULL)),
  CONSTRAINT import_file_metadata CHECK (source <> 'file_upload' OR (file_sha256 IS NOT NULL AND csv_profile_id IS NOT NULL))
);
-- The same file for the same account and source kind is committed at most once.
CREATE UNIQUE INDEX imports_file_committed_once
  ON imports (tenant_id, provider_account_id, source_kind, file_sha256)
  WHERE status = 'committed' AND file_sha256 IS NOT NULL;
CREATE INDEX imports_by_merchant ON imports (tenant_id, merchant_id, created_at DESC);
CREATE INDEX imports_in_flight   ON imports (status, created_at) WHERE status IN ('received', 'parsing', 'validated');

CREATE TABLE import_errors (
  tenant_id     uuid  NOT NULL,
  import_id     uuid  NOT NULL,
  row_number    int   NOT NULL CHECK (row_number >= 1),
  reason_code   text  NOT NULL CHECK (reason_code ~ '^[a-z_]+$'),
  column_name   text,
  raw_row_hash  bytea NOT NULL CHECK (octet_length(raw_row_hash) = 32),   -- the raw row is kept only in the encrypted raw file
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, import_id, row_number),
  FOREIGN KEY (tenant_id, import_id) REFERENCES imports (tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- Natural-key registry (unpartitioned): identity and current revision of every record.
-- The ingest transaction locks the key row (INSERT ... ON CONFLICT DO UPDATE) and decides:
-- same content_hash → unchanged; different → new revision row in the record table.
-- ---------------------------------------------------------------------------
CREATE TABLE record_keys (
  tenant_id              uuid        NOT NULL,
  account_id             uuid        NOT NULL,
  record_kind            text        NOT NULL CHECK (record_kind IN ('order', 'provider_transaction', 'payout', 'bank_statement_line')),
  external_id            text        NOT NULL CHECK (length(external_id) BETWEEN 1 AND 255),
  identity               text        NOT NULL CHECK (identity IN ('provider', 'synthetic')),
  current_revision       int         NOT NULL CHECK (current_revision >= 1),
  current_record_id      uuid        NOT NULL,
  current_content_hash   bytea       NOT NULL CHECK (octet_length(current_content_hash) = 32),
  current_partition_key  timestamptz NOT NULL,   -- routes point lookups to the right partition
  first_import_id        uuid        NOT NULL,
  last_import_id         uuid        NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, account_id, record_kind, external_id)
);
CREATE UNIQUE INDEX record_keys_current_record ON record_keys (tenant_id, current_record_id);

-- ---------------------------------------------------------------------------
-- Canonical records
-- ---------------------------------------------------------------------------
CREATE TABLE provider_transactions (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  occurred_at          timestamptz NOT NULL,
  merchant_id          uuid        NOT NULL,
  provider_account_id  uuid        NOT NULL,
  external_id          text        NOT NULL,
  revision             int         NOT NULL CHECK (revision >= 1),
  kind                 text        NOT NULL CHECK (kind IN ('capture', 'refund', 'refund_failure', 'fee', 'dispute',
                                                             'dispute_reversal', 'reserve_hold', 'reserve_release',
                                                             'payout_return', 'adjustment')),
  amount_minor         bigint      NOT NULL,
  fee_minor            bigint      NOT NULL DEFAULT 0 CHECK (fee_minor <= 0),
  net_minor            bigint      NOT NULL,
  currency             char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  source_amount_minor  bigint,
  source_currency      char(3)     CHECK (source_currency ~ '^[A-Z]{3}$'),
  fx_rate              numeric(38, 18) CHECK (fx_rate > 0),
  fx_rate_base         char(3),
  fx_rate_quote        char(3),
  settlement_date      date,
  payout_external_id   text,
  order_reference      text,
  payment_reference    text,
  description          text,
  metadata             jsonb       NOT NULL DEFAULT '{}'::jsonb,
  content_hash         bytea       NOT NULL CHECK (octet_length(content_hash) = 32),
  import_id            uuid        NOT NULL,
  ingested_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id, occurred_at),
  UNIQUE (tenant_id, provider_account_id, external_id, revision, occurred_at),
  -- money rule M1.6
  CONSTRAINT ptx_net_is_gross_plus_fee CHECK (net_minor = amount_minor + fee_minor),
  -- money rule M1.5 (INV-I-4)
  CONSTRAINT ptx_sign_by_kind CHECK (CASE kind
      WHEN 'capture'          THEN amount_minor >= 0
      WHEN 'refund'           THEN amount_minor <= 0
      WHEN 'refund_failure'   THEN amount_minor >= 0
      WHEN 'fee'              THEN amount_minor <= 0 AND fee_minor = 0
      WHEN 'dispute'          THEN amount_minor <= 0
      WHEN 'dispute_reversal' THEN amount_minor >= 0
      WHEN 'reserve_hold'     THEN amount_minor <= 0
      WHEN 'reserve_release'  THEN amount_minor >= 0
      WHEN 'payout_return'    THEN amount_minor >= 0
      WHEN 'adjustment'       THEN true
    END),
  -- money rule M5.1: conversion evidence is all-or-nothing
  CONSTRAINT ptx_fx_complete CHECK (
    (source_amount_minor IS NULL AND source_currency IS NULL)
    OR (source_amount_minor IS NOT NULL AND source_currency IS NOT NULL AND source_currency <> currency)),
  CONSTRAINT ptx_fx_rate_direction CHECK ((fx_rate IS NULL) = (fx_rate_base IS NULL) AND (fx_rate IS NULL) = (fx_rate_quote IS NULL))
) PARTITION BY RANGE (occurred_at);
CREATE INDEX ptx_by_payout   ON provider_transactions (tenant_id, provider_account_id, payout_external_id) WHERE payout_external_id IS NOT NULL;
CREATE INDEX ptx_by_order    ON provider_transactions (tenant_id, merchant_id, order_reference)           WHERE order_reference IS NOT NULL;
CREATE INDEX ptx_by_account  ON provider_transactions (tenant_id, provider_account_id, occurred_at);
CREATE INDEX ptx_by_import   ON provider_transactions (tenant_id, import_id);

CREATE TABLE orders (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  ordered_at           timestamptz NOT NULL,
  merchant_id          uuid        NOT NULL,
  order_source_id      uuid        NOT NULL,      -- provider_account with account_kind = 'order_source'
  external_id          text        NOT NULL,
  revision             int         NOT NULL CHECK (revision >= 1),
  amount_minor         bigint      NOT NULL CHECK (amount_minor >= 0),
  currency             char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  merchant_status      text        NOT NULL,      -- the merchant's own status, kept verbatim
  payment_reference    text,                      -- e.g. the PSP payment-intent ID stored by the merchant
  customer_ref_hash    bytea       CHECK (octet_length(customer_ref_hash) = 32),  -- keyed hash; no raw PII
  metadata             jsonb       NOT NULL DEFAULT '{}'::jsonb,
  content_hash         bytea       NOT NULL CHECK (octet_length(content_hash) = 32),
  import_id            uuid        NOT NULL,
  ingested_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id, ordered_at),
  UNIQUE (tenant_id, order_source_id, external_id, revision, ordered_at)
) PARTITION BY RANGE (ordered_at);
CREATE INDEX orders_by_external    ON orders (tenant_id, merchant_id, external_id);
CREATE INDEX orders_by_payment_ref ON orders (tenant_id, merchant_id, payment_reference) WHERE payment_reference IS NOT NULL;

CREATE TABLE payouts (
  tenant_id                uuid        NOT NULL,
  id                       uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id              uuid        NOT NULL,
  provider_account_id      uuid        NOT NULL,
  external_id              text        NOT NULL,
  revision                 int         NOT NULL CHECK (revision >= 1),
  amount_minor             bigint      NOT NULL CHECK (amount_minor <= 0),   -- provider-account perspective (M1.4)
  currency                 char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status                   text        NOT NULL CHECK (status IN ('pending', 'in_transit', 'paid', 'failed', 'canceled')),
  initiated_at             timestamptz NOT NULL,
  arrival_date             date,
  destination_account_ref  text,
  reported_member_count    int         CHECK (reported_member_count >= 0),
  content_hash             bytea       NOT NULL CHECK (octet_length(content_hash) = 32),
  import_id                uuid        NOT NULL,
  ingested_at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, provider_account_id, external_id, revision)
);
CREATE INDEX payouts_by_arrival ON payouts (tenant_id, merchant_id, arrival_date);

CREATE TABLE bank_statement_lines (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  booked_date          date        NOT NULL,
  merchant_id          uuid        NOT NULL,
  bank_account_id      uuid        NOT NULL,
  external_id          text        NOT NULL,     -- bank reference, or synthetic hash (money rule M8.3)
  identity             text        NOT NULL CHECK (identity IN ('provider', 'synthetic')),
  revision             int         NOT NULL CHECK (revision >= 1),
  amount_minor         bigint      NOT NULL CHECK (amount_minor <> 0),
  currency             char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  value_date           date,
  description          text        NOT NULL DEFAULT '',
  counterparty_name    text,
  bank_reference       text,
  content_hash         bytea       NOT NULL CHECK (octet_length(content_hash) = 32),
  import_id            uuid        NOT NULL,
  ingested_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id, booked_date),
  UNIQUE (tenant_id, bank_account_id, external_id, revision, booked_date)
) PARTITION BY RANGE (booked_date);
CREATE INDEX bank_lines_by_account_date ON bank_statement_lines (tenant_id, bank_account_id, booked_date, amount_minor);

-- Canonical records are append-only.
CREATE TRIGGER provider_transactions_immutable BEFORE UPDATE ON provider_transactions
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('amount_minor', 'fee_minor', 'net_minor', 'currency', 'kind',
                                                      'external_id', 'revision', 'content_hash', 'occurred_at');
CREATE TRIGGER payouts_immutable BEFORE UPDATE ON payouts
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('amount_minor', 'currency', 'status', 'external_id', 'revision', 'content_hash');

-- ---------------------------------------------------------------------------
-- Order tenders: how a first-party order was paid (Part 05 §5.14.12).
-- Written by the built-in `commerceos` connector from orders.v1 / payments.v1. Imported (non-first-party)
-- orders have no tenders. Provider actions are no longer here: refunds moved to `payments` (ADR-003).
-- ---------------------------------------------------------------------------
CREATE TABLE order_tenders (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL,   -- the tender's identity across the order's revisions: the record recon
                                               -- matches (kind order_tender), derived on insert from the natural key
  order_id             uuid        NOT NULL,
  ordered_at           timestamptz NOT NULL,
  tender_index         smallint    NOT NULL CHECK (tender_index >= 1),
  tender_kind          text        NOT NULL CHECK (tender_kind IN ('provider', 'gift_card', 'store_credit')),
  provider_account_id  uuid,
  payment_intent_ref   text,        -- cos_payment_intent_id: the exact key the built-in match rule uses (claim D6)
  stored_value_ref     uuid,        -- the stored-value instrument for gift_card / store_credit
  amount_minor         bigint      NOT NULL CHECK (amount_minor > 0),
  -- What `orders` reports as captured and refunded on this tender so far. A later capture (S7) or refund arrives
  -- as a new order revision with new tender rows, so the built-in rule can match the sum of the captures to the
  -- captured part and the provider's refunds to the refunded part (§5.14.12).
  captured_minor       bigint      NOT NULL DEFAULT 0,
  refunded_minor       bigint      NOT NULL DEFAULT 0,
  currency             char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  PRIMARY KEY (tenant_id, order_id, ordered_at, tender_index),
  UNIQUE (tenant_id, id, order_id),             -- one row per tender per revision
  CONSTRAINT tender_captured_and_refunded CHECK (0 <= refunded_minor AND refunded_minor <= captured_minor
                                                 AND captured_minor <= amount_minor),
  CONSTRAINT stored_value_settled_at_placement CHECK (tender_kind = 'provider' OR captured_minor = amount_minor),
  FOREIGN KEY (tenant_id, order_id, ordered_at) REFERENCES orders (tenant_id, id, ordered_at),
  CONSTRAINT provider_tender_refs CHECK (
    (tender_kind = 'provider' AND provider_account_id IS NOT NULL AND payment_intent_ref IS NOT NULL AND stored_value_ref IS NULL)
    OR (tender_kind <> 'provider' AND provider_account_id IS NULL AND payment_intent_ref IS NULL AND stored_value_ref IS NOT NULL))
);
CREATE INDEX order_tenders_by_intent ON order_tenders (tenant_id, payment_intent_ref) WHERE payment_intent_ref IS NOT NULL;

-- Tenders of an order sum to the order amount, in the order currency (INV-O-1 as seen by reconciliation).
CREATE FUNCTION order_tenders_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  order_amount bigint;
  order_ccy    char(3);
  tender_sum   bigint;
  mixed        boolean;
BEGIN
  -- Serialise tender writers per order (write skew: two sessions each adding a full-amount tender to an
  -- order with none would each see only their own). A transaction-scoped advisory lock needs no UPDATE
  -- privilege on orders; the SUM below runs after it is granted and sees every committed tender.
  PERFORM pg_advisory_xact_lock(hashtextextended('order_tenders:' || NEW.tenant_id || ':' || NEW.order_id, 0));
  SELECT amount_minor, currency INTO order_amount, order_ccy
    FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id AND ordered_at = NEW.ordered_at;
  SELECT sum(amount_minor), bool_or(currency <> order_ccy) INTO tender_sum, mixed
    FROM order_tenders WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id AND ordered_at = NEW.ordered_at;
  IF mixed OR tender_sum <> order_amount THEN
    RAISE EXCEPTION 'tenders of order % sum to % %, order amount is % %', NEW.order_id, tender_sum, NEW.currency,
      order_amount, order_ccy USING ERRCODE = 'check_violation';
  END IF;
  -- A revision keeps every tender the order had: a dropped tender would hide its captures and refunds.
  IF EXISTS (
       SELECT 1 FROM order_tenders prev
        WHERE prev.tenant_id = NEW.tenant_id
          AND prev.order_id = (SELECT po.id FROM orders o JOIN orders po
                                 ON po.tenant_id = o.tenant_id AND po.order_source_id = o.order_source_id
                                AND po.external_id = o.external_id AND po.revision < o.revision
                                AND EXISTS (SELECT 1 FROM order_tenders t WHERE t.tenant_id = po.tenant_id
                                               AND t.order_id = po.id AND t.ordered_at = po.ordered_at)
                               WHERE o.tenant_id = NEW.tenant_id AND o.id = NEW.order_id AND o.ordered_at = NEW.ordered_at
                               ORDER BY po.revision DESC LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM order_tenders cur WHERE cur.tenant_id = NEW.tenant_id
                             AND cur.order_id = NEW.order_id AND cur.ordered_at = NEW.ordered_at
                             AND cur.tender_index = prev.tender_index)) THEN
    RAISE EXCEPTION 'a revision of order % drops a tender an earlier revision had', NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  -- ... and a revision arriving late has no tender that the next later revision lacks.
  IF EXISTS (
       SELECT 1 FROM order_tenders cur
        WHERE cur.tenant_id = NEW.tenant_id AND cur.order_id = NEW.order_id AND cur.ordered_at = NEW.ordered_at
          AND EXISTS (SELECT 1 FROM orders o JOIN orders po
                        ON po.tenant_id = o.tenant_id AND po.order_source_id = o.order_source_id
                       AND po.external_id = o.external_id AND po.revision > o.revision
                     WHERE o.tenant_id = NEW.tenant_id AND o.id = NEW.order_id AND o.ordered_at = NEW.ordered_at
                       AND po.id = (SELECT po2.id FROM orders po2
                                     WHERE po2.tenant_id = o.tenant_id AND po2.order_source_id = o.order_source_id
                                       AND po2.external_id = o.external_id AND po2.revision > o.revision
                                       AND EXISTS (SELECT 1 FROM order_tenders t WHERE t.tenant_id = po2.tenant_id
                                                      AND t.order_id = po2.id AND t.ordered_at = po2.ordered_at)
                                     ORDER BY po2.revision LIMIT 1)
                       AND NOT EXISTS (SELECT 1 FROM order_tenders nxt WHERE nxt.tenant_id = po.tenant_id
                                          AND nxt.order_id = po.id AND nxt.ordered_at = po.ordered_at
                                          AND nxt.tender_index = cur.tender_index))) THEN
    RAISE EXCEPTION 'a late revision of order % has a tender that a later revision dropped', NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER order_tenders_balance AFTER INSERT ON order_tenders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION order_tenders_balance();

-- A tender's identity is derived from the order's natural key and its index, so it is the same in every revision
-- and recon can follow it (RecordRef order_tender). Revisions of one order are serialised; a revision never has
-- less captured or refunded than an earlier one, nor more than a later one (revisions can arrive out of order),
-- and a tender keeps its kind and references: otherwise a stale revision would raise false unsettled_capture /
-- unsettled_refund exceptions, or hide a refund.
CREATE FUNCTION order_tenders_never_shrink() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o record;
  p record;
BEGIN
  SELECT order_source_id, external_id, revision INTO o
    FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id AND ordered_at = NEW.ordered_at;
  PERFORM pg_advisory_xact_lock(hashtextextended('order_tender_revisions:' || NEW.tenant_id || ':' || o.order_source_id
                                                 || ':' || o.external_id, 0));
  NEW.id := md5(NEW.tenant_id || ':' || o.order_source_id || ':' || o.external_id || ':' || NEW.tender_index)::uuid;
  SELECT max(t.captured_minor) FILTER (WHERE po.revision < o.revision) AS cap_before,
         max(t.refunded_minor) FILTER (WHERE po.revision < o.revision) AS ref_before,
         min(t.captured_minor) FILTER (WHERE po.revision > o.revision) AS cap_after,
         min(t.refunded_minor) FILTER (WHERE po.revision > o.revision) AS ref_after,
         bool_or(t.tender_kind <> NEW.tender_kind
                 OR t.payment_intent_ref IS DISTINCT FROM NEW.payment_intent_ref
                 OR t.stored_value_ref IS DISTINCT FROM NEW.stored_value_ref) AS changed
    INTO p
    FROM orders po
    JOIN order_tenders t ON t.tenant_id = po.tenant_id AND t.order_id = po.id AND t.ordered_at = po.ordered_at
   WHERE po.tenant_id = NEW.tenant_id AND po.order_source_id = o.order_source_id AND po.external_id = o.external_id
     AND po.revision <> o.revision AND t.tender_index = NEW.tender_index;
  IF NEW.captured_minor < p.cap_before OR NEW.refunded_minor < p.ref_before
     OR NEW.captured_minor > p.cap_after OR NEW.refunded_minor > p.ref_after OR p.changed THEN
    RAISE EXCEPTION 'tender % of order % (captured %, refunded %) goes back against another revision, or changed its references',
      NEW.tender_index, o.external_id, NEW.captured_minor, NEW.refunded_minor USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_tenders_never_shrink BEFORE INSERT ON order_tenders
  FOR EACH ROW EXECUTE FUNCTION order_tenders_never_shrink();

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('connectors');
CALL enable_tenant_rls('imports');
CALL enable_tenant_rls('import_errors');
CALL enable_tenant_rls('record_keys');
CALL enable_tenant_rls('provider_transactions');
CALL enable_tenant_rls('orders');
CALL enable_tenant_rls('payouts');
CALL enable_tenant_rls('bank_statement_lines');
CALL enable_tenant_rls('order_tenders');

GRANT SELECT, INSERT ON csv_profiles, csv_profile_versions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON connectors, imports, record_keys TO app_rw;
GRANT SELECT, INSERT ON import_errors, provider_transactions, orders, order_tenders, payouts, bank_statement_lines TO app_rw;
GRANT USAGE ON SEQUENCE import_commit_seq TO app_rw;
