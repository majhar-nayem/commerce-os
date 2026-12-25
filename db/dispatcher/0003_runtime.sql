-- dispatcher runtime additions: what the running service relies on beyond 0001 and 0002.
-- Spec: docs/spec/08-database-design.md §8.8 and §8.24.10 "Runtime additions", Part 05 §5.14.10.
--   * webhook deliveries move along fixed steps, are claimed once and stay with their merchant;
--   * a signing secret can be rotated with an overlap, and a dead endpoint is measured by time;
--   * messages about an order reach guests too, who have no customer ID;
--   * a send whose outcome nobody knows is recorded as that, and never repeated by the service.
-- Nothing has written these tables before this service, so there are no rows to carry over.

-- ---------------------------------------------------------------------------
-- Webhook endpoints
-- ---------------------------------------------------------------------------
ALTER TABLE webhook_endpoints
  -- During a rotation the older secrets sign too, so the receiver can switch without losing a delivery.
  -- They are sealed together: a second rotation before the first one's overlap ends keeps them all.
  ADD COLUMN previous_secret_ciphertext bytea,
  ADD COLUMN previous_secret_key_id     text,
  ADD COLUMN previous_secret_expires_at timestamptz,
  -- When the current run of failures began; NULL while the last attempt succeeded.
  ADD COLUMN failing_since              timestamptz,
  ADD CONSTRAINT previous_secret_complete CHECK (
    num_nulls(previous_secret_ciphertext, previous_secret_key_id, previous_secret_expires_at) IN (0, 3)),
  ADD CONSTRAINT failing_since_with_streak CHECK ((failure_streak = 0) = (failing_since IS NULL)),
  ADD CONSTRAINT event_types_bounded CHECK (cardinality(event_types) <= 100),
  ADD CONSTRAINT description_bounded CHECK (length(description) <= 500);
CREATE TRIGGER webhook_endpoints_identity BEFORE UPDATE ON webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'created_by', 'created_at');
CREATE INDEX webhook_endpoints_by_merchant ON webhook_endpoints (tenant_id, merchant_id, id);

-- ---------------------------------------------------------------------------
-- Webhook deliveries
-- ---------------------------------------------------------------------------
ALTER TABLE webhook_deliveries
  ADD COLUMN merchant_id   uuid,                          -- the event's merchant; NULL when it has none
  -- Attempts allowed so far. A manual redelivery raises it; 0001 caps attempts at 20 for good.
  ADD COLUMN attempt_limit int NOT NULL DEFAULT 12 CHECK (attempt_limit BETWEEN 1 AND 20),
  ADD CONSTRAINT attempts_within_limit CHECK (attempt_count <= attempt_limit),
  ADD CONSTRAINT last_error_bounded CHECK (length(last_error) <= 200);

CREATE TRIGGER webhook_deliveries_identity BEFORE UPDATE ON webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('event_occurred_at', 'endpoint_id', 'event_id', 'event_type',
    'payload', 'merchant_id', 'created_at');

-- A delivery is born pending, for an endpoint of this tenant that covers the event's merchant. An event
-- without a merchant concerns the whole tenant, so only a tenant-wide endpoint may receive it.
CREATE FUNCTION webhook_deliveries_initial_state() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  owner uuid;
BEGIN
  SELECT merchant_id INTO owner FROM webhook_endpoints WHERE tenant_id = NEW.tenant_id AND id = NEW.endpoint_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'endpoint % is not visible in this tenant context', NEW.endpoint_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF owner IS NOT NULL AND owner IS DISTINCT FROM NEW.merchant_id THEN
    RAISE EXCEPTION 'endpoint % belongs to another merchant', NEW.endpoint_id USING ERRCODE = 'check_violation';
  END IF;
  NEW.status := 'pending';
  NEW.attempt_count := 0;
  NEW.last_status_code := NULL;
  NEW.last_error := NULL;
  NEW.delivered_at := NULL;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER webhook_deliveries_initial_state BEFORE INSERT ON webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION webhook_deliveries_initial_state();

