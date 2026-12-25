-- Read-only replicas of tenancy data, maintained from `platform.tenancy.v1` events.
-- Applied to every service database EXCEPT platform (which owns the originals).
-- Purpose: authorisation and scope validation without a synchronous call to platform per request,
-- and local foreign keys for records that reference merchants/accounts.
-- `source_event_id` + `source_version` make the projection idempotent and order-safe:
-- an event is applied only if its version is newer than the stored one.

CREATE TABLE replica_merchants (
  tenant_id           uuid        NOT NULL,
  id                  uuid        NOT NULL,
  timezone            text        NOT NULL,
  reporting_currency  char(3)     NOT NULL CHECK (reporting_currency ~ '^[A-Z]{3}$'),
  approval_threshold_minor        bigint NOT NULL CHECK (approval_threshold_minor >= 0),
  review_variance_threshold_minor bigint NOT NULL CHECK (review_variance_threshold_minor >= 0),
  status              text        NOT NULL CHECK (status IN ('active', 'suspended', 'archived')),
  source_version      bigint      NOT NULL,
  source_event_id     uuid        NOT NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE replica_provider_accounts (
  tenant_id            uuid    NOT NULL,
  id                   uuid    NOT NULL,
  merchant_id          uuid    NOT NULL,
  provider             text    NOT NULL,
  account_kind         text    NOT NULL CHECK (account_kind IN ('psp', 'wallet', 'bank', 'order_source')),
  currency             char(3) CHECK (currency ~ '^[A-Z]{3}$'),
  settlement_tz        text,
  status               text    NOT NULL CHECK (status IN ('active', 'disabled')),
  source_version       bigint  NOT NULL,
  source_event_id      uuid    NOT NULL,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  -- No foreign key to replica_merchants: the two events can arrive in either order, and refusing the
  -- account would lose it. Records that need the merchant reference it themselves.
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE replica_tenant_settings (
  tenant_id                    uuid    PRIMARY KEY,
  tolerance_ceiling_abs_minor  bigint  NOT NULL CHECK (tolerance_ceiling_abs_minor >= 0),
  tolerance_ceiling_bps        int     NOT NULL CHECK (tolerance_ceiling_bps BETWEEN 0 AND 10000),
  status                       text    NOT NULL,
  source_version               bigint  NOT NULL,
  source_event_id              uuid    NOT NULL,
  updated_at                   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE replica_role_bindings (
  tenant_id       uuid   NOT NULL,
  id              uuid   NOT NULL,
  principal_type  text   NOT NULL CHECK (principal_type IN ('user', 'api_key')),
  principal_id    uuid   NOT NULL,
  role            text   NOT NULL,
  merchant_id     uuid,
  revoked         boolean NOT NULL DEFAULT false,
  source_version  bigint NOT NULL,
  source_event_id uuid   NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX replica_role_bindings_principal
  ON replica_role_bindings (tenant_id, principal_type, principal_id) WHERE NOT revoked;

-- How far this database has read platform.tenancy.v1, written in the same transaction as the rows. Kept
-- here and not only in Kafka, so that a database restored from a backup goes back to the position that
-- belongs to its rows and reads the revocations it is missing again. No tenant data, so no tenant policy.
CREATE TABLE replica_positions (
  topic_id     uuid        NOT NULL,  -- Kafka's ID: a topic created again is another one, read from its start
  partition    int         NOT NULL CHECK (partition >= 0),
  next_offset  bigint      NOT NULL CHECK (next_offset > 0),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (topic_id, partition)
);

CALL enable_tenant_rls('replica_merchants');
CALL enable_tenant_rls('replica_provider_accounts');
CALL enable_tenant_rls('replica_tenant_settings');
CALL enable_tenant_rls('replica_role_bindings');

-- Services only read replicas; the tenancy projector (running as svc_maintenance) writes them.
GRANT SELECT ON replica_merchants, replica_provider_accounts, replica_tenant_settings, replica_role_bindings TO app_rw;
GRANT SELECT, INSERT, UPDATE ON replica_merchants, replica_provider_accounts, replica_tenant_settings, replica_role_bindings TO svc_maintenance;
GRANT SELECT, INSERT, UPDATE ON replica_positions TO svc_maintenance;
