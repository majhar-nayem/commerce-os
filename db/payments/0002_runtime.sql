-- payments runtime additions: what the running service relies on beyond 0001.
-- Spec: docs/spec/08-database-design.md §8.24.1 "Runtime additions", Part 05 §5.14.6, sagas S3, S7, S9.
--   * captures as rows, so one capture per shipment is a constraint and not only a provider key;
--   * attempt numbers, so a definite decline can be tried again and an unknown outcome cannot;
--   * finished money requests stay finished;
--   * the cancel request and the schedule the workers drive by.

-- ---------------------------------------------------------------------------
-- Intents: the provider's last word, the cancel request and the next time to look.
-- ---------------------------------------------------------------------------
ALTER TABLE payment_intents
  -- The provider's status, normalised. `status` moves only along the transition table; this says what a
  -- shopper can still do inside one status (a declined card may be retried on the same intent).
  ADD COLUMN provider_status     text CHECK (provider_status IN ('requires_payment_method', 'requires_action',
                                   'processing', 'authorised', 'captured', 'canceled')),
  ADD COLUMN cancel_requested_at timestamptz,
  ADD COLUMN cancel_reason       text CHECK (length(cancel_reason) BETWEEN 1 AND 64),
  -- When a worker next drives this intent. A claim pushes it ahead, a webhook pulls it to now().
  ADD COLUMN next_check_at       timestamptz DEFAULT now() + interval '30 seconds',
  ADD COLUMN checks              int NOT NULL DEFAULT 0 CHECK (checks >= 0),
  ADD CONSTRAINT pay_cancel_complete CHECK ((cancel_requested_at IS NULL) = (cancel_reason IS NULL));

CREATE INDEX payment_intents_to_drive ON payment_intents (next_check_at) WHERE next_check_at IS NOT NULL;

-- A cancel request stands: it is what makes a late authorisation go back (S9).
CREATE FUNCTION payment_intents_cancel_stands() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.cancel_requested_at IS NOT NULL
     AND (NEW.cancel_requested_at, NEW.cancel_reason) IS DISTINCT FROM (OLD.cancel_requested_at, OLD.cancel_reason) THEN
    RAISE EXCEPTION 'the cancellation of payment intent % cannot be withdrawn', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_intents_cancel BEFORE UPDATE ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION payment_intents_cancel_stands();

-- ---------------------------------------------------------------------------
-- Refunds: a decision may be tried again only after a definite decline.
-- ---------------------------------------------------------------------------
ALTER TABLE refunds
  ADD COLUMN attempt               int NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 100),
  ADD COLUMN unknown_announced_at  timestamptz,
  -- When the provider may first have received it; its memory of the key runs from here. NULL: never sent.
  ADD COLUMN first_sent_at         timestamptz,
  DROP CONSTRAINT refunds_tenant_id_requester_source_id_key,
  ADD CONSTRAINT refunds_one_per_attempt UNIQUE (tenant_id, requester, source_id, attempt);
-- At most one refund per decision that has not definitely failed: an unknown outcome blocks another try.
CREATE UNIQUE INDEX refunds_one_live ON refunds (tenant_id, requester, source_id) WHERE status <> 'failed';
-- Only a new refund can raise the total: amounts never change and a failed refund stays failed (below).
-- Checking updates too would lock the intent after the refund row, against the order everyone else uses.
DROP TRIGGER refunds_within_captured ON refunds;
CREATE CONSTRAINT TRIGGER refunds_within_captured AFTER INSERT ON refunds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refunds_within_captured();
CREATE TRIGGER refunds_attempt_immutable BEFORE UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('attempt', 'merchant_id');

