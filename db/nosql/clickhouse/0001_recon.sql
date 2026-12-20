-- ClickHouse analytics, part 1: reconciliation (Part 08 §8.20). Fed by the analytics projector from events
-- and results files. Every table is rebuildable: truncate, then replay.
--
-- Events arrive at least once, so every fact table is a ReplacingMergeTree whose sorting key is the
-- event's identity: a redelivered event collapses into the row it duplicates. Rows collapse only within
-- one partition, so a row's partition column never changes between versions of it (a record's business
-- date, a payout's date). Readers use FINAL (or argMax) for exact answers.
--
-- Roll-ups are refreshable materialised views over FINAL, not insert-time views: an insert-time view sees
-- every redelivered or superseded row and can never take it back (tested in test_clickhouse.py).

CREATE TABLE record_reconciliation_state (
  tenant_id      UUID,
  scope_id       UUID,
  record_id      String,
  business_date  Date,
  run_seq        UInt64,
  verdict        LowCardinality(String),          -- matched / unmatched / variance / excluded
  amount_minor   Int64,
  currency       LowCardinality(String),
  age_days       UInt32
) ENGINE = ReplacingMergeTree(run_seq)
PARTITION BY toYYYYMM(business_date)
ORDER BY (tenant_id, scope_id, record_id);

CREATE TABLE payout_components_fact (
  tenant_id     UUID,
  merchant_id   UUID,
  payout_date   Date,
  provider      LowCardinality(String),
  payout_id     String,
  component     LowCardinality(String),          -- as Part 05 §5.6.2: capture / refund / fee / dispute / ... (no net: it would double-count)
  amount_minor  Int64,
  currency      LowCardinality(String),
  event_id      UUID
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(payout_date)
ORDER BY (tenant_id, merchant_id, payout_date, provider, payout_id, component);

CREATE TABLE payout_components_monthly (
  tenant_id     UUID,
  merchant_id   UUID,
  month         Date,
  provider      LowCardinality(String),
  component     LowCardinality(String),
  currency      LowCardinality(String),
  amount_minor  Int64,
  payouts       UInt64
) ENGINE = MergeTree
ORDER BY (tenant_id, merchant_id, month, provider, component, currency);

CREATE MATERIALIZED VIEW payout_components_monthly_refresh
REFRESH EVERY 5 MINUTE TO payout_components_monthly AS
SELECT tenant_id, merchant_id, toStartOfMonth(payout_date) AS month, provider, component, currency,
       sum(amount_minor) AS amount_minor, uniqExact(payout_id) AS payouts
FROM payout_components_fact FINAL
GROUP BY tenant_id, merchant_id, month, provider, component, currency;

CREATE TABLE exceptions_state (
  tenant_id      UUID,
  merchant_id    UUID,
  exception_id   UUID,
  opened_at      DateTime64(3, 'UTC'),
  kind           LowCardinality(String),
  status         LowCardinality(String),
  amount_minor   Int64,
  currency       LowCardinality(String),
  resolved_at    Nullable(DateTime64(3, 'UTC')),
  version        UInt64
) ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(opened_at)
ORDER BY (tenant_id, merchant_id, exception_id);

CREATE TABLE run_stats (
  tenant_id     UUID,
  scope_id      UUID,
  run_id        UUID,
  completed_at  DateTime64(3, 'UTC'),
  items         UInt64,
  partitions    UInt32,
  duration_ms   UInt64
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(completed_at)
ORDER BY (tenant_id, scope_id, completed_at, run_id);
