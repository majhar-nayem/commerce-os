-- platform service: Identity & Tenancy + Audit.  Spec: docs/spec/08-database-design.md §8.4
-- Convention: every tenant-owned table has PRIMARY KEY (tenant_id, id). Composite keys make
-- cross-tenant foreign keys impossible by construction and keep a tenant's rows adjacent in indexes.

-- ---------------------------------------------------------------------------
-- Tenants
-- ---------------------------------------------------------------------------
CREATE TABLE tenants (
  id                           uuid        PRIMARY KEY DEFAULT uuidv7(),
  slug                         text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name                         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  status                       text        NOT NULL DEFAULT 'active'
                                           CHECK (status IN ('active', 'suspended', 'offboarding')),
  tolerance_ceiling_abs_minor  bigint      NOT NULL DEFAULT 0 CHECK (tolerance_ceiling_abs_minor >= 0),
  tolerance_ceiling_bps        int         NOT NULL DEFAULT 0 CHECK (tolerance_ceiling_bps BETWEEN 0 AND 10000),
  require_rule_approval        boolean     NOT NULL DEFAULT false,
  financial_retention_years    int         NOT NULL DEFAULT 7 CHECK (financial_retention_years >= 1),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  version                      bigint      NOT NULL DEFAULT 1
);
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (id = app_current_tenant()) WITH CHECK (id = app_current_tenant());

-- ---------------------------------------------------------------------------
-- Merchants and provider accounts
-- ---------------------------------------------------------------------------
CREATE TABLE merchants (
  tenant_id                        uuid        NOT NULL REFERENCES tenants (id),
  id                               uuid        NOT NULL DEFAULT uuidv7(),
  name                             text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  timezone                         text        NOT NULL,      -- IANA name; validated by the service
  reporting_currency               char(3)     NOT NULL CHECK (reporting_currency ~ '^[A-Z]{3}$'),
  approval_threshold_minor         bigint      NOT NULL DEFAULT 0 CHECK (approval_threshold_minor >= 0),
  review_variance_threshold_minor  bigint      NOT NULL DEFAULT 0 CHECK (review_variance_threshold_minor >= 0),
  status                           text        NOT NULL DEFAULT 'active'
                                               CHECK (status IN ('active', 'suspended', 'archived')),
  created_at                       timestamptz NOT NULL DEFAULT now(),
  updated_at                       timestamptz NOT NULL DEFAULT now(),
  version                          bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE provider_accounts (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id          uuid        NOT NULL,
  provider             text        NOT NULL CHECK (provider ~ '^[a-z0-9_]{2,40}$'),
  account_kind         text        NOT NULL CHECK (account_kind IN ('psp', 'wallet', 'bank', 'order_source')),
  external_account_id  text        NOT NULL CHECK (length(external_account_id) BETWEEN 1 AND 200),
  display_name         text        NOT NULL,
  currency             char(3)     CHECK (currency ~ '^[A-Z]{3}$'),   -- NULL for multi-currency order sources
  settlement_tz        text,                                          -- required for psp/wallet/bank
  status               text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  version              bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES merchants (tenant_id, id),
  UNIQUE (tenant_id, provider, external_account_id),
  CONSTRAINT money_accounts_have_settlement_tz
    CHECK (account_kind = 'order_source' OR settlement_tz IS NOT NULL)
);
CREATE INDEX provider_accounts_by_merchant ON provider_accounts (tenant_id, merchant_id);

-- ---------------------------------------------------------------------------
-- Users, roles, API keys
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  tenant_id      uuid        NOT NULL REFERENCES tenants (id),
  id             uuid        NOT NULL DEFAULT uuidv7(),
  oidc_issuer    text        NOT NULL,
  oidc_subject   text        NOT NULL,
  email          text        NOT NULL CHECK (position('@' IN email) > 1),
  display_name   text        NOT NULL,
  status         text        NOT NULL DEFAULT 'active' CHECK (status IN ('invited', 'active', 'disabled')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_login_at  timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, oidc_issuer, oidc_subject)
);
CREATE UNIQUE INDEX users_email_per_tenant ON users (tenant_id, lower(email));

-- System roles are global reference data (not tenant-owned).
CREATE TABLE roles (
  name         text PRIMARY KEY CHECK (name ~ '^[a-z_]{3,40}$'),
  description  text NOT NULL,
  rank         int  NOT NULL UNIQUE   -- INV-T-6: cannot grant a role ranked above your own
);
CREATE TABLE role_permissions (
  role        text NOT NULL REFERENCES roles (name),
  permission  text NOT NULL CHECK (permission ~ '^[a-z_]+:[a-z_]+$'),
  PRIMARY KEY (role, permission)
);
INSERT INTO roles (name, description, rank) VALUES
  ('viewer',      'Read reconciliation results, exceptions and reports', 10),
  ('reconciler',  'Work exceptions and propose resolutions',              20),
  ('rule_author', 'Create, test and activate matching rule versions',     30),
  ('approver',    'Approve resolutions and rule activations',             40),
  ('integrator',  'Manage connectors, API keys and webhook endpoints',    50),
  ('admin',       'Manage users, roles and tenant settings',              100);

