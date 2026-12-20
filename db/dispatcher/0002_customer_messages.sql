-- dispatcher service, migration 0002: customer message templates and messages (Part 05 §5.14.10).
-- Spec: docs/spec/08-database-design.md §8.24.10
--
-- A message row never holds the recipient's address or the rendered text: the address is fetched from
-- platform at send time under the customer's key (CU-1), and only its HMAC is kept, for the suppression
-- list. Erasing a customer therefore leaves nothing here to pseudonymise beyond the customer ID.

-- ---------------------------------------------------------------------------
-- Replicas from platform.customers.v1: current marketing consent and erasures. Written by the customer
-- projector (svc_maintenance); an event applies only if it is newer than the stored one.
-- ---------------------------------------------------------------------------
CREATE TABLE replica_consent (
  tenant_id        uuid        NOT NULL,
  customer_id      uuid        NOT NULL,
  channel          text        NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  granted          boolean     NOT NULL,
  source_version   bigint      NOT NULL,
  source_event_id  uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, customer_id, channel)
);

CREATE TABLE replica_erasures (
  tenant_id        uuid        NOT NULL,
  customer_id      uuid        NOT NULL,
  requested_at     timestamptz NOT NULL,
  source_event_id  uuid        NOT NULL,
  PRIMARY KEY (tenant_id, customer_id)
);

CREATE FUNCTION replica_newer_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_version <= OLD.source_version THEN
    RAISE EXCEPTION 'replica % : version % is not newer than %', TG_TABLE_NAME, NEW.source_version, OLD.source_version
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER replica_consent_newer BEFORE UPDATE ON replica_consent FOR EACH ROW EXECUTE FUNCTION replica_newer_only();

-- ---------------------------------------------------------------------------
-- Suppression list: addresses that hard-bounced or complained. Kept by address HMAC, never the address.
-- ---------------------------------------------------------------------------
CREATE TABLE suppressions (
  tenant_id     uuid        NOT NULL,
  channel       text        NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  address_hmac  bytea       NOT NULL CHECK (length(address_hmac) = 32),
  reason        text        NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'manual')),
  message_id    uuid,                                     -- the message that caused it, if any
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, channel, address_hmac)
);

-- ---------------------------------------------------------------------------
-- Templates: one per (merchant scope, key, locale, channel); versions are immutable.
-- ---------------------------------------------------------------------------
-- Variable names a template may declare: lower-case paths, and nothing that names card data or secrets,
-- so no template can ask the renderer for them.
CREATE FUNCTION template_vars_ok(vars text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(bool_and(v ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'
                       AND v !~* '(^|[._])(pan|card_?num(ber)?|cvv2?|cvc2?|password|secret|token|api_key)($|[._])'), true)
    FROM unnest(vars) v
$$;

-- The {{ name }} placeholders a template text uses.
CREATE FUNCTION template_refs(body text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(array_agg(DISTINCT m[1]), '{}')
    FROM regexp_matches(coalesce(body, ''), '\{\{\s*([^}\s]+)\s*\}\}', 'g') m
$$;

CREATE TABLE message_templates (
  tenant_id       uuid        NOT NULL,
  id              uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id     uuid,                                   -- NULL = shared by every merchant
  key             text        NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),   -- e.g. order.confirmation
  locale          text        NOT NULL CHECK (locale ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  channel         text        NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  category        text        NOT NULL CHECK (category IN ('transactional', 'marketing')),
  status          text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
  active_version  int,
  created_by      uuid        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  version         bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, merchant_id, key, locale, channel),
  CONSTRAINT active_has_version CHECK (status <> 'active' OR active_version IS NOT NULL)
);
CREATE TRIGGER message_templates_identity BEFORE UPDATE ON message_templates
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'key', 'locale', 'channel', 'category', 'created_by');

CREATE TABLE message_template_versions (
  tenant_id         uuid        NOT NULL,
  template_id       uuid        NOT NULL,
  version           int         NOT NULL CHECK (version >= 1),
  subject_template  text        CHECK (length(subject_template) <= 300),
  body_template     text        NOT NULL CHECK (length(body_template) BETWEEN 1 AND 100000),
  variables         text[]      NOT NULL DEFAULT '{}' CHECK (template_vars_ok(variables)),
  created_by        uuid        NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, template_id, version),
  FOREIGN KEY (tenant_id, template_id) REFERENCES message_templates (tenant_id, id)
);

ALTER TABLE message_templates ADD CONSTRAINT active_version_exists
  FOREIGN KEY (tenant_id, id, active_version) REFERENCES message_template_versions (tenant_id, template_id, version)
  DEFERRABLE INITIALLY DEFERRED;

-- A version is numbered next after the last, fits its channel, and uses only the variables it declares.
CREATE FUNCTION message_template_versions_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  t       message_templates%ROWTYPE;
  last_v  int;
  unknown text[];
