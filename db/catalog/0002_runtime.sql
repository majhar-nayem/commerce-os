-- catalog service runtime additions (Part 08 §8.24.3): what the running service relies on beyond 0001.
--   * the rules the API could otherwise only check in application code: a product's categories and a
--     media item's variant belong to the product's merchant and product; a variant has one value per
--     product option, and options are fixed once a variant exists; a category with children cannot
--     be deleted (it would orphan them);
--   * the scheduled-publishing worker's narrow cross-tenant read;
--   * the merchant listing index.

-- ---------------------------------------------------------------------------
-- A product's categories belong to the product's merchant.
-- ---------------------------------------------------------------------------
CREATE FUNCTION product_category_same_merchant() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM products p JOIN categories c
                   ON c.tenant_id = p.tenant_id AND c.merchant_id = p.merchant_id
                  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id AND c.id = NEW.category_id) THEN
    RAISE EXCEPTION 'category % does not belong to the merchant of product %', NEW.category_id, NEW.product_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER product_categories_same_merchant BEFORE INSERT OR UPDATE ON product_categories
  FOR EACH ROW EXECUTE FUNCTION product_category_same_merchant();

-- ---------------------------------------------------------------------------
-- A media item's variant is one of the media item's product.
-- ---------------------------------------------------------------------------
CREATE FUNCTION media_variant_of_product() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.variant_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM variants v
        WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.variant_id AND v.product_id = NEW.product_id) THEN
    RAISE EXCEPTION 'variant % is not a variant of product %', NEW.variant_id, NEW.product_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER media_variant_of_product BEFORE INSERT OR UPDATE ON media
  FOR EACH ROW EXECUTE FUNCTION media_variant_of_product();

-- ---------------------------------------------------------------------------
-- One option value per product option. Options are fixed once the product has a variant: renaming or
-- removing one would change what every existing variant means.
-- ---------------------------------------------------------------------------
CREATE FUNCTION variant_matches_options() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  n int;
BEGIN
  SELECT count(*) INTO n FROM product_options o WHERE o.tenant_id = NEW.tenant_id AND o.product_id = NEW.product_id;
  IF cardinality(NEW.option_values) <> n THEN
    RAISE EXCEPTION 'variant % has % option values; its product has % options', NEW.sku, cardinality(NEW.option_values), n
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER variants_match_options BEFORE INSERT OR UPDATE OF option_values ON variants
  FOR EACH ROW EXECUTE FUNCTION variant_matches_options();

CREATE FUNCTION product_options_fixed() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  r product_options%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  IF EXISTS (SELECT 1 FROM variants v WHERE v.tenant_id = r.tenant_id AND v.product_id = r.product_id) THEN
    RAISE EXCEPTION 'product % has variants: its options are fixed', r.product_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN r;
END $$;
CREATE TRIGGER product_options_fixed BEFORE INSERT OR UPDATE OR DELETE ON product_options
  FOR EACH ROW EXECUTE FUNCTION product_options_fixed();

-- ---------------------------------------------------------------------------
-- A category with children cannot be deleted. Checked at commit, like the parent check, so a subtree
-- can be removed child first or rearranged in one transaction.
-- ---------------------------------------------------------------------------
CREATE FUNCTION categories_no_orphans() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM categories c
              WHERE c.tenant_id = OLD.tenant_id AND c.merchant_id = OLD.merchant_id
                AND nlevel(c.path) = nlevel(OLD.path) + 1 AND subpath(c.path, 0, -1) = OLD.path) THEN
    RAISE EXCEPTION 'category % still has children', OLD.path USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER categories_no_orphans AFTER DELETE ON categories
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION categories_no_orphans();

-- ---------------------------------------------------------------------------
-- Access paths.
-- ---------------------------------------------------------------------------
-- The merchant's product list pages by id.
CREATE INDEX products_by_merchant ON products (tenant_id, merchant_id, id);

-- Scheduled publishing: the worker (svc_maintenance, which bypasses RLS) finds due products across
-- tenants with products_due_to_publish, then publishes each one as app_rw inside its tenant. It reads
-- these columns and nothing else.
GRANT SELECT (tenant_id, id, status, publish_at) ON products TO svc_maintenance;

-- ---------------------------------------------------------------------------
-- Storefront lookups by handle. citext equality is not LEAKPROOF, so under forced RLS it can never be an
-- index condition and a product page would scan the merchant's catalogue. A lower-cased text copy makes
-- the lookup an index probe (text equality is leakproof); it is unique for the same reason the handle is.
ALTER TABLE products ADD COLUMN handle_key text NOT NULL GENERATED ALWAYS AS (lower(handle::text)) STORED;
CREATE UNIQUE INDEX products_handle_key ON products (tenant_id, merchant_id, handle_key);

-- The merchant's product list filtered by status pages by id.
CREATE INDEX products_by_merchant_status ON products (tenant_id, merchant_id, status, id);

-- A product's or category's merchant never changes: the same-merchant triggers above rely on it.
CREATE TRIGGER products_merchant_immutable BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id');
CREATE TRIGGER categories_merchant_immutable BEFORE UPDATE ON categories
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id');

-- The worker publishes only for active merchants, so it joins the tenancy replica on the merchant.
GRANT SELECT (merchant_id) ON products TO svc_maintenance;
