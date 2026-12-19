-- platform service, migration 0002: customers, consent and erasure (Part 05 §5.14.1).
-- Spec: docs/spec/08-database-design.md §8.24.2.
-- Customers are shoppers, not staff: separate tables, separate authentication realm, never a role binding.
-- Personal fields are stored as ciphertext under a per-customer data key (CU-1). Erasure destroys the key
-- (crypto-shredding) and clears the plaintext-searchable columns, so copies elsewhere become unreadable.

CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------------------
-- Per-customer data keys. `wrapped_key` is the data key encrypted by the KMS key `kms_key_ref`;
-- the plaintext key never touches the database.
-- ---------------------------------------------------------------------------
CREATE TABLE customer_data_keys (
  tenant_id     uuid        NOT NULL,
  customer_id   uuid        NOT NULL,
  kms_key_ref   text        NOT NULL,
  wrapped_key   bytea,
  key_version   int         NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  created_at    timestamptz NOT NULL DEFAULT now(),
  destroyed_at  timestamptz,
  PRIMARY KEY (tenant_id, customer_id),
  CONSTRAINT key_present_xor_destroyed CHECK ((wrapped_key IS NULL) = (destroyed_at IS NOT NULL))
);

-- ---------------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------------
CREATE TABLE customers (
  tenant_id          uuid        NOT NULL,
  id                 uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id        uuid        NOT NULL,
  kind               text        NOT NULL CHECK (kind IN ('registered', 'guest')),
  status             text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'erased')),
  email              citext,                       -- needed for login and lookup; cleared on erasure
  email_verified     boolean     NOT NULL DEFAULT false,
  name_ciphertext    bytea,
  phone_ciphertext   bytea,
  password_hash      text        CHECK (password_hash ~ '^\$argon2id\$v=19\$'),   -- passkeys live in customer_credentials
  locale             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  erased_at          timestamptz,
  version            bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES merchants (tenant_id, id),
  CONSTRAINT customer_email_present CHECK (status = 'erased' OR email IS NOT NULL),
  -- INV-CU-3 (in this database): an erased customer keeps no personal data
  CONSTRAINT customer_erased_is_empty CHECK (status <> 'erased' OR (email IS NULL AND name_ciphertext IS NULL
    AND phone_ciphertext IS NULL AND password_hash IS NULL AND erased_at IS NOT NULL)),
  CONSTRAINT guest_has_no_password CHECK (kind = 'registered' OR password_hash IS NULL)
);
-- INV-CU-1: one non-erased customer per email per merchant, case-insensitively (citext).
CREATE UNIQUE INDEX customers_email_per_merchant ON customers (tenant_id, merchant_id, email) WHERE status <> 'erased';

CREATE TABLE customer_credentials (           -- WebAuthn passkeys; public keys only
  tenant_id       uuid        NOT NULL,
  id              uuid        NOT NULL DEFAULT uuidv7(),
  customer_id     uuid        NOT NULL,
  credential_id   bytea       NOT NULL,
  public_key      bytea       NOT NULL,
  sign_count      bigint      NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, credential_id)
);

