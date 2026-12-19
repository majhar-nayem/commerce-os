-- payments service: payment intents, provider call log, refunds, provider webhook inbox.
-- Spec: docs/spec/08-database-design.md §8.24, docs/spec/05-domain-model.md §5.14.6, ADR-003.
-- `payments` is the only service with write-scoped provider credentials. No table here holds card data:
-- shoppers enter card details in the provider's hosted fields, and only provider IDs reach this database
-- (INV-PAY-3; db/validate.sh scans every schema for card-data column names).

-- ---------------------------------------------------------------------------
-- Allowed status transitions (data, not code, so the trigger and the docs share one table)
-- ---------------------------------------------------------------------------
CREATE TABLE payment_status_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO payment_status_transitions (from_status, to_status) VALUES
  ('created',            'requires_action'),
  ('created',            'authorised'),
  ('created',            'captured'),            -- capture_method = automatic, no customer action
  ('created',            'failed'),
  ('requires_action',    'authorised'),
  ('requires_action',    'captured'),            -- automatic capture after 3DS / redirect
  ('requires_action',    'failed'),
  ('authorised',         'captured'),
  ('authorised',         'partially_captured'),
  ('authorised',         'voided'),
  ('authorised',         'failed'),              -- authorisation expired at the provider
  ('partially_captured', 'captured'),
  ('partially_captured', 'closed'),              -- remainder voided
  ('captured',           'closed');

-- ---------------------------------------------------------------------------
-- Payment intents
-- ---------------------------------------------------------------------------
CREATE TABLE payment_intents (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id          uuid        NOT NULL,
  provider_account_id  uuid        NOT NULL,
  checkout_id          uuid,                     -- set for storefront payments
  order_id             uuid,                     -- set once the order is placed
  idempotency_key      text        NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 255),
  amount_minor         bigint      NOT NULL CHECK (amount_minor > 0),
  currency             char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  capture_method       text        NOT NULL CHECK (capture_method IN ('automatic', 'manual')),
  status               text        NOT NULL DEFAULT 'created'
                                   CHECK (status IN ('created', 'requires_action', 'authorised', 'partially_captured',
                                                     'captured', 'voided', 'failed', 'closed')),
  authorised_minor     bigint      NOT NULL DEFAULT 0 CHECK (authorised_minor >= 0),
  captured_minor       bigint      NOT NULL DEFAULT 0 CHECK (captured_minor >= 0),
  refunded_minor       bigint      NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  provider_intent_id   text,                     -- provider's object ID, written to the provider with cos_* metadata
  next_action          jsonb,                    -- e.g. {"type":"redirect"}; never contains secrets
  failure_code         text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  version              bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_account_id) REFERENCES replica_provider_accounts (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  -- INV-PAY-1
  CONSTRAINT pay_authorised_within_amount CHECK (authorised_minor <= amount_minor),
  CONSTRAINT pay_captured_within_amount   CHECK (captured_minor <= amount_minor),
  CONSTRAINT pay_captured_within_auth     CHECK (capture_method = 'automatic' OR captured_minor <= authorised_minor),
  CONSTRAINT pay_refunded_within_captured CHECK (refunded_minor <= captured_minor),
  -- status and amounts agree
  CONSTRAINT pay_captured_status CHECK (status NOT IN ('captured', 'partially_captured') OR captured_minor > 0),
  CONSTRAINT pay_full_capture    CHECK (status <> 'captured' OR captured_minor = amount_minor),
  CONSTRAINT pay_provider_id     CHECK (status IN ('created', 'failed') OR provider_intent_id IS NOT NULL)
);
CREATE UNIQUE INDEX payment_intents_provider_id ON payment_intents (tenant_id, provider_account_id, provider_intent_id)
  WHERE provider_intent_id IS NOT NULL;
CREATE INDEX payment_intents_by_checkout ON payment_intents (tenant_id, checkout_id) WHERE checkout_id IS NOT NULL;
CREATE INDEX payment_intents_by_order    ON payment_intents (tenant_id, order_id)    WHERE order_id IS NOT NULL;
CREATE INDEX payment_intents_open        ON payment_intents (tenant_id, updated_at)
  WHERE status IN ('created', 'requires_action', 'authorised', 'partially_captured');

CREATE TRIGGER payment_intents_immutable BEFORE UPDATE ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'provider_account_id', 'idempotency_key',
                                                      'amount_minor', 'currency', 'capture_method', 'checkout_id');

CREATE FUNCTION payment_intents_check_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
       SELECT 1 FROM payment_status_transitions t WHERE t.from_status = OLD.status AND t.to_status = NEW.status) THEN
    RAISE EXCEPTION 'payment intent % cannot move from % to %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  -- order_id may be set once (when the order is placed) and never changed
  IF OLD.order_id IS NOT NULL AND NEW.order_id IS DISTINCT FROM OLD.order_id THEN
    RAISE EXCEPTION 'payment intent % is already linked to order %', OLD.id, OLD.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_intents_transition BEFORE UPDATE ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION payment_intents_check_transition();

-- ---------------------------------------------------------------------------
-- Provider call log: one row per call to a provider write or read API. Append-only.
-- The idempotency key is reused on retry (PAY-2): an unknown outcome is never re-sent with a new key.
-- ---------------------------------------------------------------------------
CREATE TABLE payment_attempts (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  payment_intent_id    uuid        NOT NULL,
  operation            text        NOT NULL CHECK (operation IN ('authorise', 'capture', 'void', 'refund', 'retrieve')),
  provider_idempotency_key text,
  amount_minor         bigint      CHECK (amount_minor > 0),
  outcome              text        NOT NULL CHECK (outcome IN ('succeeded', 'declined', 'error', 'unknown')),
  provider_request_id  text,
  error_code           text,
  latency_ms           int         CHECK (latency_ms >= 0),
  attempted_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_intent_id) REFERENCES payment_intents (tenant_id, id),
  -- INV-PAY-2: every write call carries an idempotency key
  CONSTRAINT attempt_write_has_key CHECK (operation = 'retrieve' OR provider_idempotency_key IS NOT NULL)
);
CREATE INDEX payment_attempts_by_intent ON payment_attempts (tenant_id, payment_intent_id, attempted_at);