-- pending/failed → delivering → succeeded | failed | dead; a person may send succeeded or dead again.
-- While `delivering`, next_attempt_at is the claim's lease: only once it has passed may another worker
-- take the delivery over (its owner died), and that counts as an attempt too.
CREATE FUNCTION webhook_deliveries_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'delivering' THEN
    IF OLD.status = 'delivering' AND OLD.next_attempt_at > now() THEN
      RAISE EXCEPTION 'delivery % is already being delivered', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status NOT IN ('pending', 'failed', 'delivering') THEN
      RAISE EXCEPTION 'delivery % cannot move from % to delivering', OLD.id, OLD.status USING ERRCODE = 'check_violation';
    END IF;
    NEW.attempt_count := OLD.attempt_count + 1;
    RETURN NEW;
  END IF;
  IF NEW.attempt_count <> OLD.attempt_count THEN
    RAISE EXCEPTION 'delivery % : attempts are counted only by claiming it', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF (OLD.status, NEW.status) NOT IN (('delivering', 'succeeded'), ('delivering', 'failed'), ('delivering', 'dead'),
                                        ('succeeded', 'pending'), ('dead', 'pending')) THEN
      RAISE EXCEPTION 'delivery % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'succeeded' THEN
      NEW.delivered_at := now();
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER webhook_deliveries_transition BEFORE UPDATE ON webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION webhook_deliveries_transition();

-- Due work is looked up per endpoint, a few rows each, so one endpoint's backlog cannot hide the others.
-- `delivering` is included: that is how a dead worker's delivery is found again.
DROP INDEX deliveries_due;
CREATE INDEX deliveries_due_by_endpoint ON webhook_deliveries (tenant_id, endpoint_id, next_attempt_at)
  WHERE status IN ('pending', 'failed', 'delivering');
CREATE INDEX deliveries_page ON webhook_deliveries (tenant_id, endpoint_id, id DESC);

-- ---------------------------------------------------------------------------
-- Customer messages
-- ---------------------------------------------------------------------------
ALTER TABLE customer_messages
  ALTER COLUMN customer_id DROP NOT NULL,                 -- a guest has none; learned from the order at the send
  ADD COLUMN order_id     uuid,                           -- where the recipient is read from
  ADD COLUMN template_key text,                           -- copied from the template on insert
  ADD COLUMN retried_at   timestamptz,                    -- a person sent it again: "too late" counts from here
  -- What the event said and the template may show: amounts already formatted, a carrier, a tracking number.
  -- Never a name or an address: those are read at the send and not kept.
  ADD COLUMN facts        jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(facts) = 'object' AND length(facts::text) <= 4096),
  ADD CONSTRAINT has_recipient_source CHECK (customer_id IS NOT NULL OR order_id IS NOT NULL),
  DROP CONSTRAINT status_known,
  ADD CONSTRAINT status_known CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'dead', 'delivered', 'bounced',
                                                'complained', 'suppressed', 'outcome_unknown')),
  DROP CONSTRAINT customer_messages_suppression_reason_check,
  ADD CONSTRAINT suppression_reason_known CHECK (suppression_reason IN ('no_consent', 'erased', 'suppressed_address', 'no_address')),
  -- INV-N-4 across template changes: a merchant who replaces the shared template between an event and its
  -- replay does not cause a second email. 0002's key covers one template only.
  ADD CONSTRAINT one_message_per_event_key_channel UNIQUE (tenant_id, event_id, template_key, channel, event_occurred_at);

INSERT INTO message_status_transitions VALUES
  ('pending', 'dead'),                   -- too late to be worth sending, or it cannot be rendered
  ('sending', 'outcome_unknown'),        -- the connection broke, or the worker died, after the message left
  ('outcome_unknown', 'sent'),           -- the answer arrived late
  ('outcome_unknown', 'failed'),         -- it arrived late and was a no, or a person decided to send again
  ('dead', 'failed');                    -- a person decided to try again

DROP TRIGGER customer_messages_identity ON customer_messages;
CREATE TRIGGER customer_messages_identity BEFORE UPDATE ON customer_messages
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('event_occurred_at', 'event_id', 'event_type', 'merchant_id',
    'order_id', 'facts', 'template_id', 'template_key', 'template_version', 'channel', 'category', 'created_at');

CREATE FUNCTION customer_messages_runtime_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  SELECT key INTO NEW.template_key FROM message_templates WHERE tenant_id = NEW.tenant_id AND id = NEW.template_id;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_messages_runtime_insert BEFORE INSERT ON customer_messages
  FOR EACH ROW EXECUTE FUNCTION customer_messages_runtime_insert();