CREATE TABLE customer_addresses (
  tenant_id           uuid        NOT NULL,
  id                  uuid        NOT NULL DEFAULT uuidv7(),
  customer_id         uuid        NOT NULL,
  label               text,
  country             char(2)     NOT NULL CHECK (country ~ '^[A-Z]{2}$'),   -- plain: needed for tax and shipping zones
  address_ciphertext  bytea       NOT NULL,                                 -- everything else, encrypted
  key_version         int         NOT NULL CHECK (key_version >= 1),
  is_default          boolean     NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX customer_addresses_one_default ON customer_addresses (tenant_id, customer_id) WHERE is_default;

CREATE TABLE customer_groups (
  tenant_id    uuid        NOT NULL,
  id           uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id  uuid        NOT NULL,
  name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES merchants (tenant_id, id),
  UNIQUE (tenant_id, merchant_id, name)
);

CREATE TABLE customer_group_members (
  tenant_id    uuid        NOT NULL,
  group_id     uuid        NOT NULL,
  customer_id  uuid        NOT NULL,
  added_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, customer_id),
  FOREIGN KEY (tenant_id, group_id)    REFERENCES customer_groups (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- Marketing consent: append-only (INV-CU-2). The latest entry per channel is in effect.
-- ---------------------------------------------------------------------------
CREATE TABLE consent_entries (
  tenant_id    uuid        NOT NULL,
  id           uuid        NOT NULL DEFAULT uuidv7(),
  customer_id  uuid        NOT NULL,
  channel      text        NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  granted      boolean     NOT NULL,
  source       text        NOT NULL CHECK (source IN ('checkout', 'account', 'support', 'import', 'erasure')),
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);
CREATE INDEX consent_latest ON consent_entries (tenant_id, customer_id, channel, id DESC);

-- security_invoker: the view runs with the caller's rights, so RLS on consent_entries still applies.
CREATE VIEW current_consent WITH (security_invoker = true) AS
  SELECT DISTINCT ON (tenant_id, customer_id, channel) tenant_id, customer_id, channel, granted, source, recorded_at
  FROM consent_entries
  ORDER BY tenant_id, customer_id, channel, id DESC;     -- uuidv7 ids are time-ordered

-- ---------------------------------------------------------------------------
-- Erasure (saga S8). A request completes only when every personal-data holder has acknowledged
-- and the customer's data key has been destroyed.
-- ---------------------------------------------------------------------------
CREATE TABLE erasure_requests (
  tenant_id           uuid        NOT NULL,
  id                  uuid        NOT NULL DEFAULT uuidv7(),
  customer_id         uuid        NOT NULL,
  requested_by        text        NOT NULL,                 -- 'customer' or a staff principal reference
  required_services   text[]      NOT NULL CHECK (cardinality(required_services) >= 1),
  status              text        NOT NULL DEFAULT 'requested'
                                  CHECK (status IN ('requested', 'in_progress', 'completed', 'escalated')),
  deadline            timestamptz NOT NULL,
  requested_at        timestamptz NOT NULL DEFAULT now(),
  completed_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  CONSTRAINT erasure_completed_at CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX erasure_one_open_per_customer ON erasure_requests (tenant_id, customer_id)
  WHERE status IN ('requested', 'in_progress', 'escalated');

CREATE TABLE erasure_acks (
  tenant_id          uuid        NOT NULL,
  request_id         uuid        NOT NULL,
  service            text        NOT NULL,
  rows_pseudonymised bigint      NOT NULL CHECK (rows_pseudonymised >= 0),
  legal_hold_note    text,                    -- records kept by law (e.g. invoices), with the fields retained
  acknowledged_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, request_id, service),
  FOREIGN KEY (tenant_id, request_id) REFERENCES erasure_requests (tenant_id, id)
);

CREATE FUNCTION erasure_completion_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  missing text[];
BEGIN
  IF NEW.status <> 'completed' THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(s) INTO missing
    FROM unnest(NEW.required_services) AS s
   WHERE NOT EXISTS (SELECT 1 FROM erasure_acks a
                      WHERE a.tenant_id = NEW.tenant_id AND a.request_id = NEW.id AND a.service = s);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'erasure % cannot complete: no acknowledgement from %', NEW.id, missing
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM customer_data_keys k
              WHERE k.tenant_id = NEW.tenant_id AND k.customer_id = NEW.customer_id AND k.wrapped_key IS NOT NULL) THEN
    RAISE EXCEPTION 'erasure % cannot complete: the customer data key still exists', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM customers c
                  WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.customer_id AND c.status = 'erased') THEN
    RAISE EXCEPTION 'erasure % cannot complete: customer row is not erased', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER erasure_completion_check AFTER INSERT OR UPDATE OF status ON erasure_requests
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION erasure_completion_check();

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('customer_data_keys');
CALL enable_tenant_rls('customers');
CALL enable_tenant_rls('customer_credentials');
CALL enable_tenant_rls('customer_addresses');
CALL enable_tenant_rls('customer_groups');
CALL enable_tenant_rls('customer_group_members');
CALL enable_tenant_rls('consent_entries');
CALL enable_tenant_rls('erasure_requests');
CALL enable_tenant_rls('erasure_acks');

GRANT SELECT, INSERT, UPDATE ON customers, customer_data_keys, erasure_requests TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON customer_credentials, customer_addresses, customer_groups, customer_group_members TO app_rw;
GRANT SELECT, INSERT ON consent_entries, erasure_acks TO app_rw;     -- append-only
GRANT SELECT ON current_consent TO app_rw;