BEGIN
  SELECT * INTO t FROM message_templates
   WHERE tenant_id = NEW.tenant_id AND id = NEW.template_id FOR NO KEY UPDATE;   -- serialises numbering
  IF NOT FOUND THEN
    RAISE EXCEPTION 'template % is not visible in this tenant context', NEW.template_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT max(version) INTO last_v FROM message_template_versions
   WHERE tenant_id = NEW.tenant_id AND template_id = NEW.template_id;
  IF NEW.version <> coalesce(last_v, 0) + 1 THEN
    RAISE EXCEPTION 'template % : next version is %, not %', NEW.template_id, coalesce(last_v, 0) + 1, NEW.version
      USING ERRCODE = 'check_violation';
  END IF;
  IF (t.channel = 'email') <> (NEW.subject_template IS NOT NULL) THEN
    RAISE EXCEPTION 'template % : % %', NEW.template_id, t.channel,
      CASE WHEN t.channel = 'email' THEN 'templates need a subject' ELSE 'templates have no subject' END
      USING ERRCODE = 'check_violation';
  END IF;
  IF t.channel = 'sms' AND length(NEW.body_template) > 1600 THEN
    RAISE EXCEPTION 'template % : an SMS body is at most 1,600 characters', NEW.template_id USING ERRCODE = 'check_violation';
  END IF;
  SELECT array_agg(r) INTO unknown
    FROM unnest(template_refs(NEW.subject_template) || template_refs(NEW.body_template)) r
   WHERE r <> ALL (NEW.variables);
  IF unknown IS NOT NULL THEN
    RAISE EXCEPTION 'template % : placeholders % are not declared variables', NEW.template_id, unknown
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER message_template_versions_check BEFORE INSERT ON message_template_versions
  FOR EACH ROW EXECUTE FUNCTION message_template_versions_check();

-- draft → active → retired; an active template can switch versions. Retired is final.
CREATE FUNCTION message_templates_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND (OLD.status, NEW.status) NOT IN (('draft', 'active'), ('active', 'retired')) THEN
    RAISE EXCEPTION 'template % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'retired' THEN
    RAISE EXCEPTION 'template % is retired', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER message_templates_transition BEFORE UPDATE ON message_templates
  FOR EACH ROW EXECUTE FUNCTION message_templates_transition();

-- ---------------------------------------------------------------------------
-- Customer messages. INV-N-4: at most one per (event, template), so a replayed event never re-sends.
-- ---------------------------------------------------------------------------
CREATE TABLE message_status_transitions (
  from_status text NOT NULL,
  to_status   text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO message_status_transitions VALUES
  ('pending', 'sending'), ('pending', 'suppressed'),
  ('sending', 'sent'), ('sending', 'failed'),
  ('failed', 'sending'), ('failed', 'dead'), ('failed', 'suppressed'),
  ('sent', 'delivered'), ('sent', 'bounced'), ('sent', 'complained'),
  ('delivered', 'complained');                       -- complaints arrive after delivery

CREATE TABLE customer_messages (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  event_occurred_at    timestamptz NOT NULL,          -- partition key; deterministic from the event
  event_id             uuid        NOT NULL,
  event_type           text        NOT NULL,
  merchant_id          uuid        NOT NULL,
  customer_id          uuid        NOT NULL,
  template_id          uuid        NOT NULL,
  template_version     int,                           -- set on insert: the template's active version
  channel              text,                          -- copied from the template on insert
  category             text,                          -- copied from the template on insert
  status               text        NOT NULL DEFAULT 'pending',
  suppression_reason   text        CHECK (suppression_reason IN ('no_consent', 'erased', 'suppressed_address')),
  recipient_hmac       bytea       CHECK (length(recipient_hmac) = 32),   -- set when the send is claimed
  attempt_count        int         NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 10),
  next_attempt_at      timestamptz NOT NULL DEFAULT now(),
  last_error           text        CHECK (length(last_error) <= 1024),
  provider             text,
  provider_message_id  text,
  rendered_sha256      bytea       CHECK (length(rendered_sha256) = 32),
  created_at           timestamptz NOT NULL DEFAULT now(),
  sent_at              timestamptz,
  finished_at          timestamptz,
  PRIMARY KEY (tenant_id, id, event_occurred_at),
  UNIQUE (tenant_id, event_id, template_id, event_occurred_at),                   -- INV-N-4
  FOREIGN KEY (tenant_id, template_id, template_version)
    REFERENCES message_template_versions (tenant_id, template_id, version),
  CONSTRAINT status_known CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'dead', 'delivered', 'bounced',
                                            'complained', 'suppressed')),
  CONSTRAINT suppressed_has_reason CHECK ((status = 'suppressed') = (suppression_reason IS NOT NULL)),
  CONSTRAINT sent_is_evidenced CHECK (status NOT IN ('sent', 'delivered', 'bounced', 'complained')
                                      OR (provider_message_id IS NOT NULL AND sent_at IS NOT NULL
                                          AND recipient_hmac IS NOT NULL AND rendered_sha256 IS NOT NULL))
) PARTITION BY RANGE (event_occurred_at);
CREATE INDEX messages_due ON customer_messages (next_attempt_at) WHERE status IN ('pending', 'failed');
CREATE INDEX messages_by_customer ON customer_messages (tenant_id, customer_id, created_at DESC);
CREATE INDEX messages_by_provider_id ON customer_messages (provider, provider_message_id) WHERE provider_message_id IS NOT NULL;