CREATE TABLE role_bindings (
  tenant_id       uuid        NOT NULL REFERENCES tenants (id),
  id              uuid        NOT NULL DEFAULT uuidv7(),
  principal_type  text        NOT NULL CHECK (principal_type IN ('user', 'api_key')),
  principal_id    uuid        NOT NULL,
  role            text        NOT NULL REFERENCES roles (name),
  merchant_id     uuid,                       -- NULL = all merchants in the tenant
  granted_by      uuid        NOT NULL,
  granted_at      timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz,
  revoked_by      uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES merchants (tenant_id, id),
  CONSTRAINT revocation_complete CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE UNIQUE INDEX role_bindings_one_active
  ON role_bindings (tenant_id, principal_type, principal_id, role,
                    coalesce(merchant_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE revoked_at IS NULL;
CREATE INDEX role_bindings_by_principal ON role_bindings (tenant_id, principal_type, principal_id)
  WHERE revoked_at IS NULL;

-- INV-T-5: a tenant always keeps at least one active, tenant-wide admin.
-- Deferred so that a transaction may swap admins (grant new, revoke old) before the check runs.
CREATE FUNCTION assert_tenant_has_admin() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Lock the tenant first (write skew: two sessions each revoking a different admin would each still see
  -- the other one active). Revocations then queue per tenant, and the EXISTS below sees committed ones.
  PERFORM 1 FROM tenants WHERE id = OLD.tenant_id FOR NO KEY UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM role_bindings
    WHERE tenant_id = OLD.tenant_id AND role = 'admin' AND merchant_id IS NULL
      AND principal_type = 'user' AND revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'tenant % must keep at least one active admin', OLD.tenant_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER tenant_keeps_admin
  AFTER UPDATE OR DELETE ON role_bindings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.role = 'admin')
  EXECUTE FUNCTION assert_tenant_has_admin();

CREATE TABLE api_keys (
  tenant_id     uuid        NOT NULL REFERENCES tenants (id),
  id            uuid        NOT NULL DEFAULT uuidv7(),
  name          text        NOT NULL,
  prefix        text        NOT NULL UNIQUE CHECK (prefix ~ '^cos_[a-z]+_[A-Za-z0-9]{8}$'),
  secret_hash   bytea       NOT NULL CHECK (octet_length(secret_hash) = 32),  -- HMAC-SHA256 with server pepper
  created_by    uuid        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz,
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  PRIMARY KEY (tenant_id, id)
);

-- Authentication happens before the tenant is known, so it cannot run under RLS.
-- This narrow SECURITY DEFINER function is the only cross-tenant read path: it returns
-- the hash for exactly one key prefix and nothing else.
CREATE FUNCTION auth_lookup_api_key(p_prefix text)
RETURNS TABLE (tenant_id uuid, api_key_id uuid, secret_hash bytea, expires_at timestamptz, revoked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS
$$ SELECT tenant_id, id, secret_hash, expires_at, revoked_at FROM api_keys WHERE prefix = p_prefix $$;
-- The function runs as svc_owner, which is subject to the forced tenant policy. This policy is the one
-- exception: the owner (and so only this function, since no login role is svc_owner) may read every key.
CREATE POLICY api_keys_auth_lookup ON api_keys FOR SELECT TO svc_owner USING (true);
REVOKE ALL ON FUNCTION auth_lookup_api_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_lookup_api_key(text) TO app_rw;

-- ---------------------------------------------------------------------------
-- Audit log: append-only, hash-chained per tenant (INV-A-1, INV-A-2)
-- ---------------------------------------------------------------------------
-- The chain head row is locked (SELECT ... FOR UPDATE) by the audit writer for each append; it is
-- the single serialisation point per tenant and makes `seq` gap-free across partitions.
CREATE TABLE audit_chain_heads (
  tenant_id   uuid        PRIMARY KEY REFERENCES tenants (id),
  last_seq    bigint      NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  last_hash   bytea       NOT NULL DEFAULT '\x0000000000000000000000000000000000000000000000000000000000000000'::bytea
                          CHECK (octet_length(last_hash) = 32),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  tenant_id       uuid        NOT NULL,
  seq             bigint      NOT NULL CHECK (seq >= 1),
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  occurred_at     timestamptz NOT NULL,
  event_id        uuid        NOT NULL,           -- de-duplicated through inbox_messages
  actor_type      text        NOT NULL CHECK (actor_type IN ('user', 'api_key', 'service', 'system')),
  actor_id        text        NOT NULL,
  action          text        NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+(\.[a-z_]+)*$'),
  subject_type    text        NOT NULL,
  subject_id      text        NOT NULL,
  merchant_id     uuid,
  source_service  text        NOT NULL,
  request_id      text,
  client_ip       inet,
  details         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  prev_hash       bytea       NOT NULL CHECK (octet_length(prev_hash) = 32),
  hash            bytea       NOT NULL CHECK (octet_length(hash) = 32),
  PRIMARY KEY (tenant_id, seq, recorded_at)
) PARTITION BY RANGE (recorded_at);
CREATE INDEX audit_log_by_subject ON audit_log (tenant_id, subject_type, subject_id, recorded_at DESC);
CREATE INDEX audit_log_by_actor   ON audit_log (tenant_id, actor_type, actor_id, recorded_at DESC);

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('merchants');
CALL enable_tenant_rls('provider_accounts');
CALL enable_tenant_rls('users');
CALL enable_tenant_rls('role_bindings');
CALL enable_tenant_rls('api_keys');
CALL enable_tenant_rls('audit_chain_heads');
CALL enable_tenant_rls('audit_log');

GRANT SELECT ON roles, role_permissions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON tenants, merchants, provider_accounts, users, role_bindings, api_keys TO app_rw;
GRANT SELECT, INSERT, UPDATE ON audit_chain_heads TO app_rw;
GRANT SELECT, INSERT ON audit_log TO app_rw;       -- no UPDATE, no DELETE: append-only by privilege
