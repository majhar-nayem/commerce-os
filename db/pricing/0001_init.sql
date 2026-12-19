-- pricing service: price lists, tax rules, shipping rates, promotions and codes, frozen quotes,
-- and stored value (gift cards, store credit).
-- Spec: docs/spec/08-database-design.md §8.24.4, docs/spec/05-domain-model.md §5.14.3, money rules M9.
-- The database does not compute prices (the pricing engine does, M9.2). It guarantees that what
-- was computed is internally consistent, that every input a quote used stays immutable (INV-P-6),
-- and that usage limits and stored-value balances hold under concurrency.

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;      -- uuid equality inside EXCLUDE constraints

-- Versions referenced by quotes may not change once published (INV-P-6). Only the lifecycle columns
-- (status, retired_at) may move: published -> retired.
CREATE FUNCTION forbid_published_version_changes() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'draft'
     AND (to_jsonb(NEW) - 'status' - 'retired_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'retired_at') THEN
    RAISE EXCEPTION '% % is % and immutable (INV-P-6)', TG_TABLE_NAME, OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'draft' AND NEW.status = 'draft' THEN
    RAISE EXCEPTION '% % cannot return to draft', TG_TABLE_NAME, OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Child rows (prices, tax rates) of a non-draft version are frozen too. TG_ARGV: parent table, FK column.
CREATE FUNCTION forbid_children_of_published_version() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r       jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  st      text;
BEGIN
  EXECUTE format('SELECT status FROM %I WHERE tenant_id = $1 AND id = $2', TG_ARGV[0])
    INTO st USING (r ->> 'tenant_id')::uuid, (r ->> TG_ARGV[1])::uuid;
  IF st IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'rows of % % are frozen once published (INV-P-6)', TG_ARGV[0], r ->> TG_ARGV[1]
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (to_jsonb(OLD) ->> TG_ARGV[1]) IS DISTINCT FROM (to_jsonb(NEW) ->> TG_ARGV[1]) THEN
    RAISE EXCEPTION 'a % row cannot move to another version', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Price lists: a list per currency (and optionally per customer group); versions with validity windows.
-- ---------------------------------------------------------------------------
CREATE TABLE price_lists (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id          uuid        NOT NULL,
  name                 text        NOT NULL,
  currency             char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  prices_include_tax   boolean     NOT NULL,
  customer_group_id    uuid,                        -- platform customer group; NULL = everyone
  priority             int         NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, merchant_id, name)
);

CREATE TABLE price_list_versions (
  tenant_id       uuid        NOT NULL,
  id              uuid        NOT NULL DEFAULT uuidv7(),
  price_list_id   uuid        NOT NULL,
  status          text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
  valid_during    tstzrange   NOT NULL CHECK (NOT isempty(valid_during) AND lower(valid_during) IS NOT NULL),
  published_at    timestamptz,
  retired_at      timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, price_list_id) REFERENCES price_lists (tenant_id, id),
  CONSTRAINT published_has_time CHECK (status = 'draft' OR published_at IS NOT NULL),
  -- one published version of a list in force at any instant
  CONSTRAINT price_versions_no_overlap EXCLUDE USING gist
    (tenant_id WITH =, price_list_id WITH =, valid_during WITH &&) WHERE (status = 'published')
);
CREATE TRIGGER price_list_versions_frozen BEFORE UPDATE ON price_list_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_published_version_changes();

