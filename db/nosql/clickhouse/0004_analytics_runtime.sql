-- ClickHouse analytics, part 4: what the analytics service needs to run (services/analytics). Same rules as
-- parts 1 and 2: every table is rebuilt by replaying the topics.
--
-- Two states cannot be kept by "highest version wins" on one event alone: an exception's events carry no
-- version, and a ticket's breach and score arrive in events of their own. Their events are kept here, one row
-- each, and the projector recomputes the state row from all of them. The state's `version` is then the number
-- of distinct events it was computed from, so a row computed from more events always wins, in any order.

CREATE TABLE exception_events (
  tenant_id      UUID,
  merchant_id    UUID,
  exception_id   UUID,
  event_id       UUID,
  occurred_at    DateTime64(6, 'UTC'),
  change         LowCardinality(String),         -- opened / occurred / reopened / resolved / dismissed
  kind           LowCardinality(String),         -- set by opened
  amount_minor   Nullable(Int64),                -- set by opened, occurred and reopened
  currency       LowCardinality(String)
) ENGINE = ReplacingMergeTree
ORDER BY (tenant_id, merchant_id, exception_id, event_id);

CREATE TABLE support_ticket_events (
  tenant_id           UUID,
  merchant_id         UUID,
  ticket_id           UUID,
  event_id            UUID,
  ticket_version      UInt64,
  created_at          DateTime64(3, 'UTC'),
  channel             LowCardinality(String),
  priority            LowCardinality(String),
  status              LowCardinality(String),
  first_responded_at  Nullable(DateTime64(3, 'UTC')),
  solved_at           Nullable(DateTime64(3, 'UTC')),
  breached            UInt8,                     -- 1 for an SLA breach event
  csat                Nullable(UInt8)            -- set by a satisfaction score event
) ENGINE = ReplacingMergeTree
ORDER BY (tenant_id, merchant_id, ticket_id, event_id);

-- One row per completed live run, from recon.runs.v1. run_stats and record_reconciliation_state need facts
-- the event does not carry (partitions, duration, the results file), so they stay empty until it does.
CREATE TABLE recon_run_state (
  tenant_id              UUID,
  merchant_id            UUID,
  scope_id               UUID,
  run_id                 UUID,
  as_of                  DateTime64(3, 'UTC'),
  completed_at           DateTime64(3, 'UTC'),
  items                  UInt64,
  matched                UInt64,
  matched_with_variance  UInt64,
  proposed               UInt64,
  unmatched              UInt64,
  duplicate              UInt64,
  excluded               UInt64,
  findings               UInt64
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(completed_at)
ORDER BY (tenant_id, merchant_id, scope_id, completed_at, run_id);

-- The tenancy replica, from platform.tenancy.v1: every version of a merchant's time zone, because an order
-- belongs to the business day of the zone in force when it was placed (M7.2), and who may read what.
CREATE TABLE merchant_zones (
  tenant_id     UUID,
  merchant_id   UUID,
  version       UInt64,
  effective_at  DateTime64(3, 'UTC'),
  timezone      LowCardinality(String),
  recorded_at   DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(recorded_at)
ORDER BY (tenant_id, merchant_id, version);

CREATE TABLE role_bindings (
  tenant_id       UUID,
  binding_id      UUID,
  principal_type  LowCardinality(String),
  principal_id    UUID,
  role            LowCardinality(String),
  merchant_id     Nullable(UUID),                -- NULL: every merchant of the tenant
  revoked         UInt8,
  version         UInt64
) ENGINE = ReplacingMergeTree(version)
ORDER BY (tenant_id, binding_id);

-- Records that could not be projected, with their bytes, so nothing is dropped: they are tried again when the
-- service starts, and those waiting for a merchant every minute. version 1 is parked, 2 is projected after all.
-- A record too broken to name its tenant is parked under the nil UUID.
CREATE TABLE projector_parked (
  topic         LowCardinality(String),
  partition_no  Int32,
  record_offset Int64,
  tenant_id     UUID,
  merchant_id   UUID,
  event_id      String,
  event_type    LowCardinality(String),
  reason        LowCardinality(String),
  value         String,
  parked_at     DateTime64(3, 'UTC'),
  version       UInt8
) ENGINE = ReplacingMergeTree(version)
ORDER BY (topic, partition_no, record_offset);

-- How far the projector is: figures are complete up to as_of, which is the moment it last saw the end of the
-- partition, or else the time of the last record it applied. This is the "as of" on every report.
CREATE TABLE projector_progress (
  topic         LowCardinality(String),
  partition_no  Int32,
  next_offset   Int64,
  end_offset    Int64,
  as_of         DateTime64(3, 'UTC'),
  updated_at    DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (topic, partition_no);

-- The query API reads what its reports need. Of a parked record it may see where and why, never the bytes.
GRANT SELECT ON recon_run_state TO analytics_api;
GRANT SELECT ON merchant_zones TO analytics_api;
GRANT SELECT ON role_bindings TO analytics_api;
GRANT SELECT ON projector_progress TO analytics_api;
GRANT SELECT(topic, partition_no, record_offset, tenant_id, merchant_id, event_id, event_type, reason, parked_at, version)
  ON projector_parked TO analytics_api;
CREATE ROW POLICY tenant_only ON recon_run_state, merchant_zones, role_bindings, projector_parked
  USING tenant_id = toUUID(getSetting('SQL_tenant_id')) TO analytics_api;

-- The projector writes every tenant's rows and may empty the tables for a rebuild. It cannot change the
-- schema, and it gets a row policy of its own so that the tenant policies can never hide rows from it.
CREATE ROLE analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON orders_state TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON funnel_events TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON stock_movement_fact TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON support_ticket_events TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON support_ticket_state TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON exception_events TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON exceptions_state TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON recon_run_state TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON merchant_zones TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON role_bindings TO analytics_projector;
-- A rebuild deletes the resolved ones only: the topics may no longer hold what is still parked.
-- (ALTER UPDATE on _row_exists is what a lightweight DELETE asks for.)
GRANT SELECT, INSERT, ALTER DELETE, ALTER UPDATE(_row_exists) ON projector_parked TO analytics_projector;
GRANT SELECT, INSERT, TRUNCATE ON projector_progress TO analytics_projector;
CREATE ROW POLICY projector_all ON orders_state, funnel_events, stock_movement_fact, support_ticket_state,
  exceptions_state, recon_run_state, merchant_zones, role_bindings, projector_parked
  USING 1 TO analytics_projector;
