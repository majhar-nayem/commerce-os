-- catalog service: products, variants, options, media, categories, collections, catalog imports.
-- Spec: docs/spec/08-database-design.md §8.24.3, docs/spec/05-domain-model.md §5.14.2.
-- Prices and stock are deliberately absent: pricing and inventory own them and consume catalog.products.v1.
-- Search is a projection (OpenSearch, catalog-indexer) rebuilt from this database and events (CAT-1).

CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------------------
-- Products
-- ---------------------------------------------------------------------------
CREATE TABLE products (
  tenant_id     uuid        NOT NULL,
  id            uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id   uuid        NOT NULL,
  handle        citext      NOT NULL CHECK (handle ~ '^[a-z0-9][a-z0-9-]{0,119}$'),   -- URL slug
  title         text        NOT NULL CHECK (length(title) BETWEEN 1 AND 255),
  description   text        NOT NULL DEFAULT '',
  status        text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'published', 'archived')),
  publish_at    timestamptz,
  attributes    jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attributes) = 'object'),
  seo           jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(seo) = 'object'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  version       bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, id, merchant_id),                 -- target for the variants merchant-consistency FK
  UNIQUE (tenant_id, merchant_id, handle),
  CONSTRAINT scheduled_has_time CHECK (status <> 'scheduled' OR publish_at IS NOT NULL)
);
CREATE INDEX products_published ON products (tenant_id, merchant_id, updated_at) WHERE status = 'published';
CREATE INDEX products_due_to_publish ON products (publish_at) WHERE status = 'scheduled';

CREATE TABLE product_options (
  tenant_id    uuid     NOT NULL,
  product_id   uuid     NOT NULL,
  position     smallint NOT NULL CHECK (position BETWEEN 1 AND 3),
  name         text     NOT NULL CHECK (length(name) BETWEEN 1 AND 50),
  PRIMARY KEY (tenant_id, product_id, position),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  UNIQUE (tenant_id, product_id, name)
);

-- array_to_string is only STABLE (it can format any element type); for text[] it depends on no setting,
-- so this wrapper is safely IMMUTABLE and usable in a generated column.
CREATE FUNCTION option_key(vals text[]) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN array_to_string(vals, E'\x1f');

-- ---------------------------------------------------------------------------
-- Variants: the purchasable unit (SKU). Never deleted, only archived (INV-CAT-4):
-- order lines in the orders service reference variant IDs forever.
-- ---------------------------------------------------------------------------
CREATE TABLE variants (
  tenant_id      uuid        NOT NULL,
  id             uuid        NOT NULL DEFAULT uuidv7(),
  product_id     uuid        NOT NULL,
  merchant_id    uuid        NOT NULL,
  sku            citext      NOT NULL CHECK (length(sku) BETWEEN 1 AND 64),
  option_values  text[]      NOT NULL DEFAULT '{}' CHECK (cardinality(option_values) <= 3),
  -- generated key so that "red / M" occurs once per product (INV-CAT-2); U+001F is banned in values below
  option_key     text        NOT NULL GENERATED ALWAYS AS (option_key(option_values)) STORED,
  status         text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  tax_class      text        NOT NULL DEFAULT 'standard' CHECK (tax_class ~ '^[a-z_]{2,40}$'),
  weight_grams   int         CHECK (weight_grams >= 0),
  barcode        text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  version        bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  -- the variant's merchant must be its product's merchant (SKU uniqueness is per merchant)
  FOREIGN KEY (tenant_id, product_id, merchant_id) REFERENCES products (tenant_id, id, merchant_id),
  UNIQUE (tenant_id, merchant_id, sku),               -- INV-CAT-1
  UNIQUE (tenant_id, product_id, option_key),         -- INV-CAT-2
  CONSTRAINT option_values_clean CHECK (array_position(option_values, NULL) IS NULL
                                        AND position(E'\x1f' IN array_to_string(option_values, '')) = 0
                                        AND array_position(option_values, '') IS NULL)
);
CREATE TRIGGER variants_identity_immutable BEFORE UPDATE ON variants
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('product_id', 'merchant_id');

-- INV-CAT-3: a published product has at least one active variant. Checked at commit so that a product
-- and its first variant can be created and published in one transaction.
CREATE FUNCTION products_published_have_variant() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pid uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;     -- 'id' on products, 'product_id' on variants
BEGIN
  IF EXISTS (SELECT 1 FROM products p WHERE p.tenant_id = NEW.tenant_id AND p.id = pid AND p.status = 'published')
     AND NOT EXISTS (SELECT 1 FROM variants v
                      WHERE v.tenant_id = NEW.tenant_id AND v.product_id = pid AND v.status = 'active') THEN
    RAISE EXCEPTION 'published product % must have at least one active variant', pid
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER products_published_have_variant AFTER INSERT OR UPDATE OF status ON products
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION products_published_have_variant('id');
CREATE CONSTRAINT TRIGGER variants_keep_published_product_sellable AFTER UPDATE OF status ON variants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION products_published_have_variant('product_id');