CREATE TABLE prices (
  tenant_id          uuid    NOT NULL,
  version_id         uuid    NOT NULL,
  variant_id         uuid    NOT NULL,            -- catalog variant (by ID; catalog is another service)
  amount_minor       bigint  NOT NULL CHECK (amount_minor >= 0),
  compare_at_minor   bigint  CHECK (compare_at_minor > amount_minor),
  PRIMARY KEY (tenant_id, version_id, variant_id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES price_list_versions (tenant_id, id)
);
CREATE TRIGGER prices_frozen BEFORE INSERT OR UPDATE OR DELETE ON prices
  FOR EACH ROW EXECUTE FUNCTION forbid_children_of_published_version('price_list_versions', 'version_id');

-- ---------------------------------------------------------------------------
-- Tax: regions carry the rounding policy (M9.6); rule versions carry rates per tax class.
-- ---------------------------------------------------------------------------
CREATE TABLE tax_regions (
  tenant_id       uuid     NOT NULL,
  id              uuid     NOT NULL DEFAULT uuidv7(),
  merchant_id     uuid     NOT NULL,
  country         char(2)  NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  subdivision     text     NOT NULL DEFAULT '',     -- ISO 3166-2 suffix; '' = whole country
  rounding_level  text     NOT NULL CHECK (rounding_level IN ('line', 'order')),
  rounding_mode   text     NOT NULL DEFAULT 'half_up' CHECK (rounding_mode IN ('half_up', 'half_even')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, merchant_id, country, subdivision)
);

CREATE TABLE tax_rule_versions (
  tenant_id       uuid        NOT NULL,
  id              uuid        NOT NULL DEFAULT uuidv7(),
  tax_region_id   uuid        NOT NULL,
  status          text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
  valid_during    tstzrange   NOT NULL CHECK (NOT isempty(valid_during) AND lower(valid_during) IS NOT NULL),
  source_note     text        NOT NULL,           -- where the rates come from; merchant-supplied [TO VERIFY]
  published_at    timestamptz,
  retired_at      timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, tax_region_id) REFERENCES tax_regions (tenant_id, id),
  CONSTRAINT published_has_time CHECK (status = 'draft' OR published_at IS NOT NULL),
  CONSTRAINT tax_versions_no_overlap EXCLUDE USING gist
    (tenant_id WITH =, tax_region_id WITH =, valid_during WITH &&) WHERE (status = 'published')
);
CREATE TRIGGER tax_rule_versions_frozen BEFORE UPDATE ON tax_rule_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_published_version_changes();

CREATE TABLE tax_rates (
  tenant_id            uuid          NOT NULL,
  version_id           uuid          NOT NULL,
  tax_class            text          NOT NULL CHECK (tax_class ~ '^[a-z_]{2,40}$'),
  rate                 numeric(9,6)  NOT NULL CHECK (rate >= 0 AND rate < 1),   -- exact decimal (M9.1)
  applies_to_shipping  boolean       NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, version_id, tax_class),
  FOREIGN KEY (tenant_id, version_id) REFERENCES tax_rule_versions (tenant_id, id)
);
CREATE TRIGGER tax_rates_frozen BEFORE INSERT OR UPDATE OR DELETE ON tax_rates
  FOR EACH ROW EXECUTE FUNCTION forbid_children_of_published_version('tax_rule_versions', 'version_id');

-- ---------------------------------------------------------------------------
-- Shipping zones and rates. A rate row is never edited; a new row replaces it (quotes cite rate IDs).
-- ---------------------------------------------------------------------------
CREATE TABLE shipping_zones (
  tenant_id     uuid       NOT NULL,
  id            uuid       NOT NULL DEFAULT uuidv7(),
  merchant_id   uuid       NOT NULL,
  name          text       NOT NULL,
  countries     char(2)[]  NOT NULL CHECK (cardinality(countries) >= 1),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, merchant_id, name)
);
CREATE INDEX shipping_zones_countries ON shipping_zones USING gin (countries);

CREATE TABLE shipping_rates (
  tenant_id         uuid        NOT NULL,
  id                uuid        NOT NULL DEFAULT uuidv7(),
  zone_id           uuid        NOT NULL,
  name              text        NOT NULL,
  currency          char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor      bigint      NOT NULL CHECK (amount_minor >= 0),
  min_weight_grams  int         NOT NULL DEFAULT 0 CHECK (min_weight_grams >= 0),
  max_weight_grams  int         CHECK (max_weight_grams > min_weight_grams),
  free_over_minor   bigint      CHECK (free_over_minor > 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  retired_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, zone_id) REFERENCES shipping_zones (tenant_id, id)
);
CREATE TRIGGER shipping_rates_immutable BEFORE UPDATE ON shipping_rates
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('zone_id', 'name', 'currency', 'amount_minor',
    'min_weight_grams', 'max_weight_grams', 'free_over_minor');

