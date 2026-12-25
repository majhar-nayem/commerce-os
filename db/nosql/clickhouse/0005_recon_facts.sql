-- ClickHouse analytics, part 5: what reconciliation found, from the facts file of each live run (the claim
-- check in RunCompleted). These two tables replace record_reconciliation_state, payout_components_fact and
-- its monthly roll-up, which nothing ever filled and which could not have been right: a payout is broken
-- down again by every run until it balances, so its row needs the run's order, and neither its date nor its
-- components are fixed enough to be part of its identity.

-- The latest verdict on each record. Two scopes may share an account and judge the same record by different
-- rules, so each has a verdict of its own and none replaces another's.
CREATE TABLE reconciliation_records (
  tenant_id       UUID,
  merchant_id     UUID,
  scope_id        UUID,
  record_key      String,                        -- the same for every revision and run
  kind            LowCardinality(String),        -- order / provider_transaction / payout / bank_statement_line
  account_id      UUID,
  occurred_at     Nullable(DateTime64(3, 'UTC')),
  booked_on       Nullable(Date32),              -- a bank line has a date of its own and no time
  outcome         LowCardinality(String),
  amount_minor    Int64,
  currency        LowCardinality(String),
  variance_minor  Int64,                         -- said once per match
  run_id          UUID,
  run_seq         UInt64,                        -- the run's as_of in microseconds: recon's
                                                 -- database sets it, and it only grows from run to run of a scope
  CONSTRAINT one_date CHECK isNull(occurred_at) != isNull(booked_on)
) ENGINE = ReplacingMergeTree(run_seq)
ORDER BY (tenant_id, merchant_id, scope_id, record_key);

-- The latest breakdown of each payout. One row holds all of it, so a component that a later run no longer
-- has cannot stay behind.
CREATE TABLE payout_state (
  tenant_id       UUID,
  merchant_id     UUID,
  scope_id        UUID,
  account_id      UUID,
  payout_id       String,                        -- as the provider names it
  payout_date     Date32,
  currency        LowCardinality(String),
  status          LowCardinality(String),        -- balanced / residual / awaiting_deposit, not_paid (it
                                                 -- failed or was canceled), excluded; else, when the
                                                 -- run did not break it down, the outcome of its record
  amount_minor    Int64,                         -- money paid out is positive
  components      Array(Tuple(component String, amount_minor Int64, records UInt32)),
  residual_minor  Int64,
  run_id          UUID,
  run_seq         UInt64,
  -- INV-R-2 once more: the parts and what they do not explain are the payout.
  CONSTRAINT payout_exact CHECK
    arraySum(c -> toInt128(c.2), components) + toInt128(residual_minor) = toInt128(amount_minor)
) ENGINE = ReplacingMergeTree(run_seq)
ORDER BY (tenant_id, merchant_id, scope_id, account_id, payout_id);

-- Which provider an account belongs to, from platform.tenancy.v1.
CREATE TABLE provider_accounts (
  tenant_id    UUID,
  account_id   UUID,
  merchant_id  UUID,
  provider     LowCardinality(String),
  version      UInt64
) ENGINE = ReplacingMergeTree(version)
ORDER BY (tenant_id, account_id);

GRANT SELECT ON reconciliation_records TO analytics_api;
GRANT SELECT ON payout_state TO analytics_api;
GRANT SELECT ON provider_accounts TO analytics_api;
CREATE ROW POLICY tenant_only ON reconciliation_records, payout_state, provider_accounts
  USING tenant_id = toUUID(getSetting('SQL_tenant_id')) TO analytics_api;
GRANT SELECT, INSERT, TRUNCATE ON reconciliation_records TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON payout_state TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON provider_accounts TO analytics_projector;
CREATE ROW POLICY projector_all ON reconciliation_records, payout_state, provider_accounts
  USING 1 TO analytics_projector;

DROP VIEW payout_components_monthly_refresh;
DROP ROW POLICY tenant_only ON payout_components_monthly, payout_components_fact, record_reconciliation_state;
DROP TABLE payout_components_monthly;
DROP TABLE payout_components_fact;
DROP TABLE record_reconciliation_state;