-- ---------------------------------------------------------------------------
-- Captures (S7): one row per shipment and attempt.
-- ---------------------------------------------------------------------------
CREATE TABLE captures (
  tenant_id                 uuid        NOT NULL,
  id                        uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id               uuid        NOT NULL,
  payment_intent_id         uuid        NOT NULL,
  requester                 text        NOT NULL CHECK (requester IN ('orders')),
  source_id                 uuid        NOT NULL,             -- the shipment
  attempt                   int         NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 100),
  provider_idempotency_key  text        NOT NULL CHECK (length(provider_idempotency_key) BETWEEN 8 AND 255),
  amount_minor              bigint      NOT NULL CHECK (amount_minor > 0),
  currency                  char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  final                     boolean     NOT NULL,             -- release what is left of the authorisation
  status                    text        NOT NULL DEFAULT 'requested'
                                        CHECK (status IN ('requested', 'executing', 'succeeded', 'failed', 'outcome_unknown')),
  attempts                  int         NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at           timestamptz DEFAULT now(),
  last_error_code           text,
  unknown_announced_at      timestamptz,
  first_sent_at             timestamptz,                      -- as in refunds
  requested_at              timestamptz NOT NULL DEFAULT now(),
  finished_at               timestamptz,
  version                   bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_intent_id) REFERENCES payment_intents (tenant_id, id),
  CONSTRAINT captures_one_per_attempt UNIQUE (tenant_id, requester, source_id, attempt),
  UNIQUE (tenant_id, provider_idempotency_key)
);
CREATE UNIQUE INDEX captures_one_live ON captures (tenant_id, requester, source_id) WHERE status <> 'failed';
-- One capture of an intent at the provider at a time: what the provider's captured total then grows by is
-- that capture, which is how an unknown outcome is settled by a retrieve (PAY-2).
CREATE UNIQUE INDEX captures_one_in_flight ON captures (tenant_id, payment_intent_id)
  WHERE status IN ('executing', 'outcome_unknown');
CREATE INDEX captures_due       ON captures (next_attempt_at) WHERE status IN ('requested', 'executing', 'outcome_unknown');
CREATE INDEX captures_by_intent ON captures (tenant_id, payment_intent_id);

CREATE TRIGGER captures_immutable BEFORE UPDATE ON captures
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('payment_intent_id', 'merchant_id', 'requester', 'source_id',
                                                      'attempt', 'provider_idempotency_key', 'amount_minor', 'currency', 'final');

-- INV-PAY-1 for captures in flight. Locks the intent first, like refunds_within_captured (§8.15).
CREATE FUNCTION captures_within_authorised() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  i       payment_intents%ROWTYPE;
  claimed bigint;
  waiting bigint;
BEGIN
  SELECT * INTO i FROM payment_intents
   WHERE tenant_id = NEW.tenant_id AND id = NEW.payment_intent_id FOR NO KEY UPDATE;
  IF i.capture_method <> 'manual' OR i.status NOT IN ('authorised', 'partially_captured') OR i.cancel_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'payment intent % cannot be captured (%, %)', i.id, i.capture_method, i.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.currency <> i.currency OR NEW.merchant_id <> i.merchant_id THEN
    RAISE EXCEPTION 'capture % does not match payment intent %', NEW.id, i.id USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(amount_minor), 0), coalesce(sum(amount_minor) FILTER (WHERE status <> 'succeeded'), 0)
    INTO claimed, waiting FROM captures
   WHERE tenant_id = NEW.tenant_id AND payment_intent_id = NEW.payment_intent_id AND status <> 'failed';
  -- captured_minor can exceed the rows here: money can be captured at the provider directly.
  -- Subtracted, not added: a huge amount must be refused here, not overflow.
  IF NEW.amount_minor > i.authorised_minor - greatest(claimed, i.captured_minor + waiting) THEN
    RAISE EXCEPTION 'captures on payment intent % would exceed the % authorised', i.id, i.authorised_minor
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER captures_within_authorised BEFORE INSERT ON captures
  FOR EACH ROW EXECUTE FUNCTION captures_within_authorised();

-- ---------------------------------------------------------------------------
-- A capture or refund that succeeded or definitely failed is finished; the version counts its changes.
-- ---------------------------------------------------------------------------
CREATE FUNCTION money_request_progress() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('succeeded', 'failed') AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION '% % is already %', TG_TABLE_NAME, OLD.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IN ('succeeded', 'failed') THEN
    NEW.finished_at := coalesce(NEW.finished_at, now());
    NEW.next_attempt_at := NULL;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER captures_progress BEFORE UPDATE ON captures FOR EACH ROW EXECUTE FUNCTION money_request_progress();
CREATE TRIGGER refunds_progress  BEFORE UPDATE ON refunds  FOR EACH ROW EXECUTE FUNCTION money_request_progress();

-- ---------------------------------------------------------------------------
-- Privileges. Workers list due work across tenants as svc_maintenance, reading only what locates it,
-- then drive each piece inside its tenant as app_rw.
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('captures');
GRANT SELECT, INSERT, UPDATE ON captures TO app_rw;
GRANT SELECT (tenant_id, id, next_check_at) ON payment_intents TO svc_maintenance;
GRANT SELECT (tenant_id, id, status, next_attempt_at) ON captures, refunds TO svc_maintenance;