-- ---------------------------------------------------------------------------
-- Promotions, versions, codes and redemptions (INV-P-4, INV-P-5).
-- ---------------------------------------------------------------------------
CREATE TABLE promotions (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id          uuid        NOT NULL,
  name                 text        NOT NULL,
  stacking_class       text        NOT NULL CHECK (stacking_class IN ('exclusive', 'stackable', 'best_of')),
  priority             int         NOT NULL DEFAULT 0,
  total_usage_limit    int         CHECK (total_usage_limit >= 1),
  per_customer_limit   int         CHECK (per_customer_limit >= 1),
  used_count           int         NOT NULL DEFAULT 0 CHECK (used_count >= 0),   -- reserved + redeemed
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, id, merchant_id),
  CONSTRAINT promotion_within_limit CHECK (total_usage_limit IS NULL OR used_count <= total_usage_limit)  -- INV-P-5
);

-- used_count moves only through redemptions (trigger below, which runs as the owner).
CREATE TRIGGER promotions_usage_guard BEFORE UPDATE ON promotions
  FOR EACH ROW WHEN (pg_has_role(current_user, 'app_rw', 'MEMBER'))
  EXECUTE FUNCTION forbid_column_updates('used_count', 'merchant_id');

CREATE TABLE promotion_versions (
  tenant_id      uuid         NOT NULL,
  id             uuid         NOT NULL DEFAULT uuidv7(),
  promotion_id   uuid         NOT NULL,
  status         text         NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
  kind           text         NOT NULL CHECK (kind IN ('percent_off', 'amount_off', 'free_shipping', 'buy_x_get_y')),
  scope          text         NOT NULL CHECK (scope IN ('line', 'order', 'shipping')),
  percent        numeric(9,6) CHECK (percent > 0 AND percent <= 1),
  amount_minor   bigint       CHECK (amount_minor > 0),
  currency       char(3),
  conditions     jsonb        NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(conditions) = 'object'),
  valid_during   tstzrange    NOT NULL CHECK (NOT isempty(valid_during) AND lower(valid_during) IS NOT NULL),
  published_at   timestamptz,
  retired_at     timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, promotion_id) REFERENCES promotions (tenant_id, id),
  CONSTRAINT published_has_time CHECK (status = 'draft' OR published_at IS NOT NULL),
  CONSTRAINT value_matches_kind CHECK (
    (kind = 'percent_off'   AND percent IS NOT NULL AND amount_minor IS NULL) OR
    (kind = 'amount_off'    AND amount_minor IS NOT NULL AND currency IS NOT NULL AND percent IS NULL) OR
    (kind IN ('free_shipping', 'buy_x_get_y') AND amount_minor IS NULL AND percent IS NULL)),
  CONSTRAINT promo_versions_no_overlap EXCLUDE USING gist
    (tenant_id WITH =, promotion_id WITH =, valid_during WITH &&) WHERE (status = 'published')
);
CREATE TRIGGER promotion_versions_frozen BEFORE UPDATE ON promotion_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_published_version_changes();

CREATE TABLE promotion_codes (
  tenant_id      uuid        NOT NULL,
  id             uuid        NOT NULL DEFAULT uuidv7(),
  promotion_id   uuid        NOT NULL,
  merchant_id    uuid        NOT NULL,
  code           citext      NOT NULL CHECK (code ~ '^[A-Za-z0-9_-]{3,40}$'),
  single_use     boolean     NOT NULL DEFAULT false,
  status         text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, promotion_id, merchant_id) REFERENCES promotions (tenant_id, id, merchant_id),
  UNIQUE (tenant_id, id, promotion_id, single_use)      -- target for the redemptions consistency FK
);
-- A shopper types a code without knowing its promotion: unique per merchant, any case.
CREATE UNIQUE INDEX promotion_codes_per_merchant ON promotion_codes (tenant_id, merchant_id, code);

CREATE TABLE promotion_redemptions (
  tenant_id       uuid        NOT NULL,
  id              uuid        NOT NULL DEFAULT uuidv7(),
  promotion_id    uuid        NOT NULL,
  code_id         uuid,                               -- NULL for automatic promotions
  single_use      boolean     NOT NULL DEFAULT false, -- copied from the code; the FK below keeps it honest
  checkout_id     uuid        NOT NULL,
  customer_id     uuid,                               -- NULL for guests
  order_id        uuid,
  status          text        NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'redeemed', 'released')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, promotion_id) REFERENCES promotions (tenant_id, id),
  FOREIGN KEY (tenant_id, code_id, promotion_id, single_use)
    REFERENCES promotion_codes (tenant_id, id, promotion_id, single_use),
  UNIQUE (tenant_id, checkout_id, promotion_id),        -- one use per promotion per checkout (idempotent retries)
  CONSTRAINT redeemed_has_order CHECK (status <> 'redeemed' OR order_id IS NOT NULL),
  CONSTRAINT code_consistency CHECK (code_id IS NOT NULL OR NOT single_use)
);
-- INV-P-4: a single-use code is held by at most one live (reserved or redeemed) redemption.
CREATE UNIQUE INDEX single_use_code_once ON promotion_redemptions (tenant_id, code_id)
  WHERE single_use AND status IN ('reserved', 'redeemed');
