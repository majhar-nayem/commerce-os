-- ClickHouse analytics, part 2: commerce projections (Part 05 §5.14.11). Same rules as part 1: facts
-- collapse on their identity (ReplacingMergeTree), states keep the highest version, roll-ups are
-- refreshable views over FINAL, and everything is rebuildable from events (INV-AN-1).
-- Amounts are integer minor units and are never summed across currencies.

-- Latest state per order, from orders.v1 (placed, refunded, cancelled ...). placed_at never changes, so
-- every version of an order lands in the same partition and collapses.
CREATE TABLE orders_state (
  tenant_id        UUID,
  merchant_id      UUID,
  order_id         UUID,
  placed_at        DateTime64(3, 'UTC'),
  merchant_tz      LowCardinality(String),        -- the merchant's IANA time zone when the order was placed: the
                                                  -- projector copies it, and placed_date, from the first version
  placed_date      Date,                          -- business date of placed_at in merchant_tz (M7.2, M7.3)
  customer_id      Nullable(UUID),
  channel          LowCardinality(String),
  currency         LowCardinality(String),
  items            UInt32,
  subtotal_minor   Int64,
  discount_minor   Int64,
  shipping_minor   Int64,
  tax_minor        Int64,
  total_minor      Int64,
  refunded_minor   Int64,
  status           LowCardinality(String),
  version          UInt64,
  -- A per-row zone cannot be checked exactly (toDate needs a constant zone); every IANA offset is within a day of
  -- UTC, so this catches a missing or wrong date and the projector's tests check the exact one.
  CONSTRAINT placed_date_near_placed_at CHECK abs(toInt32(placed_date) - toInt32(toDate(placed_at))) <= 1
) ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(placed_at)
ORDER BY (tenant_id, merchant_id, order_id);

-- Checkout funnel steps, from checkout.v1. One row per event; redeliveries collapse on event_id.
CREATE TABLE funnel_events (
  tenant_id    UUID,
  merchant_id  UUID,
  session_id   String,
  step         Enum8('cart' = 1, 'checkout_started' = 2, 'payment_submitted' = 3, 'order_placed' = 4),
  occurred_at  DateTime64(3, 'UTC'),
  event_id     UUID
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (tenant_id, merchant_id, session_id, occurred_at, event_id);

-- Latest state per support ticket, from support.tickets.v1. Times only, no content.
CREATE TABLE support_ticket_state (
  tenant_id              UUID,
  merchant_id            UUID,
  ticket_id              UUID,
  created_at             DateTime64(3, 'UTC'),
  channel                LowCardinality(String),
  priority               LowCardinality(String),
  status                 LowCardinality(String),
  first_response_seconds Nullable(UInt32),
  resolution_seconds     Nullable(UInt32),
  sla_breached           UInt8,
  csat                   Nullable(UInt8),
  version                UInt64
) ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(created_at)
ORDER BY (tenant_id, merchant_id, ticket_id);

-- Stock movements, from inventory.stock.v1, for stock movement and stock-out analysis.
CREATE TABLE stock_movement_fact (
  tenant_id     UUID,
  merchant_id   UUID,
  variant_id    UUID,
  location_id   UUID,
  occurred_at   DateTime64(3, 'UTC'),
  movement_id   UUID,
  kind          LowCardinality(String),          -- receive / ship / adjust / return_restock / transfer_in / transfer_out
  quantity      Int32                            -- signed: + into stock, - out of it
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (tenant_id, merchant_id, variant_id, occurred_at, movement_id);

-- Daily sales per merchant and currency, rebuilt from the latest order states. A day is the merchant's
-- business day (M7.3): the projector stamps placed_date, since a UTC day would move late-evening orders.
CREATE TABLE sales_daily (
  tenant_id       UUID,
  merchant_id     UUID,
  day             Date,
  currency        LowCardinality(String),
  orders          UInt64,
  gross_minor     Int64,
  discount_minor  Int64,
  refunded_minor  Int64,
  net_minor       Int64
) ENGINE = MergeTree
ORDER BY (tenant_id, merchant_id, day, currency);

CREATE MATERIALIZED VIEW sales_daily_refresh
REFRESH EVERY 5 MINUTE TO sales_daily AS
-- Columns are qualified (o.) because an alias shadows a column of the same name in ClickHouse: unqualified,
-- sum(total_minor - refunded_minor) would read the aggregate alias refunded_minor, not the column.
SELECT o.tenant_id AS tenant_id, o.merchant_id AS merchant_id, o.placed_date AS day, o.currency AS currency,
       count() AS orders, sum(o.total_minor) AS gross_minor, sum(o.discount_minor) AS discount_minor,
       sum(o.refunded_minor) AS refunded_minor, sum(o.total_minor - o.refunded_minor) AS net_minor
FROM orders_state AS o FINAL
WHERE o.status != 'cancelled'
GROUP BY tenant_id, merchant_id, day, currency;