CREATE TABLE media (
  tenant_id     uuid        NOT NULL,
  id            uuid        NOT NULL DEFAULT uuidv7(),
  product_id    uuid        NOT NULL,
  variant_id    uuid,
  object_key    text        NOT NULL,
  content_type  text        NOT NULL CHECK (content_type ~ '^(image/(jpeg|png|webp|avif)|video/mp4)$'),
  alt_text      text        NOT NULL DEFAULT '',
  position      smallint    NOT NULL CHECK (position >= 1),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES variants (tenant_id, id),
  UNIQUE (tenant_id, product_id, position)
);

-- ---------------------------------------------------------------------------
-- Categories as a materialised path (ltree): subtree queries ("everything under Clothing") use a GiST
-- index instead of recursive CTEs. Collections are manual or rule-based (rules evaluated by the indexer).
-- ---------------------------------------------------------------------------
CREATE TABLE categories (
  tenant_id    uuid        NOT NULL,
  id           uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id  uuid        NOT NULL,
  path         ltree       NOT NULL CHECK (nlevel(path) BETWEEN 1 AND 8),
  name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, merchant_id, path)
);
CREATE INDEX categories_path_gist ON categories USING gist (path);

-- A category's parent must exist (no orphan subtrees). Deferred so a subtree can be moved in one transaction.
CREATE FUNCTION categories_parent_exists() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF nlevel(NEW.path) > 1 AND NOT EXISTS (
       SELECT 1 FROM categories c
        WHERE c.tenant_id = NEW.tenant_id AND c.merchant_id = NEW.merchant_id AND c.path = subpath(NEW.path, 0, -1)) THEN
    RAISE EXCEPTION 'category % has no parent %', NEW.path, subpath(NEW.path, 0, -1)
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER categories_parent_exists AFTER INSERT OR UPDATE OF path ON categories
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION categories_parent_exists();

CREATE TABLE product_categories (
  tenant_id    uuid NOT NULL,
  product_id   uuid NOT NULL,
  category_id  uuid NOT NULL,
  PRIMARY KEY (tenant_id, product_id, category_id),
  FOREIGN KEY (tenant_id, product_id)  REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX product_categories_by_category ON product_categories (tenant_id, category_id);

CREATE TABLE collections (
  tenant_id    uuid        NOT NULL,
  id           uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id  uuid        NOT NULL,
  handle       citext      NOT NULL CHECK (handle ~ '^[a-z0-9][a-z0-9-]{0,119}$'),
  title        text        NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('manual', 'rule')),
  rule         jsonb,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, merchant_id, handle),
  CONSTRAINT rule_collections_have_rule CHECK ((kind = 'rule') = (rule IS NOT NULL))
);

CREATE TABLE collection_products (
  tenant_id      uuid     NOT NULL,
  collection_id  uuid     NOT NULL,
  product_id     uuid     NOT NULL,
  position       int      NOT NULL CHECK (position >= 1),
  PRIMARY KEY (tenant_id, collection_id, product_id),
  FOREIGN KEY (tenant_id, collection_id) REFERENCES collections (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id)    REFERENCES products (tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- Catalog imports (CSV): every row becomes a change or an error, never silently dropped.
-- ---------------------------------------------------------------------------
CREATE TABLE import_jobs (
  tenant_id        uuid        NOT NULL,
  id               uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id      uuid        NOT NULL,
  file_sha256      bytea       NOT NULL CHECK (octet_length(file_sha256) = 32),
  mapping          jsonb       NOT NULL,
  status           text        NOT NULL DEFAULT 'parsing' CHECK (status IN ('parsing', 'completed', 'failed')),
  rows_total       int         CHECK (rows_total >= 0),
  rows_created     int         NOT NULL DEFAULT 0 CHECK (rows_created >= 0),
  rows_updated     int         NOT NULL DEFAULT 0 CHECK (rows_updated >= 0),
  rows_unchanged   int         NOT NULL DEFAULT 0 CHECK (rows_unchanged >= 0),
  rows_failed      int         NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  requested_by     text        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  CONSTRAINT import_rows_accounted CHECK (status <> 'completed' OR
    rows_total = rows_created + rows_updated + rows_unchanged + rows_failed)
);

CREATE TABLE import_job_errors (
  tenant_id      uuid    NOT NULL,
  import_job_id  uuid    NOT NULL,
  row_number     int     NOT NULL CHECK (row_number >= 1),
  error_code     text    NOT NULL,
  column_name    text,
  raw_row_sha256 bytea   NOT NULL CHECK (octet_length(raw_row_sha256) = 32),
  PRIMARY KEY (tenant_id, import_job_id, row_number),
  FOREIGN KEY (tenant_id, import_job_id) REFERENCES import_jobs (tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- RLS and privileges. No DELETE on products or variants (archive instead, INV-CAT-4).
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('products');
CALL enable_tenant_rls('product_options');
CALL enable_tenant_rls('variants');
CALL enable_tenant_rls('media');
CALL enable_tenant_rls('categories');
CALL enable_tenant_rls('product_categories');
CALL enable_tenant_rls('collections');
CALL enable_tenant_rls('collection_products');
CALL enable_tenant_rls('import_jobs');
CALL enable_tenant_rls('import_job_errors');

GRANT SELECT, INSERT, UPDATE ON products, product_options, variants, import_jobs TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON media, categories, product_categories, collections, collection_products TO app_rw;
GRANT SELECT, INSERT ON import_job_errors TO app_rw;