CREATE INDEX redemptions_by_customer ON promotion_redemptions (tenant_id, promotion_id, customer_id)
  WHERE status IN ('reserved', 'redeemed');

CREATE TRIGGER promotion_redemptions_identity BEFORE UPDATE ON promotion_redemptions
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('promotion_id', 'code_id', 'checkout_id', 'customer_id');

-- INV-P-5: keep promotions.used_count equal to live redemptions. Updating the promotion row first takes
-- its row lock, so concurrent reservations of one promotion serialise here and the per-customer count
-- below cannot be raced.
CREATE FUNCTION promotion_usage_track() RETURNS trigger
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
CREATE TRIGGER promotion_usage_track BEFORE INSERT OR UPDATE OF status ON promotion_redemptions
  FOR EACH ROW EXECUTE FUNCTION promotion_usage_track();

-- ---------------------------------------------------------------------------
-- Quotes (M9.2-M9.4): stored with inputs, explanation and hash; never updated (INV-P-1, INV-P-2).
-- ---------------------------------------------------------------------------
CREATE TABLE quotes (
  tenant_id              uuid        NOT NULL,
  id                     uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id            uuid        NOT NULL,
  checkout_id            uuid,
  currency               char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  tax_inclusive          boolean     NOT NULL,
  inputs                 jsonb       NOT NULL CHECK (jsonb_typeof(inputs) = 'object'),     -- M9.2: version IDs, as_of, ...
  explanation            jsonb       NOT NULL CHECK (jsonb_typeof(explanation) = 'array'), -- M9.4 step trace
  engine_version         text        NOT NULL,
  quote_hash             bytea       NOT NULL CHECK (octet_length(quote_hash) = 32),
  subtotal_minor         bigint      NOT NULL CHECK (subtotal_minor >= 0),
  discount_minor         bigint      NOT NULL CHECK (discount_minor <= 0),
  shipping_minor         bigint      NOT NULL CHECK (shipping_minor >= 0),
  shipping_tax_minor     bigint      NOT NULL CHECK (shipping_tax_minor >= 0),
  tax_minor              bigint      NOT NULL CHECK (tax_minor >= 0),
  total_minor            bigint      NOT NULL CHECK (total_minor >= 0),            -- INV-P-3
  created_at             timestamptz NOT NULL DEFAULT now(),
  expires_at             timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, id, tax_inclusive),
  CONSTRAINT quote_expires_after_creation CHECK (expires_at > created_at),
  CONSTRAINT quote_discount_floor CHECK (subtotal_minor + discount_minor >= 0),          -- M9.5
  CONSTRAINT quote_total_formula CHECK (total_minor = subtotal_minor + discount_minor + shipping_minor
    + CASE WHEN tax_inclusive THEN 0 ELSE tax_minor END)
);
CREATE INDEX quotes_by_hash ON quotes (tenant_id, quote_hash);

CREATE TABLE quote_lines (
  tenant_id                 uuid    NOT NULL,
  quote_id                  uuid    NOT NULL,
  line_no                   int     NOT NULL CHECK (line_no >= 1),
  tax_inclusive             boolean NOT NULL,
  variant_id                uuid    NOT NULL,
  quantity                  int     NOT NULL CHECK (quantity >= 1),
  unit_price_minor          bigint  NOT NULL CHECK (unit_price_minor >= 0),
  subtotal_minor            bigint  NOT NULL,
  line_discount_minor       bigint  NOT NULL CHECK (line_discount_minor <= 0),
  allocated_discount_minor  bigint  NOT NULL CHECK (allocated_discount_minor <= 0),
  tax_class                 text    NOT NULL,
  tax_minor                 bigint  NOT NULL CHECK (tax_minor >= 0),
  total_minor               bigint  NOT NULL,
  PRIMARY KEY (tenant_id, quote_id, line_no),
  FOREIGN KEY (tenant_id, quote_id, tax_inclusive) REFERENCES quotes (tenant_id, id, tax_inclusive),
  CONSTRAINT line_subtotal CHECK (subtotal_minor = unit_price_minor * quantity),
  CONSTRAINT line_not_negative CHECK (subtotal_minor + line_discount_minor + allocated_discount_minor >= 0), -- INV-P-3
  CONSTRAINT line_total_formula CHECK (total_minor = subtotal_minor + line_discount_minor + allocated_discount_minor
    + CASE WHEN tax_inclusive THEN 0 ELSE tax_minor END)
);

