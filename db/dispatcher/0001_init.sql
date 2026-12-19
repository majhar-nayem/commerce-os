-- dispatcher service: outbound webhook endpoints and deliveries.  Spec: docs/spec/08-database-design.md §8.8

CREATE TABLE webhook_endpoints (
  tenant_id          uuid        NOT NULL,
  id                 uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id        uuid,                                  -- NULL = all merchants
  url                text        NOT NULL CHECK (url ~ '^https://' AND length(url) <= 2048),
  description        text,
  event_types        text[]      NOT NULL CHECK (cardinality(event_types) >= 1),
  secret_ciphertext  bytea       NOT NULL,                  -- envelope-encrypted signing secret
  secret_key_id      text        NOT NULL,                  -- KMS key reference
  status             text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'disabled')),
  failure_streak     int         NOT NULL DEFAULT 0 CHECK (failure_streak >= 0),
  disabled_reason    text,
  created_by         uuid        NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  version            bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT disabled_has_reason CHECK (status <> 'disabled' OR disabled_reason IS NOT NULL)
);
CREATE INDEX webhook_endpoints_active ON webhook_endpoints (tenant_id) WHERE status = 'active';

CREATE TABLE webhook_deliveries (
  tenant_id           uuid        NOT NULL,
  id                  uuid        NOT NULL DEFAULT uuidv7(),
  event_occurred_at   timestamptz NOT NULL,       -- partition key; deterministic from the event
  endpoint_id         uuid        NOT NULL,
  event_id            uuid        NOT NULL,
  event_type          text        NOT NULL,
  payload             bytea       NOT NULL,
  status              text        NOT NULL DEFAULT 'pending'
                                  CHECK (status IN ('pending', 'delivering', 'succeeded', 'failed', 'dead')),
  attempt_count       int         NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 20),
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  last_status_code    int,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  delivered_at        timestamptz,
  PRIMARY KEY (tenant_id, id, event_occurred_at),
  -- INV-N-1: one delivery per (endpoint, event); redelivery reuses the row and the webhook-id
  UNIQUE (tenant_id, endpoint_id, event_id, event_occurred_at)
) PARTITION BY RANGE (event_occurred_at);
CREATE INDEX deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status IN ('pending', 'failed');
CREATE INDEX deliveries_by_endpoint ON webhook_deliveries (tenant_id, endpoint_id, created_at DESC);

CREATE TABLE webhook_attempts (
  tenant_id          uuid        NOT NULL,
  delivery_id        uuid        NOT NULL,
  attempt_no         int         NOT NULL CHECK (attempt_no >= 1),
  started_at         timestamptz NOT NULL,
  duration_ms        int         NOT NULL CHECK (duration_ms >= 0),
  status_code        int,
  error_code         text,
  response_snippet   text        CHECK (length(response_snippet) <= 1024),
  PRIMARY KEY (tenant_id, delivery_id, attempt_no, started_at)
) PARTITION BY RANGE (started_at);

CALL enable_tenant_rls('webhook_endpoints');
CALL enable_tenant_rls('webhook_deliveries');
CALL enable_tenant_rls('webhook_attempts');

GRANT SELECT, INSERT, UPDATE ON webhook_endpoints, webhook_deliveries TO app_rw;
GRANT SELECT, INSERT ON webhook_attempts TO app_rw;
