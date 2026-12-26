-- catalog 0003: what the search index shows besides the catalog itself (CAT-1): prices and stock.
-- Spec: docs/spec/08-database-design.md §8.24.3, WF-21.
--
-- Pricing and inventory own these facts; the indexer keeps the part it needs, from their events, so that a
-- product's price range and in-stock flag can be computed at any moment: when a price window opens or
-- closes no event says so. Nothing is sold from these tables: checkout asks pricing and inventory.
-- No foreign keys: the topics are independent, and refusing a fact that arrives first would lose it.

-- Published versions of the price lists that are for everybody.
CREATE TABLE replica_price_list_versions (
  tenant_id      uuid        NOT NULL,
  id             uuid        NOT NULL,
  price_list_id  uuid        NOT NULL,
  merchant_id    uuid        NOT NULL,
  currency       char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  priority       int         NOT NULL,
  valid_from     timestamptz NOT NULL,
  valid_until    timestamptz CHECK (valid_until > valid_from),
  -- Retired by a newer version. The row stays, so that its own event delivered again does not revive it.
  superseded     boolean     NOT NULL DEFAULT false,
  -- The index has it. A started version without it, and any whose window is over, are the clock's work;
  -- the latter are deleted once the index has moved on.
  in_force       boolean     NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX replica_price_list_versions_live ON replica_price_list_versions (tenant_id, merchant_id, currency) WHERE NOT superseded;
-- The clock's work, across tenants: superseded rows are kept, so without these it would read ever more.
CREATE INDEX replica_price_list_versions_to_open ON replica_price_list_versions (valid_from) WHERE NOT superseded AND NOT in_force;
CREATE INDEX replica_price_list_versions_to_close ON replica_price_list_versions (valid_until) WHERE NOT superseded AND valid_until IS NOT NULL;

CREATE TABLE replica_prices (
  tenant_id     uuid   NOT NULL,
  version_id    uuid   NOT NULL,
  variant_id    uuid   NOT NULL,
  amount_minor  bigint NOT NULL CHECK (amount_minor >= 0),
  PRIMARY KEY (tenant_id, version_id, variant_id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES replica_price_list_versions (tenant_id, id)
);

-- One row per stock item (a variant at a location), at the highest version seen.
CREATE TABLE replica_stock_levels (
  tenant_id      uuid   NOT NULL,
  stock_item_id  uuid   NOT NULL,
  merchant_id    uuid   NOT NULL,
  variant_id     uuid   NOT NULL,
  available      bigint NOT NULL,
  version        bigint NOT NULL,
  PRIMARY KEY (tenant_id, stock_item_id)
);
CREATE INDEX replica_stock_levels_by_variant ON replica_stock_levels (tenant_id, variant_id);

-- The version a product's prices and stock are written to the index with. Taking the next one locks the
-- row, so whoever holds the higher version has read the newer facts.
CREATE TABLE product_fact_versions (
  tenant_id   uuid   NOT NULL,
  product_id  uuid   NOT NULL,
  version     bigint NOT NULL,
  PRIMARY KEY (tenant_id, product_id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id)
);

CALL enable_tenant_rls('replica_price_list_versions');
CALL enable_tenant_rls('replica_prices');
CALL enable_tenant_rls('replica_stock_levels');
CALL enable_tenant_rls('product_fact_versions');

GRANT SELECT, INSERT, UPDATE, DELETE ON replica_price_list_versions TO app_rw;
GRANT SELECT, INSERT, DELETE ON replica_prices TO app_rw;
GRANT SELECT, INSERT, UPDATE ON replica_stock_levels, product_fact_versions TO app_rw;

-- The clock's work list spans tenants; it reads the windows and nothing about the prices.
GRANT SELECT (tenant_id, id, valid_from, valid_until, superseded, in_force) ON replica_price_list_versions TO svc_maintenance;