-- The quote header must equal the sum of its lines. Deferred: header and lines are written in one transaction.
-- TG_ARGV[0] names the column holding the quote ID ('id' on quotes, 'quote_id' on quote_lines).
CREATE FUNCTION quote_totals_match_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  q   quotes%ROWTYPE;
  s   record;
BEGIN
  SELECT * INTO q FROM quotes
   WHERE tenant_id = NEW.tenant_id AND id = (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  SELECT count(*) AS n, coalesce(sum(subtotal_minor), 0) AS sub,
         coalesce(sum(line_discount_minor + allocated_discount_minor), 0) AS disc,
         coalesce(sum(tax_minor), 0) AS tax
    INTO s FROM quote_lines WHERE tenant_id = q.tenant_id AND quote_id = q.id;
  IF s.n = 0 OR s.sub <> q.subtotal_minor OR s.disc <> q.discount_minor
     OR s.tax + q.shipping_tax_minor <> q.tax_minor THEN
    RAISE EXCEPTION 'quote % header does not match its lines (lines %, subtotal %/%, discount %/%, tax %/%)',
      q.id, s.n, s.sub, q.subtotal_minor, s.disc, q.discount_minor, s.tax + q.shipping_tax_minor, q.tax_minor
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER quotes_match_lines AFTER INSERT ON quotes
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION quote_totals_match_lines('id');
CREATE CONSTRAINT TRIGGER quote_lines_match_header AFTER INSERT ON quote_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION quote_totals_match_lines('quote_id');

-- ---------------------------------------------------------------------------
-- Stored value (M9.8): gift cards and store credit as a liability ledger. The account row caches
-- balance and reserved amounts; every entry updates it under the row lock, and the account's CHECKs
-- are what make INV-P-7 hold under concurrency.
-- ---------------------------------------------------------------------------
CREATE TABLE stored_value_accounts (
  tenant_id        uuid        NOT NULL,
  id               uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id      uuid        NOT NULL,
  kind             text        NOT NULL CHECK (kind IN ('gift_card', 'store_credit')),
  currency         char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Gift card code: HMAC-SHA256 under a KMS-held key, never the code and never a plain hash (a short code
  -- space is cheap to brute-force against an unkeyed hash). key_ref names the key so it can be rotated.
  code_hmac        bytea       CHECK (octet_length(code_hmac) = 32),
  code_key_ref     text,
  code_last4       char(4)     CHECK (code_last4 ~ '^[A-Z0-9]{4}$'),
  customer_id      uuid,                                                -- store credit belongs to a customer
  status           text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'expired')),
  balance_minor    bigint      NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),               -- INV-P-7
  reserved_minor   bigint      NOT NULL DEFAULT 0 CHECK (reserved_minor >= 0),
  expires_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  CONSTRAINT reserved_within_balance CHECK (reserved_minor <= balance_minor),
  CONSTRAINT holder_matches_kind CHECK ((kind = 'gift_card' AND code_hmac IS NOT NULL AND code_key_ref IS NOT NULL)
                                     OR (kind = 'store_credit' AND customer_id IS NOT NULL)),
  CONSTRAINT code_parts_together CHECK ((code_hmac IS NULL) = (code_key_ref IS NULL))
);
CREATE UNIQUE INDEX gift_card_code_unique ON stored_value_accounts (tenant_id, merchant_id, code_hmac)
  WHERE code_hmac IS NOT NULL;