-- ---------------------------------------------------------------------------
-- Refunds (moved from ingestion.provider_actions, ADR-003)
-- requester + source_id identify the business decision: an order refund allocation, an exception resolution,
-- or an orphaned payment (saga S9). One refund per decision.
-- ---------------------------------------------------------------------------
CREATE TABLE refunds (
  tenant_id                 uuid        NOT NULL,
  id                        uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id               uuid        NOT NULL,
  payment_intent_id         uuid        NOT NULL,
  requester                 text        NOT NULL CHECK (requester IN ('orders', 'exceptions', 'orphaned_payment')),
  source_id                 uuid        NOT NULL,
  provider_idempotency_key  text        NOT NULL CHECK (length(provider_idempotency_key) BETWEEN 8 AND 255),
  amount_minor              bigint      NOT NULL CHECK (amount_minor > 0),
  currency                  char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reason_code               text        NOT NULL,
  status                    text        NOT NULL DEFAULT 'requested'
                                        CHECK (status IN ('requested', 'executing', 'succeeded', 'failed', 'outcome_unknown')),
  attempts                  int         NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at           timestamptz,
  provider_refund_id        text,
  last_error_code           text,
  requested_at              timestamptz NOT NULL DEFAULT now(),
  finished_at               timestamptz,
  version                   bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_intent_id) REFERENCES payment_intents (tenant_id, id),
  UNIQUE (tenant_id, requester, source_id),         -- one refund per approved decision (formerly INV-I-7)
  UNIQUE (tenant_id, provider_idempotency_key),     -- INV-PAY-2
  CONSTRAINT refund_success_has_object CHECK (status <> 'succeeded' OR provider_refund_id IS NOT NULL)
);
CREATE INDEX refunds_due       ON refunds (next_attempt_at) WHERE status IN ('requested', 'executing', 'outcome_unknown');
CREATE INDEX refunds_by_intent ON refunds (tenant_id, payment_intent_id);

CREATE TRIGGER refunds_immutable BEFORE UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('payment_intent_id', 'requester', 'source_id',
                                                      'provider_idempotency_key', 'amount_minor', 'currency');

-- INV-PAY-1 for requests in flight: refunds that are not definitively failed must fit within what was captured.
-- Checked at commit (deferred) because the capture and the refund request may be written in one transaction.
CREATE FUNCTION refunds_within_captured() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  open_total bigint;
  cap        bigint;
  cur        char(3);
BEGIN
  -- FOR NO KEY UPDATE, not FOR SHARE: share locks do not block each other, so concurrent refunders would
  -- each sum only committed refunds and all commit (db/concurrency.sh caught 35,000 refunded on 6,000).
  -- This lock queues them per intent; the SUM below runs after the lock is granted and, under READ
  -- COMMITTED, sees every refund committed before it.
  SELECT captured_minor, currency INTO cap, cur
    FROM payment_intents WHERE tenant_id = NEW.tenant_id AND id = NEW.payment_intent_id FOR NO KEY UPDATE;
  IF NEW.currency <> cur THEN
    RAISE EXCEPTION 'refund % currency % differs from payment currency %', NEW.id, NEW.currency, cur
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(amount_minor), 0) INTO open_total
    FROM refunds WHERE tenant_id = NEW.tenant_id AND payment_intent_id = NEW.payment_intent_id AND status <> 'failed';
  IF open_total > cap THEN
    RAISE EXCEPTION 'refunds on payment intent % total % but only % was captured', NEW.payment_intent_id, open_total, cap
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER refunds_within_captured AFTER INSERT OR UPDATE OF status ON refunds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refunds_within_captured();

-- ---------------------------------------------------------------------------
-- Provider webhook inbox (separate from ingestion's: different endpoints and secrets).
-- The raw payload is stored in the object store (it can contain personal data); only its hash is kept here.
-- ---------------------------------------------------------------------------
CREATE TABLE provider_webhook_inbox (
  tenant_id            uuid        NOT NULL,
  provider_account_id  uuid        NOT NULL,
  provider_event_id    text        NOT NULL,
  event_type           text        NOT NULL,
  signature_verified   boolean     NOT NULL,
  payload_sha256       bytea       NOT NULL CHECK (octet_length(payload_sha256) = 32),
  payload_object_key   text        NOT NULL,
  status               text        NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'ignored')),
  received_at          timestamptz NOT NULL DEFAULT now(),
  processed_at         timestamptz,
  PRIMARY KEY (tenant_id, provider_account_id, provider_event_id),
  -- PAY-1: unverified webhooks are never processed
  CONSTRAINT webhook_processed_only_if_verified CHECK (status <> 'processed' OR signature_verified)
);
CREATE INDEX provider_webhook_inbox_pending ON provider_webhook_inbox (received_at) WHERE status = 'received';

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('payment_intents');
CALL enable_tenant_rls('payment_attempts');
CALL enable_tenant_rls('refunds');
CALL enable_tenant_rls('provider_webhook_inbox');

GRANT SELECT ON payment_status_transitions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON payment_intents, refunds, provider_webhook_inbox TO app_rw;
GRANT SELECT, INSERT ON payment_attempts TO app_rw;                  -- append-only
GRANT SELECT, DELETE ON provider_webhook_inbox TO svc_maintenance;   -- retention
