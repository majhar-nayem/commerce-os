-- ClickHouse analytics, part 3: tenant isolation (Part 08 §8.20). The analytics query API connects as a
-- user with the analytics_api role and sets SQL_tenant_id on every query; row policies then admit only
-- that tenant's rows. A query without the setting fails (getSetting raises), so a missing tenant is an
-- error, not a cross-tenant answer. The API also adds its own tenant filter: two layers, as with RLS.

CREATE ROLE analytics_api;
-- Read-only, table by table (GRANT names one table per statement).
GRANT SELECT ON record_reconciliation_state TO analytics_api;
GRANT SELECT ON payout_components_fact TO analytics_api;
GRANT SELECT ON payout_components_monthly TO analytics_api;
GRANT SELECT ON exceptions_state TO analytics_api;
GRANT SELECT ON run_stats TO analytics_api;
GRANT SELECT ON orders_state TO analytics_api;
GRANT SELECT ON funnel_events TO analytics_api;
GRANT SELECT ON support_ticket_state TO analytics_api;
GRANT SELECT ON stock_movement_fact TO analytics_api;
GRANT SELECT ON sales_daily TO analytics_api;

CREATE ROW POLICY tenant_only ON record_reconciliation_state, payout_components_fact, payout_components_monthly,
  exceptions_state, run_stats, orders_state, funnel_events, support_ticket_state, stock_movement_fact, sales_daily
  USING tenant_id = toUUID(getSetting('SQL_tenant_id')) TO analytics_api;