-- Balances move only through entries; the app role may change status alone.
CREATE TRIGGER stored_value_accounts_balance_guard BEFORE UPDATE ON stored_value_accounts
  FOR EACH ROW WHEN (pg_has_role(current_user, 'app_rw', 'MEMBER'))
  EXECUTE FUNCTION forbid_column_updates('balance_minor', 'reserved_minor', 'kind', 'currency', 'merchant_id');

CREATE TABLE stored_value_entries (
  tenant_id        uuid        NOT NULL,
  id               uuid        NOT NULL DEFAULT uuidv7(),
  account_id       uuid        NOT NULL,
  kind             text        NOT NULL CHECK (kind IN ('issue', 'reserve', 'release', 'redeem',
                                                        'refund_credit', 'expire', 'adjust')),
  amount_minor     bigint      NOT NULL CHECK (amount_minor <> 0),
  source_kind      text        NOT NULL CHECK (source_kind IN ('checkout', 'order', 'refund', 'purchase',
                                                               'expiry', 'support', 'migration')),
  source_id        text        NOT NULL,
  balance_after    bigint      NOT NULL,
  reserved_after   bigint      NOT NULL,
  actor            text        NOT NULL,
  note             text,
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES stored_value_accounts (tenant_id, id),
  UNIQUE (tenant_id, account_id, source_kind, source_id, kind),     -- idempotent by source (INV-P-7)
  -- amounts are positive except adjustments, which carry their own sign and a reason
  CONSTRAINT sv_sign_by_kind CHECK (kind = 'adjust' OR amount_minor > 0),
  CONSTRAINT sv_adjust_has_note CHECK (kind <> 'adjust' OR (note IS NOT NULL AND length(note) >= 10))
);

CREATE FUNCTION stored_value_apply() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  d_bal  bigint := CASE NEW.kind WHEN 'issue' THEN NEW.amount_minor WHEN 'refund_credit' THEN NEW.amount_minor
                                 WHEN 'redeem' THEN -NEW.amount_minor WHEN 'expire' THEN -NEW.amount_minor
                                 WHEN 'adjust' THEN NEW.amount_minor ELSE 0 END;
  d_res  bigint := CASE NEW.kind WHEN 'reserve' THEN NEW.amount_minor WHEN 'release' THEN -NEW.amount_minor
                                 WHEN 'redeem' THEN -NEW.amount_minor ELSE 0 END;
  st     text;
BEGIN
  -- The UPDATE takes the account row lock: concurrent entries on one instrument apply one at a time,
  -- and the account's CHECK constraints reject any entry that would overdraw it.
  UPDATE stored_value_accounts
     SET balance_minor = balance_minor + d_bal, reserved_minor = reserved_minor + d_res
   WHERE tenant_id = NEW.tenant_id AND id = NEW.account_id
  RETURNING balance_minor, reserved_minor, status INTO NEW.balance_after, NEW.reserved_after, st;
  IF st <> 'active' AND NEW.kind IN ('issue', 'reserve', 'refund_credit') THEN
    RAISE EXCEPTION 'stored-value account % is %', NEW.account_id, st USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stored_value_apply BEFORE INSERT ON stored_value_entries
  FOR EACH ROW EXECUTE FUNCTION stored_value_apply();

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('price_lists');
CALL enable_tenant_rls('price_list_versions');
CALL enable_tenant_rls('prices');
CALL enable_tenant_rls('tax_regions');
CALL enable_tenant_rls('tax_rule_versions');
CALL enable_tenant_rls('tax_rates');
CALL enable_tenant_rls('shipping_zones');
CALL enable_tenant_rls('shipping_rates');
CALL enable_tenant_rls('promotions');
CALL enable_tenant_rls('promotion_versions');
CALL enable_tenant_rls('promotion_codes');
CALL enable_tenant_rls('promotion_redemptions');
CALL enable_tenant_rls('quotes');
CALL enable_tenant_rls('quote_lines');
CALL enable_tenant_rls('stored_value_accounts');
CALL enable_tenant_rls('stored_value_entries');

GRANT SELECT, INSERT, UPDATE ON price_lists, price_list_versions, tax_regions, tax_rule_versions,
  shipping_zones, shipping_rates, promotions, promotion_versions, promotion_codes, promotion_redemptions,
  stored_value_accounts TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON prices, tax_rates TO app_rw;          -- draft edits; frozen by trigger
GRANT SELECT, INSERT ON quotes, quote_lines, stored_value_entries TO app_rw;  -- immutable / append-only
