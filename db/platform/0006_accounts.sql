-- platform 0006: shoppers' accounts: sessions, emailed links and the counting of attempts.
-- Spec: docs/spec/02-user-workflows.md WF-20, docs/spec/08-database-design.md §8.24.2.
--
-- Nothing here opens an account by itself. A session's token is kept as its SHA-256, and a link's not at
-- all: it is derived from the link's id under a key the database does not have.

-- Where a merchant's shop is on the web: a link in an e-mail has to name it. Plain http only for this machine.
ALTER TABLE merchants
  ADD COLUMN shop_url text CHECK (length(shop_url) <= 100
    AND shop_url ~ '^(https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?|http://localhost)(:[0-9]{1,5})?$');

-- citext equality is not leakproof, so under forced RLS it cannot use an index. This copy can, and keeps
-- the same rule as the index it replaces.
ALTER TABLE customers ADD COLUMN email_key text GENERATED ALWAYS AS (lower(email::text)) STORED;
CREATE UNIQUE INDEX customers_email_key ON customers (tenant_id, merchant_id, email_key) WHERE status <> 'erased';
DROP INDEX customers_email_per_merchant;

-- ---------------------------------------------------------------------------
-- Sessions. One row is one browser that signed in.
-- ---------------------------------------------------------------------------
CREATE TABLE customer_sessions (
  tenant_id    uuid        NOT NULL,
  id           uuid        NOT NULL DEFAULT uuidv7(),
  customer_id  uuid        NOT NULL,
  token_hash   bytea       NOT NULL CHECK (length(token_hash) = 32),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, token_hash),
  CONSTRAINT session_ends CHECK (expires_at > created_at AND expires_at <= created_at + interval '400 days')
);
CREATE INDEX customer_sessions_by_customer ON customer_sessions (tenant_id, customer_id);
CREATE INDEX customer_sessions_over ON customer_sessions (tenant_id, expires_at);

-- ---------------------------------------------------------------------------
-- Links that prove an address: whoever opens one reads its mail. Used once, for half an hour.
-- ---------------------------------------------------------------------------
CREATE TABLE customer_links (
  tenant_id    uuid        NOT NULL,
  id           uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id  uuid        NOT NULL,
  email        text        NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES merchants (tenant_id, id),
  CONSTRAINT link_is_short_lived CHECK (expires_at > created_at AND expires_at <= created_at + interval '1 day')
);
CREATE INDEX customer_links_by_email ON customer_links (tenant_id, merchant_id, email);
CREATE INDEX customer_links_over ON customer_links (tenant_id, expires_at);

-- ---------------------------------------------------------------------------
-- How often somebody tried an address: passwords, and links asked for. Counted for addresses without an
-- account too, so that being counted tells nobody anything. Keyed by an HMAC: this is no list of addresses.
-- ---------------------------------------------------------------------------
CREATE TABLE customer_attempts (
  tenant_id    uuid        NOT NULL,
  merchant_id  uuid        NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('sign_in', 'link')),
  email_hmac   bytea       NOT NULL CHECK (length(email_hmac) = 32),
  attempts     int         NOT NULL CHECK (attempts >= 1),
  since        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, merchant_id, kind, email_hmac),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES merchants (tenant_id, id)
);
CREATE INDEX customer_attempts_over ON customer_attempts (tenant_id, since);

ALTER TABLE customer_addresses ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX customer_addresses_by_customer ON customer_addresses (tenant_id, customer_id, id);

CALL enable_tenant_rls('customer_sessions');
CALL enable_tenant_rls('customer_links');
CALL enable_tenant_rls('customer_attempts');

GRANT SELECT, INSERT, DELETE ON customer_sessions, customer_links TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON customer_attempts TO app_rw;