-- As in 0002, and: the customer is written once, an unknown outcome can still be settled, and a message a
-- person revives is no longer finished.
CREATE OR REPLACE FUNCTION customer_messages_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  why text;
BEGIN
  IF OLD.customer_id IS NOT NULL AND NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
    RAISE EXCEPTION 'message % : its customer never changes', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  -- A claim is exclusive. Without this, a second worker's "SET status = 'sending'" on a row already sending
  -- changes nothing, succeeds, and that worker sends the message again.
  IF OLD.status = 'sending' AND NEW.status = 'sending' THEN
    RAISE EXCEPTION 'message % is already being sent', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT EXISTS (SELECT 1 FROM message_status_transitions WHERE from_status = OLD.status AND to_status = NEW.status) THEN
      RAISE EXCEPTION 'message % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'sending' THEN
      -- Claiming a send: the recipient is known now, and every reason not to send is checked again.
      IF NEW.recipient_hmac IS NULL THEN
        RAISE EXCEPTION 'message % : a send is claimed with the recipient''s HMAC', OLD.id USING ERRCODE = 'check_violation';
      END IF;
      why := message_block_reason(NEW.tenant_id, NEW.customer_id, NEW.channel, NEW.category, NEW.recipient_hmac);
      IF why IS NOT NULL THEN
        RAISE EXCEPTION 'message % may not be sent (%): record it as suppressed', OLD.id, why
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.attempt_count := OLD.attempt_count + 1;
    ELSIF NEW.status = 'sent' THEN
      NEW.sent_at := now();
    ELSIF NEW.status = 'failed' THEN
      NEW.finished_at := NULL;
    ELSIF NEW.status IN ('dead', 'suppressed', 'delivered', 'bounced', 'complained') THEN
      NEW.finished_at := now();
    END IF;
    -- A hard bounce or a complaint puts the address on the suppression list.
    IF NEW.status IN ('bounced', 'complained') THEN
      INSERT INTO suppressions (tenant_id, channel, address_hmac, reason, message_id)
      VALUES (NEW.tenant_id, NEW.channel, NEW.recipient_hmac,
              CASE NEW.status WHEN 'bounced' THEN 'hard_bounce' ELSE 'complaint' END, NEW.id)
      ON CONFLICT DO NOTHING;
    END IF;
  ELSIF NEW.attempt_count <> OLD.attempt_count THEN
    RAISE EXCEPTION 'message % : attempts are counted only by claiming a send', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  -- What was sent stays as sent: provider, provider ID, recipient and rendered hash are written once.
  IF OLD.status NOT IN ('pending', 'sending', 'failed', 'outcome_unknown')
     AND (NEW.provider, NEW.provider_message_id, NEW.recipient_hmac, NEW.rendered_sha256)
         IS DISTINCT FROM (OLD.provider, OLD.provider_message_id, OLD.recipient_hmac, OLD.rendered_sha256) THEN
    RAISE EXCEPTION 'message % : the record of what was sent is final', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- `sending` is included: next_attempt_at is then the claim's lease, and a message found past it is settled
-- as outcome_unknown.
DROP INDEX messages_due;
CREATE INDEX messages_due ON customer_messages (next_attempt_at) WHERE status IN ('pending', 'failed', 'sending');
CREATE INDEX messages_by_merchant ON customer_messages (tenant_id, merchant_id, id DESC);
CREATE INDEX messages_by_order ON customer_messages (tenant_id, order_id, id DESC) WHERE order_id IS NOT NULL;
CREATE INDEX message_templates_by_merchant ON message_templates (tenant_id, merchant_id, id);

-- ---------------------------------------------------------------------------
-- Partitions. The service runs as app_rw, which has no DDL rights; this keeps last month's to the month
-- after next's partitions in place, serialised so two instances starting together do not collide. Last
-- month's is there for events that arrive late.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ensure_dispatcher_partitions() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER
-- public first and pg_temp last: ensure_monthly_partitions names partitions from parent::text, unqualified.
SET search_path = public, pg_temp
-- Creating a partition locks the parent; a short wait keeps a busy month roll from stalling deliveries.
SET lock_timeout = '500ms'
AS $$
DECLARE
  first_month date := (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month')::date;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('dispatcher.ensure_dispatcher_partitions', 0));
  RETURN ensure_monthly_partitions('webhook_deliveries'::regclass, 'timestamptz', first_month, 4)
       + ensure_monthly_partitions('webhook_attempts'::regclass, 'timestamptz', first_month, 4)
       + ensure_monthly_partitions('customer_messages'::regclass, 'timestamptz', first_month, 4);
END $$;
REVOKE ALL ON FUNCTION ensure_dispatcher_partitions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_dispatcher_partitions() TO app_rw;
DO $$ BEGIN PERFORM ensure_dispatcher_partitions(); END $$;

-- ---------------------------------------------------------------------------
-- Workers list due work across tenants as svc_maintenance, reading only what locates it, then do each
-- piece inside its tenant as app_rw.
-- ---------------------------------------------------------------------------
GRANT SELECT (tenant_id, id, status, failure_streak) ON webhook_endpoints TO svc_maintenance;
GRANT SELECT (tenant_id, id, endpoint_id, status, next_attempt_at) ON webhook_deliveries TO svc_maintenance;
GRANT SELECT (tenant_id, id, status, next_attempt_at) ON customer_messages TO svc_maintenance;
