-- pricing runtime additions: what the service needs beyond 0001's money rules.
-- Spec: docs/spec/08-database-design.md §8.24.4 "Runtime additions".

-- ---------------------------------------------------------------------------
-- Catalog replica (Part 05 §5.14.2). A quote must not trust the caller for a line's tax class or
-- weight, nor price a variant that is archived or a product that is not published. Pricing keeps
-- the facts it needs from catalog.products.v1: the highest product version seen wins, so events
-- may arrive in any order and any number of times.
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
  tax_class     text    NOT NULL CHECK (tax_class ~ '^[a-z_]{2,40}$'),
  weight_grams  int     CHECK (weight_grams >= 0),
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
-- What a quote cites must not change under it (INV-P-6). 0001 freezes versions and their rows; the
-- parents carry facts a quote also depends on: a list's currency and tax mode, a region's place, a
-- code's text and whether it is single-use. Names, priorities and a region's rounding stay
-- editable: a quote records the values it used in its inputs (M9.2), so re-pricing it does not
-- read them again.
-- ---------------------------------------------------------------------------
CREATE TRIGGER price_lists_identity BEFORE UPDATE ON price_lists
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'currency', 'prices_include_tax', 'customer_group_id');
CREATE TRIGGER tax_regions_identity BEFORE UPDATE ON tax_regions
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'country', 'subdivision');
CREATE TRIGGER shipping_zones_identity BEFORE UPDATE ON shipping_zones
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id');
CREATE TRIGGER promotion_codes_identity BEFORE UPDATE ON promotion_codes
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('promotion_id', 'merchant_id', 'code', 'single_use');

-- ---------------------------------------------------------------------------
-- A checkout holds a promotion at most once at a time, not once for good: a shopper who edits the
-- cart below a threshold and back above it gets the promotion back. Released rows stay as history.
-- ---------------------------------------------------------------------------
ALTER TABLE promotion_redemptions DROP CONSTRAINT promotion_redemptions_tenant_id_checkout_id_promotion_id_key;
CREATE UNIQUE INDEX promotion_redemptions_live_per_checkout ON promotion_redemptions (tenant_id, checkout_id, promotion_id)
  WHERE status IN ('reserved', 'redeemed');

-- ---------------------------------------------------------------------------
-- Replays never move money or usage. 0001's triggers apply their effect BEFORE INSERT, and a
-- BEFORE trigger runs before the unique check: an INSERT ... ON CONFLICT DO NOTHING that meets an
-- existing row would skip the row yet keep the effect (a replayed reservation counting twice, a
-- replayed credit doubling a balance). Both now take the parent's row lock first, so writers of
-- one promotion or account apply one at a time, and refuse a duplicate before any effect:
-- ON CONFLICT DO NOTHING turns into an error instead of silent double counting.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION promotion_usage_track() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  was_live boolean := TG_OP = 'UPDATE' AND OLD.status IN ('reserved', 'redeemed');
  is_live  boolean := NEW.status IN ('reserved', 'redeemed');
  delta    int     := (CASE WHEN is_live THEN 1 ELSE 0 END) - (CASE WHEN was_live THEN 1 ELSE 0 END);
  per_cust int;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'released' AND NEW.status <> 'released' THEN
    RAISE EXCEPTION 'a released redemption cannot be revived; reserve again' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'redeemed' AND NEW.status = 'reserved' THEN
    RAISE EXCEPTION 'a redeemed redemption cannot return to reserved' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM promotions WHERE tenant_id = NEW.tenant_id AND id = NEW.promotion_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'promotion % not visible in the current tenant context', NEW.promotion_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF is_live AND EXISTS (SELECT 1 FROM promotion_redemptions r
                WHERE r.tenant_id = NEW.tenant_id AND r.checkout_id = NEW.checkout_id AND r.promotion_id = NEW.promotion_id
                  AND r.status IN ('reserved', 'redeemed')) THEN
      RAISE EXCEPTION 'checkout % already holds promotion %', NEW.checkout_id, NEW.promotion_id
        USING ERRCODE = 'unique_violation', CONSTRAINT = 'promotion_redemptions_live_per_checkout';
    END IF;
  END IF;
  IF delta = 0 THEN
    RETURN NEW;
  END IF;
  UPDATE promotions SET used_count = used_count + delta
   WHERE tenant_id = NEW.tenant_id AND id = NEW.promotion_id
  RETURNING per_customer_limit INTO per_cust;
  IF NOT FOUND THEN     -- under RLS a missing or wrong tenant context hides the row; never skip the limit
    RAISE EXCEPTION 'promotion % not visible in the current tenant context', NEW.promotion_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF delta > 0 AND per_cust IS NOT NULL AND NEW.customer_id IS NOT NULL
     AND (SELECT count(*) FROM promotion_redemptions r
           WHERE r.tenant_id = NEW.tenant_id AND r.promotion_id = NEW.promotion_id
             AND r.customer_id = NEW.customer_id AND r.status IN ('reserved', 'redeemed')
             AND r.id <> NEW.id) >= per_cust THEN
    RAISE EXCEPTION 'customer % has reached the limit of promotion %', NEW.customer_id, NEW.promotion_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION stored_value_apply() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  d_bal  bigint := CASE NEW.kind WHEN 'issue' THEN NEW.amount_minor WHEN 'refund_credit' THEN NEW.amount_minor
                                 WHEN 'redeem' THEN -NEW.amount_minor WHEN 'expire' THEN -NEW.amount_minor
                                 WHEN 'adjust' THEN NEW.amount_minor ELSE 0 END;
  d_res  bigint := CASE NEW.kind WHEN 'reserve' THEN NEW.amount_minor WHEN 'release' THEN -NEW.amount_minor
                                 WHEN 'redeem' THEN -NEW.amount_minor ELSE 0 END;
  st     text;