-- Why a message may not go out to this customer now, or NULL. Locks the consent row FOR SHARE, so a
-- consent change and a send are ordered: the projector's update waits for a send in flight, and a send
-- after it sees the new value. SECURITY DEFINER because FOR SHARE needs more than the app's SELECT;
-- svc_owner is itself subject to RLS, so the tenant context still applies.
CREATE FUNCTION message_block_reason(p_tenant uuid, p_customer uuid, p_channel text, p_category text,
                                     p_recipient_hmac bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  ok boolean;
BEGIN
  IF EXISTS (SELECT 1 FROM replica_erasures WHERE tenant_id = p_tenant AND customer_id = p_customer) THEN
    RETURN 'erased';
  END IF;
  IF p_category = 'marketing' THEN
    SELECT granted INTO ok FROM replica_consent
     WHERE tenant_id = p_tenant AND customer_id = p_customer AND channel = p_channel FOR SHARE;
    IF ok IS NOT TRUE THEN                            -- no entry is no consent
      RETURN 'no_consent';
    END IF;
  END IF;
  IF p_recipient_hmac IS NOT NULL AND EXISTS (
       SELECT 1 FROM suppressions
        WHERE tenant_id = p_tenant AND channel = p_channel AND address_hmac = p_recipient_hmac) THEN
    RETURN 'suppressed_address';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION message_block_reason(uuid, uuid, text, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION message_block_reason(uuid, uuid, text, text, bytea) TO app_rw;

-- A message is born pending, on its template's active version, with the template's channel and category.
-- If it may never go out (erased customer, marketing without consent) it is recorded as suppressed, so
-- the decision is auditable and a replay finds the row and sends nothing.
CREATE FUNCTION customer_messages_initial_state() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  t message_templates%ROWTYPE;
BEGIN
  SELECT * INTO t FROM message_templates WHERE tenant_id = NEW.tenant_id AND id = NEW.template_id FOR SHARE;
  IF NOT FOUND OR t.status <> 'active' THEN
    RAISE EXCEPTION 'template % is not active', NEW.template_id USING ERRCODE = 'check_violation';
  END IF;
  IF t.merchant_id IS NOT NULL AND t.merchant_id <> NEW.merchant_id THEN
    RAISE EXCEPTION 'template % belongs to another merchant', NEW.template_id USING ERRCODE = 'check_violation';
  END IF;
  NEW.template_version := t.active_version;
  NEW.channel := t.channel;
  NEW.category := t.category;
  NEW.status := 'pending';
  NEW.attempt_count := 0;
  NEW.recipient_hmac := NULL;
  NEW.provider := NULL;
  NEW.provider_message_id := NULL;
  NEW.rendered_sha256 := NULL;
  NEW.sent_at := NULL;
  NEW.finished_at := NULL;
  NEW.last_error := NULL;
  NEW.created_at := now();
  NEW.suppression_reason := message_block_reason(NEW.tenant_id, NEW.customer_id, NEW.channel, NEW.category, NULL);
  IF NEW.suppression_reason IS NOT NULL THEN
    NEW.status := 'suppressed';
    NEW.finished_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_messages_initial_state BEFORE INSERT ON customer_messages
  FOR EACH ROW EXECUTE FUNCTION customer_messages_initial_state();

CREATE TRIGGER customer_messages_identity BEFORE UPDATE ON customer_messages
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('event_occurred_at', 'event_id', 'event_type', 'merchant_id',
    'customer_id', 'template_id', 'template_version', 'channel', 'category', 'created_at');

CREATE FUNCTION customer_messages_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  why text;
BEGIN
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
  IF OLD.status NOT IN ('pending', 'sending', 'failed')
     AND (NEW.provider, NEW.provider_message_id, NEW.recipient_hmac, NEW.rendered_sha256)
         IS DISTINCT FROM (OLD.provider, OLD.provider_message_id, OLD.recipient_hmac, OLD.rendered_sha256) THEN
    RAISE EXCEPTION 'message % : the record of what was sent is final', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_messages_transition BEFORE UPDATE ON customer_messages
  FOR EACH ROW EXECUTE FUNCTION customer_messages_transition();

-- ---------------------------------------------------------------------------
-- RLS and grants
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('replica_consent');
CALL enable_tenant_rls('replica_erasures');
CALL enable_tenant_rls('suppressions');
CALL enable_tenant_rls('message_templates');
CALL enable_tenant_rls('message_template_versions');
CALL enable_tenant_rls('customer_messages');

GRANT SELECT ON replica_consent, replica_erasures, message_status_transitions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON replica_consent, replica_erasures TO svc_maintenance;
GRANT SELECT, INSERT ON suppressions, message_template_versions TO app_rw;      -- append-only
GRANT SELECT, INSERT, UPDATE ON message_templates, customer_messages TO app_rw;
-- The trigger adds suppressions as the app role; lifting one is an operator action (svc_maintenance).
GRANT SELECT, DELETE ON suppressions TO svc_maintenance;
