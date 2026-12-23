-- inventory runtime additions: what the running service relies on beyond 0001.
-- Spec: docs/spec/08-database-design.md §8.24.5 "Runtime additions".
--   * the catalog replica (which variants exist, for which merchant, and whether they are on sale);
--   * same-merchant rules the functions could otherwise only trust the caller for: a stock item sits
--     at one of its merchant's locations, and a reservation holds only its own merchant's stock;
--   * the expiry sweeper's narrow cross-tenant read;
--   * movement partitions without DDL rights, and the access paths the API pages by.

-- ---------------------------------------------------------------------------
-- Catalog replica (Part 05 §5.14.2), from catalog.products.v1. Every catalog event carries the whole
-- product at one version, so applying one is "keep the highest version": replays and reorderings
-- change nothing. A stock item may be created only for a variant this replica knows, of the same
-- merchant (checked by the service, which can say why; the replica is eventually consistent).
-- ---------------------------------------------------------------------------
CREATE TABLE catalog_products (
  tenant_id     uuid        NOT NULL,
  id            uuid        NOT NULL,
  merchant_id   uuid        NOT NULL,
  status        text        NOT NULL CHECK (status IN ('draft', 'scheduled', 'published', 'archived')),
  version       bigint      NOT NULL CHECK (version >= 1),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE catalog_variants (
  tenant_id     uuid    NOT NULL,
  id            uuid    NOT NULL,
  product_id    uuid    NOT NULL,
  merchant_id   uuid    NOT NULL,
  sku           text    NOT NULL,
  status        text    NOT NULL CHECK (status IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES catalog_products (tenant_id, id)
);
CREATE INDEX catalog_variants_by_product ON catalog_variants (tenant_id, product_id);

-- A variant belongs to one product and one merchant for good (INV-CAT-4 in catalog).
CREATE TRIGGER catalog_variants_identity BEFORE UPDATE ON catalog_variants
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('product_id', 'merchant_id');
CREATE TRIGGER catalog_products_identity BEFORE UPDATE ON catalog_products
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id');

CALL enable_tenant_rls('catalog_products');
CALL enable_tenant_rls('catalog_variants');
GRANT SELECT, INSERT, UPDATE ON catalog_products, catalog_variants TO app_rw;

-- ---------------------------------------------------------------------------
-- A stock item sits at one of its own merchant's locations, and a location's merchant never changes.
-- ---------------------------------------------------------------------------
CREATE FUNCTION stock_item_location_same_merchant() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM stock_locations l
                  WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.location_id AND l.merchant_id = NEW.merchant_id) THEN
    RAISE EXCEPTION 'location % does not belong to merchant %', NEW.location_id, NEW.merchant_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_items_location_same_merchant BEFORE INSERT ON stock_items
  FOR EACH ROW EXECUTE FUNCTION stock_item_location_same_merchant();
CREATE TRIGGER stock_locations_merchant_immutable BEFORE UPDATE ON stock_locations
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'code');

-- ---------------------------------------------------------------------------
-- A reservation holds only its own merchant's stock. inventory_reserve takes the merchant and the lines
-- from the caller; without this, a checkout for one merchant could hold another merchant's stock in the
-- same tenant. Raised before the line's reserve movement, so the reservation rolls back whole.
-- ---------------------------------------------------------------------------
CREATE FUNCTION reservation_line_same_merchant() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM reservations r JOIN stock_items s
                   ON s.tenant_id = r.tenant_id AND s.merchant_id = r.merchant_id
                  WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.reservation_id AND s.id = NEW.stock_item_id) THEN
    RAISE EXCEPTION 'stock item % does not belong to the merchant of reservation %', NEW.stock_item_id, NEW.reservation_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reservation_lines_same_merchant BEFORE INSERT ON reservation_lines
  FOR EACH ROW EXECUTE FUNCTION reservation_line_same_merchant();

-- ---------------------------------------------------------------------------
-- Expiry sweeper: svc_maintenance (BYPASSRLS) finds held reservations past their expiry across tenants,
-- then the service expires each one as app_rw inside its tenant through inventory_release. It reads
-- these columns and nothing else; reservations_expiring (0001) serves the lookup.
-- ---------------------------------------------------------------------------
GRANT SELECT (tenant_id, id, status, expires_at) ON reservations TO svc_maintenance;

-- ---------------------------------------------------------------------------
-- Settings version. Every movement bumps stock_items.version (the ledger's order), so an optimistic
-- settings change checked against it would fail under ordinary checkout traffic. Settings changes
-- check this one instead; the CHECK constraints still judge the result against current quantities.
-- ---------------------------------------------------------------------------
ALTER TABLE stock_items ADD COLUMN settings_version bigint NOT NULL DEFAULT 1 CHECK (settings_version >= 1);

-- ---------------------------------------------------------------------------
-- Movement partitions. The service runs as app_rw, which has no DDL rights; this creates this month's
-- and the next two months' partitions, serialised so two instances starting together do not collide.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ensure_stock_movement_partitions() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER
-- public first and pg_temp last: ensure_monthly_partitions names partitions from parent::text, unqualified.
SET search_path = public, pg_temp
-- Creating a partition locks the parent; a short wait keeps a busy month roll from stalling movements.
SET lock_timeout = '500ms'
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('inventory.ensure_stock_movement_partitions', 0));
  RETURN ensure_monthly_partitions('stock_movements'::regclass, 'timestamptz',
                                   date_trunc('month', now() AT TIME ZONE 'UTC')::date, 3);
END $$;
REVOKE ALL ON FUNCTION ensure_stock_movement_partitions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_stock_movement_partitions() TO app_rw;
DO $$ BEGIN PERFORM ensure_stock_movement_partitions(); END $$;

-- ---------------------------------------------------------------------------
-- Access paths.
-- ---------------------------------------------------------------------------
-- The merchant's locations and stock items page by id; a variant's stock across locations is
-- stock_items_by_variant (0001).
CREATE INDEX stock_locations_by_merchant ON stock_locations (tenant_id, merchant_id, id);
CREATE INDEX stock_items_by_merchant ON stock_items (tenant_id, merchant_id, id);
-- Stock at one location, paged by id (and the location's side of the foreign key).
CREATE INDEX stock_items_by_location ON stock_items (tenant_id, location_id, id);
-- An item's ledger pages by id; 0001's by-item index is in time order and cannot stop early.
CREATE INDEX stock_movements_by_item_id ON stock_movements (tenant_id, stock_item_id, id);
-- A return's restock is applied once per reference: the service looks for an earlier one under the
-- stock item's row lock. 0001's by-item index would scan the item's whole history.
CREATE INDEX stock_movements_by_reference ON stock_movements (tenant_id, stock_item_id, kind, reference)
  WHERE reference IS NOT NULL;