BEGIN
  -- The account row lock first: concurrent entries on one instrument apply one at a time, and the
  -- duplicate check below sees every entry committed before it.
  PERFORM 1 FROM stored_value_accounts WHERE tenant_id = NEW.tenant_id AND id = NEW.account_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN     -- a missing account, or one hidden by a wrong tenant context
    RAISE EXCEPTION 'stored-value account % not visible in the current tenant context', NEW.account_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM stored_value_entries e
              WHERE e.tenant_id = NEW.tenant_id AND e.account_id = NEW.account_id AND e.source_kind = NEW.source_kind
                AND e.source_id = NEW.source_id AND e.kind = NEW.kind) THEN
    RAISE EXCEPTION 'account % already has a % entry from % %', NEW.account_id, NEW.kind, NEW.source_kind, NEW.source_id
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'stored_value_entry_per_source';
  END IF;
  -- An expired instrument takes no new holds, decided under the lock rather than on a stale read.
  IF NEW.kind = 'reserve' AND EXISTS (SELECT 1 FROM stored_value_accounts a WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.account_id
                                          AND a.expires_at IS NOT NULL AND a.expires_at <= now()) THEN
    RAISE EXCEPTION 'stored-value account % has expired', NEW.account_id USING ERRCODE = 'check_violation';
  END IF;
  -- The account's CHECK constraints reject any entry that would overdraw it.
  UPDATE stored_value_accounts
     SET balance_minor = balance_minor + d_bal, reserved_minor = reserved_minor + d_res
   WHERE tenant_id = NEW.tenant_id AND id = NEW.account_id
  RETURNING balance_minor, reserved_minor, status INTO NEW.balance_after, NEW.reserved_after, st;
  IF st <> 'active' AND NEW.kind IN ('issue', 'reserve', 'refund_credit') THEN
    RAISE EXCEPTION 'stored-value account % is %', NEW.account_id, st USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- A shopper's code is matched in any letter case. citext equality is not leakproof, so under forced
-- RLS it never reaches an index and every quote would scan all of a merchant's codes (a campaign may
-- hold 100,000 single-use codes); a generated text copy is probed instead.
ALTER TABLE promotion_codes ADD COLUMN code_key text NOT NULL GENERATED ALWAYS AS (lower(code::text)) STORED;
CREATE INDEX promotion_codes_by_key ON promotion_codes (tenant_id, merchant_id, code_key);

-- A tax rule version taxes shipping at one rate at most: two classes flagged for shipping would make
-- the shipping tax depend on which one the engine picked.
CREATE UNIQUE INDEX tax_rates_one_shipping_rate ON tax_rates (tenant_id, version_id) WHERE applies_to_shipping;

-- ---------------------------------------------------------------------------
-- Stored value
-- ---------------------------------------------------------------------------
-- One store-credit account per customer and currency, so concurrent credits (two refunds settling
-- at once) land on the same balance instead of each creating an account.
CREATE UNIQUE INDEX store_credit_per_customer ON stored_value_accounts (tenant_id, merchant_id, customer_id, currency)
  WHERE kind = 'store_credit';
-- A checkout's holds and the order's redemptions are found by their source.
CREATE INDEX stored_value_entries_by_source ON stored_value_entries (tenant_id, source_kind, source_id);
-- Store credit for an order or a refund is paid once in the whole tenant: a retry naming another
-- customer or currency (another account) is refused, not paid twice. Refund credits onto gift cards
-- are bounded per card by what the order redeemed from it, so one refund may credit several cards;
-- a support case may credit several customers.
CREATE UNIQUE INDEX stored_value_credit_once_per_source ON stored_value_entries (tenant_id, source_kind, source_id, kind)
  WHERE kind = 'issue' AND source_kind IN ('order', 'refund');
CREATE INDEX stored_value_entries_by_account ON stored_value_entries (tenant_id, account_id, recorded_at);

-- ---------------------------------------------------------------------------
-- Lookups the service makes on every quote. The exclusion constraints' GiST indexes cannot serve
-- them under forced RLS: range operators are not leakproof, so only an equality index is used.
-- ---------------------------------------------------------------------------
CREATE INDEX price_lists_by_merchant ON price_lists (tenant_id, merchant_id, currency);
CREATE INDEX price_list_versions_by_list ON price_list_versions (tenant_id, price_list_id, status);
CREATE INDEX tax_rule_versions_by_region ON tax_rule_versions (tenant_id, tax_region_id, status);
CREATE INDEX promotions_by_merchant ON promotions (tenant_id, merchant_id);
CREATE INDEX promotion_versions_by_promotion ON promotion_versions (tenant_id, promotion_id, status);
CREATE INDEX promotion_codes_by_promotion ON promotion_codes (tenant_id, promotion_id, code_key);
CREATE INDEX promotion_redemptions_by_checkout ON promotion_redemptions (tenant_id, checkout_id);
CREATE INDEX shipping_rates_by_zone ON shipping_rates (tenant_id, zone_id);
CREATE INDEX quotes_by_checkout ON quotes (tenant_id, checkout_id) WHERE checkout_id IS NOT NULL;
