-- support service: tickets, messages, links to money evidence, SLA clocks, routing, macros, help-centre
-- articles and CSAT.
-- Spec: docs/spec/08-database-design.md §8.24.9, docs/spec/05-domain-model.md §5.14.9 (SUP-1..4, INV-SUP-1..5).
--
-- Support stores references to other contexts' records, never copies of them (SUP-1): the evidence panel
-- is a live query. Message bodies, subjects and requester emails are encrypted under the customer's data
-- key (CU-1), so erasure is key destruction. On top of tenant isolation, every table is scoped to the
-- merchants the calling agent's role bindings cover (INV-SUP-5), enforced by row-level security.

CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------------------
-- Merchant scope (INV-SUP-5)
--
-- The service sets app.principal_type and app.principal_id with app.tenant_id at the start of every
-- transaction, from the authenticated user or API key. Unset means no principal, which sees nothing.
-- Background workers (SLA timer, inbound mail) use an API key with its own role binding, so they are
-- scoped by the same rules.
-- ---------------------------------------------------------------------------
CREATE FUNCTION app_current_principal_type() RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT nullif(current_setting('app.principal_type', true), '') $$;

CREATE FUNCTION app_current_principal() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT nullif(current_setting('app.principal_id', true), '')::uuid $$;

-- Merchants covered by the principal's live support bindings; NULL stands for "every merchant".
-- p_configure: only roles that may change routing, SLAs, macros and articles.
CREATE FUNCTION support_bindings(p_configure boolean) RETURNS SETOF uuid
LANGUAGE sql STABLE AS $$
  SELECT b.merchant_id FROM replica_role_bindings b
   WHERE b.tenant_id = app_current_tenant()
     AND b.principal_type = app_current_principal_type()
     AND b.principal_id = app_current_principal()
     AND NOT b.revoked
     AND b.role = ANY (CASE WHEN p_configure THEN ARRAY['support_lead', 'admin']
                            ELSE ARRAY['support_agent', 'support_lead', 'admin'] END)
$$;
CREATE FUNCTION support_all(p_configure boolean) RETURNS boolean
LANGUAGE sql STABLE AS $$ SELECT EXISTS (SELECT 1 FROM support_bindings(p_configure) m WHERE m IS NULL) $$;
CREATE FUNCTION support_merchants(p_configure boolean) RETURNS uuid[]
LANGUAGE sql STABLE AS $$ SELECT coalesce(array_agg(m), '{}') FROM support_bindings(p_configure) m WHERE m IS NOT NULL $$;
CREATE FUNCTION support_any() RETURNS boolean
LANGUAGE sql STABLE AS $$ SELECT EXISTS (SELECT 1 FROM support_bindings(false)) $$;

-- Adds the merchant-scope policies to a table with a merchant_id column. They are RESTRICTIVE, so they
-- narrow the tenant policy instead of widening it. The scope functions sit in scalar subqueries, which
-- the planner runs once per statement (an InitPlan) instead of once per row. The ::uuid[] cast matters:
-- `= ANY ((SELECT ...))` alone parses as the subquery form of ANY and compares a uuid with a uuid[].
-- p_config: configuration tables, where merchant_id NULL means "shared by every merchant in the tenant":
-- any support principal reads shared rows, and only a tenant-wide lead or admin writes them.
CREATE PROCEDURE enable_support_scope(tbl regclass, p_config boolean)
LANGUAGE plpgsql AS $$
DECLARE
  rd text := '(SELECT support_all(false)) OR merchant_id = ANY ((SELECT support_merchants(false))::uuid[])';
  wr text;
BEGIN
  IF p_config THEN
    rd := '(merchant_id IS NULL AND (SELECT support_any())) OR ' || rd;
    wr := '(SELECT support_all(true)) OR merchant_id = ANY ((SELECT support_merchants(true))::uuid[])';
  ELSE
    wr := rd;
  END IF;
  EXECUTE format('CREATE POLICY support_scope_read ON %s AS RESTRICTIVE FOR SELECT USING (%s)', tbl, rd);
  EXECUTE format('CREATE POLICY support_scope_insert ON %s AS RESTRICTIVE FOR INSERT WITH CHECK (%s)', tbl, wr);
  EXECUTE format('CREATE POLICY support_scope_update ON %s AS RESTRICTIVE FOR UPDATE USING (%s) WITH CHECK (%s)',
                 tbl, wr, wr);
END $$;

-- ---------------------------------------------------------------------------
-- Business hours and SLA policies
-- ---------------------------------------------------------------------------
-- The weekly schedule is a multirange of minutes since Monday 00:00 (0 .. 10080) in the hours' own time
-- zone: ranges merge and can never overlap, by construction. Holidays are a date multirange.
CREATE TABLE business_hours (
  tenant_id     uuid            NOT NULL,
  id            uuid            NOT NULL DEFAULT uuidv7(),
  merchant_id   uuid,                                   -- NULL: shared by every merchant in the tenant
  name          text            NOT NULL,
  timezone      text            NOT NULL,
  week_minutes  int4multirange  NOT NULL,
  holidays      datemultirange  NOT NULL DEFAULT '{}',
  updated_at    timestamptz     NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, merchant_id, name),
  CONSTRAINT week_has_hours CHECK (NOT isempty(week_minutes)),
  CONSTRAINT week_within_week CHECK (week_minutes <@ int4multirange(int4range(0, 10080)))
);

CREATE FUNCTION business_hours_valid_zone() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM pg_timezone_names WHERE name = NEW.timezone;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'business hours % : % is not an IANA time zone', NEW.name, NEW.timezone USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER business_hours_valid_zone BEFORE INSERT OR UPDATE OF timezone ON business_hours
  FOR EACH ROW EXECUTE FUNCTION business_hours_valid_zone();

CREATE TABLE sla_policies (
  tenant_id                uuid        NOT NULL,
  id                       uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id              uuid,
  name                     text        NOT NULL,
  business_hours_id        uuid,                                 -- NULL: the clock runs around the clock
  reopen_window_hours      int         NOT NULL DEFAULT 168 CHECK (reopen_window_hours BETWEEN 0 AND 2160),
  auto_solve_pending_days  int         NOT NULL DEFAULT 7 CHECK (auto_solve_pending_days BETWEEN 1 AND 90),
  active                   boolean     NOT NULL DEFAULT true,
  updated_at               timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  FOREIGN KEY (tenant_id, business_hours_id) REFERENCES business_hours (tenant_id, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, merchant_id, name)
);

CREATE TABLE sla_targets (
  tenant_id                uuid  NOT NULL,
  policy_id                uuid  NOT NULL,
  priority                 text  NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  channel                  text  NOT NULL CHECK (channel IN ('email', 'chat', 'web_form', 'phone', 'api')),
  first_response_minutes   int   NOT NULL CHECK (first_response_minutes > 0),
  next_response_minutes    int   NOT NULL CHECK (next_response_minutes > 0),
  resolution_minutes       int   NOT NULL CHECK (resolution_minutes > 0),
  PRIMARY KEY (tenant_id, policy_id, priority, channel),
  FOREIGN KEY (tenant_id, policy_id) REFERENCES sla_policies (tenant_id, id),
  CONSTRAINT response_before_resolution CHECK (first_response_minutes <= resolution_minutes
                                               AND next_response_minutes <= resolution_minutes)
);

-- ---------------------------------------------------------------------------
-- Tickets
-- ---------------------------------------------------------------------------
CREATE TABLE ticket_status_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO ticket_status_transitions VALUES
  ('new', 'open'),
  ('open', 'pending'), ('pending', 'open'),             -- waiting on the customer
  ('open', 'on_hold'), ('on_hold', 'open'),             -- waiting on an internal team or a provider
  ('open', 'solved'), ('pending', 'solved'),            -- pending → solved: auto-solve after N days
  ('solved', 'open'),                                   -- the customer replied inside the reopen window
  ('solved', 'closed'),
  ('new', 'merged'), ('open', 'merged'), ('pending', 'merged'), ('on_hold', 'merged');   -- INV-SUP-2

CREATE TABLE tickets (
  tenant_id                   uuid        NOT NULL,
  id                          uuid        NOT NULL DEFAULT uuidv7(),
  number                      bigint      GENERATED ALWAYS AS IDENTITY,
  merchant_id                 uuid        NOT NULL,
  channel                     text        NOT NULL CHECK (channel IN ('email', 'chat', 'web_form', 'phone', 'api')),
  -- requester: a known customer, or an email address (encrypted, with a keyed hash for lookup)
  requester_customer_id       uuid,
  requester_email_ciphertext  bytea,
  requester_email_hmac        bytea       CHECK (octet_length(requester_email_hmac) = 32),
  pii_key_ref                 text        NOT NULL,              -- the customer's data key (CU-1)
  subject_ciphertext          bytea       NOT NULL,
  status                      text        NOT NULL DEFAULT 'new',
  priority                    text        NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  assignee_user_id            uuid,
  tags                        text[]      NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 20),
  language                    text        CHECK (language ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  sla_policy_id               uuid,
  merged_into_id              uuid,
  first_responded_at          timestamptz,
  solved_at                   timestamptz,
  closed_at                   timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  version                     bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, id, merchant_id),                 -- lets children and merges stay inside one merchant
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  FOREIGN KEY (tenant_id, sla_policy_id) REFERENCES sla_policies (tenant_id, id),
  -- INV-SUP-2: a merge target is a ticket of the same merchant
  FOREIGN KEY (tenant_id, merged_into_id, merchant_id) REFERENCES tickets (tenant_id, id, merchant_id),
  CONSTRAINT ticket_status_known CHECK (status IN ('new', 'open', 'pending', 'on_hold', 'solved', 'closed', 'merged')),
  CONSTRAINT requester_known CHECK (requester_customer_id IS NOT NULL OR requester_email_ciphertext IS NOT NULL),
  CONSTRAINT requester_email_parts CHECK ((requester_email_ciphertext IS NULL) = (requester_email_hmac IS NULL)),
  CONSTRAINT merged_has_target CHECK ((status = 'merged') = (merged_into_id IS NOT NULL)),
  CONSTRAINT not_merged_into_itself CHECK (merged_into_id <> id),
  CONSTRAINT solved_has_time CHECK ((status IN ('solved', 'closed')) = (solved_at IS NOT NULL)),
  CONSTRAINT closed_has_time CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);
CREATE INDEX tickets_queue ON tickets (tenant_id, merchant_id, status, priority, created_at)
  WHERE status IN ('new', 'open', 'pending', 'on_hold');
CREATE INDEX tickets_by_assignee ON tickets (tenant_id, assignee_user_id, status) WHERE assignee_user_id IS NOT NULL;
CREATE INDEX tickets_by_customer ON tickets (tenant_id, requester_customer_id, created_at DESC)
  WHERE requester_customer_id IS NOT NULL;
CREATE INDEX tickets_by_email ON tickets (tenant_id, requester_email_hmac) WHERE requester_email_hmac IS NOT NULL;
CREATE INDEX tickets_merged_into ON tickets (tenant_id, merged_into_id) WHERE merged_into_id IS NOT NULL;

CREATE TRIGGER tickets_identity BEFORE UPDATE ON tickets
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'channel', 'requester_customer_id',
    'requester_email_ciphertext', 'requester_email_hmac', 'pii_key_ref', 'created_at');

-- A new ticket always starts new and unmerged; every later state is reached through the graph.
CREATE FUNCTION tickets_initial_state() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.status := 'new';
  NEW.merged_into_id := NULL;
  NEW.first_responded_at := NULL;
  NEW.solved_at := NULL;
  NEW.closed_at := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER tickets_initial_state BEFORE INSERT ON tickets
  FOR EACH ROW EXECUTE FUNCTION tickets_initial_state();

CREATE FUNCTION tickets_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_status text;
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM ticket_status_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ticket % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'merged' THEN
      -- INV-SUP-2. Lock the target (§8.15) and require it to be live: a merge never points at a merged or
      -- closed ticket, so two tickets merged into each other at the same moment cannot form a cycle.
      SELECT status INTO target_status FROM tickets
       WHERE tenant_id = NEW.tenant_id AND id = NEW.merged_into_id FOR NO KEY UPDATE;
      IF target_status IS NULL OR target_status IN ('merged', 'closed') THEN
        RAISE EXCEPTION 'ticket % cannot be merged into % (%)', OLD.id, NEW.merged_into_id, coalesce(target_status, 'not visible')
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.status = 'solved' THEN
      NEW.solved_at := now();
    ELSIF NEW.status = 'closed' THEN
      NEW.closed_at := now();
    ELSIF OLD.status = 'solved' THEN                       -- reopened
      NEW.solved_at := NULL;
    END IF;
  END IF;
  IF OLD.merged_into_id IS NOT NULL AND NEW.merged_into_id IS DISTINCT FROM OLD.merged_into_id THEN
    RAISE EXCEPTION 'ticket % merge target is permanent (INV-SUP-2)', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.first_responded_at IS NOT NULL AND NEW.first_responded_at IS DISTINCT FROM OLD.first_responded_at THEN
    RAISE EXCEPTION 'ticket % first response time is set once', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER tickets_transition BEFORE UPDATE ON tickets
  FOR EACH ROW EXECUTE FUNCTION tickets_transition();

-- ---------------------------------------------------------------------------
-- Messages (INV-SUP-1, INV-SUP-3, INV-SUP-4)
-- ---------------------------------------------------------------------------
CREATE TABLE ticket_messages (
  tenant_id          uuid        NOT NULL,
  id                 uuid        NOT NULL DEFAULT uuidv7(),
  ticket_id          uuid        NOT NULL,
  merchant_id        uuid        NOT NULL,
  direction          text        NOT NULL CHECK (direction IN ('inbound', 'outbound', 'internal_note')),
  author_type        text        NOT NULL CHECK (author_type IN ('customer', 'agent', 'system')),
  author_id          uuid,                               -- customer or user ID
  drafted_by         text        CHECK (drafted_by ~ '^(ai|user):[0-9a-f-]{36}$'),
  sent_by_user_id    uuid,                               -- the human who sent or wrote it
  body_ciphertext    bytea       NOT NULL,
  body_key_ref       text        NOT NULL,
  body_sha256        bytea       NOT NULL CHECK (octet_length(body_sha256) = 32),
  redactor_version   text        NOT NULL,               -- SUP-3: every body passed the redactor first
  redactions         int         NOT NULL DEFAULT 0 CHECK (redactions >= 0),
  attachments        jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(attachments) = 'array'),
  supersedes_id      uuid,                               -- an edit of an earlier internal note
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, ticket_id, id),
  UNIQUE (tenant_id, supersedes_id),                     -- one successor per message
  FOREIGN KEY (tenant_id, ticket_id, merchant_id) REFERENCES tickets (tenant_id, id, merchant_id),
  FOREIGN KEY (tenant_id, ticket_id, supersedes_id) REFERENCES ticket_messages (tenant_id, ticket_id, id),
  -- INV-SUP-3: every reply has a human author, even when an AI drafted it
  CONSTRAINT outbound_has_human_sender CHECK (direction <> 'outbound'
                                              OR (author_type = 'agent' AND sent_by_user_id IS NOT NULL)),
  CONSTRAINT notes_are_by_agents CHECK (direction <> 'internal_note'
                                        OR (author_type = 'agent' AND sent_by_user_id IS NOT NULL)),
  CONSTRAINT inbound_is_from_outside CHECK (direction <> 'inbound' OR author_type IN ('customer', 'system')),
  CONSTRAINT drafts_are_sent_by_a_person CHECK (drafted_by IS NULL OR sent_by_user_id IS NOT NULL)
);
CREATE INDEX ticket_messages_thread ON ticket_messages (tenant_id, ticket_id, created_at);

CREATE FUNCTION ticket_messages_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st    text;
  prior ticket_messages%ROWTYPE;
BEGIN
  -- Serialised on the ticket (§8.15), so a message cannot land on a ticket being merged or closed.
  SELECT status INTO st FROM tickets WHERE tenant_id = NEW.tenant_id AND id = NEW.ticket_id FOR NO KEY UPDATE;
  IF st IN ('merged', 'closed') THEN
    RAISE EXCEPTION 'ticket % is % : add the message to its target or a follow-up ticket', NEW.ticket_id, st
      USING ERRCODE = 'check_violation';
  END IF;
  -- INV-SUP-3: a person sends replies and writes notes as themselves.
  IF NEW.direction IN ('outbound', 'internal_note') AND (app_current_principal_type() IS DISTINCT FROM 'user'
       OR NEW.sent_by_user_id IS DISTINCT FROM app_current_principal()) THEN
    RAISE EXCEPTION 'ticket % : % is sent by the signed-in user, not on behalf of %', NEW.ticket_id,
      CASE NEW.direction WHEN 'outbound' THEN 'a reply' ELSE 'a note' END,
      coalesce(NEW.sent_by_user_id::text, 'nobody') USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- INV-SUP-1: an edit is a new note that supersedes the old one; sent emails cannot be edited.
  IF NEW.supersedes_id IS NOT NULL THEN
    SELECT * INTO prior FROM ticket_messages WHERE tenant_id = NEW.tenant_id AND id = NEW.supersedes_id;
    IF prior.direction <> 'internal_note' OR NEW.direction <> 'internal_note'
       OR prior.sent_by_user_id IS DISTINCT FROM NEW.sent_by_user_id THEN
      RAISE EXCEPTION 'only the author''s own internal note can be edited' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.direction = 'outbound' THEN
    UPDATE tickets SET first_responded_at = now()
     WHERE tenant_id = NEW.tenant_id AND id = NEW.ticket_id AND first_responded_at IS NULL;
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER ticket_messages_guard BEFORE INSERT ON ticket_messages
  FOR EACH ROW EXECUTE FUNCTION ticket_messages_guard();

-- ---------------------------------------------------------------------------
-- Links to other contexts' records (SUP-1: references, never copies)
-- ---------------------------------------------------------------------------
CREATE TABLE ticket_links (
  tenant_id    uuid        NOT NULL,
  ticket_id    uuid        NOT NULL,
  merchant_id  uuid        NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('order', 'payment_intent', 'order_refund', 'return', 'shipment',
                                                    'exception')),
  ref_id       uuid        NOT NULL,
  linked_by    uuid        NOT NULL,
  linked_at    timestamptz NOT NULL DEFAULT now(),
  unlinked_by  uuid,
  unlinked_at  timestamptz,
  PRIMARY KEY (tenant_id, ticket_id, kind, ref_id),
  FOREIGN KEY (tenant_id, ticket_id, merchant_id) REFERENCES tickets (tenant_id, id, merchant_id),
  CONSTRAINT unlink_parts_together CHECK ((unlinked_by IS NULL) = (unlinked_at IS NULL))
);
CREATE INDEX ticket_links_by_ref ON ticket_links (tenant_id, kind, ref_id) WHERE unlinked_at IS NULL;

CREATE FUNCTION ticket_links_unlink_once() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.unlinked_at IS NOT NULL THEN
    RAISE EXCEPTION 'link % of ticket % was already removed', OLD.ref_id, OLD.ticket_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ticket_links_frozen BEFORE UPDATE ON ticket_links
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'linked_by', 'linked_at');
CREATE TRIGGER ticket_links_unlink_once BEFORE UPDATE ON ticket_links
  FOR EACH ROW EXECUTE FUNCTION ticket_links_unlink_once();

-- ---------------------------------------------------------------------------
-- SLA clocks (SUP-4). Due times are computed by the SlaClock against business hours and stored; the
-- database keeps the clock honest: no early breach, no late "met", and only a pause moves the due time.
-- ---------------------------------------------------------------------------
CREATE TABLE sla_clock_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO sla_clock_transitions VALUES
  ('running', 'paused'), ('paused', 'running'),
  ('running', 'met'), ('running', 'breached'),
  ('running', 'cancelled'), ('paused', 'cancelled');          -- priority changed: replaced by a new clock

CREATE TABLE sla_clocks (
  tenant_id       uuid        NOT NULL,
  id              uuid        NOT NULL DEFAULT uuidv7(),
  ticket_id       uuid        NOT NULL,
  merchant_id     uuid        NOT NULL,
  metric          text        NOT NULL CHECK (metric IN ('first_response', 'next_response', 'resolution')),
  policy_id       uuid        NOT NULL,
  target_minutes  int         NOT NULL CHECK (target_minutes > 0),
  status          text        NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running', 'paused', 'met', 'breached', 'cancelled')),
  started_at      timestamptz NOT NULL DEFAULT now(),
  due_at          timestamptz NOT NULL,
  paused_at       timestamptz,
  paused_seconds  bigint      NOT NULL DEFAULT 0 CHECK (paused_seconds >= 0),
  stopped_at      timestamptz,
  breached_at     timestamptz,
  version         bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, ticket_id, merchant_id) REFERENCES tickets (tenant_id, id, merchant_id),
  FOREIGN KEY (tenant_id, policy_id) REFERENCES sla_policies (tenant_id, id),
  CONSTRAINT due_after_start CHECK (due_at > started_at),
  CONSTRAINT paused_has_time CHECK ((status = 'paused') = (paused_at IS NOT NULL)),
  CONSTRAINT met_has_stop CHECK ((status = 'met') = (stopped_at IS NOT NULL)),
  CONSTRAINT breached_has_time CHECK ((status = 'breached') = (breached_at IS NOT NULL))
);
-- One live clock per ticket and metric; a re-evaluated clock cancels the old one first.
CREATE UNIQUE INDEX sla_clocks_one_live ON sla_clocks (tenant_id, ticket_id, metric) WHERE status IN ('running', 'paused');
CREATE INDEX sla_clocks_due ON sla_clocks (due_at) WHERE status = 'running';

CREATE TRIGGER sla_clocks_identity BEFORE UPDATE ON sla_clocks
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('ticket_id', 'merchant_id', 'metric', 'policy_id',
    'target_minutes', 'started_at');

CREATE FUNCTION sla_clocks_initial_state() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.started_at > now() THEN
    RAISE EXCEPTION 'an SLA clock cannot start in the future' USING ERRCODE = 'check_violation';
  END IF;
  NEW.status := 'running';
  NEW.paused_at := NULL;
  NEW.paused_seconds := 0;
  NEW.stopped_at := NULL;
  NEW.breached_at := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER sla_clocks_initial_state BEFORE INSERT ON sla_clocks
  FOR EACH ROW EXECUTE FUNCTION sla_clocks_initial_state();

CREATE FUNCTION sla_clocks_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  resumed boolean := false;
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM sla_clock_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'SLA clock % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    CASE NEW.status
      WHEN 'paused' THEN
        NEW.paused_at := now();
      WHEN 'running' THEN                                    -- resumed: the pause does not count
        NEW.paused_seconds := OLD.paused_seconds + floor(extract(epoch FROM now() - OLD.paused_at))::bigint;
        NEW.due_at := OLD.due_at + (now() - OLD.paused_at);
        NEW.paused_at := NULL;
        resumed := true;
      WHEN 'breached' THEN
        IF now() < OLD.due_at THEN
          RAISE EXCEPTION 'SLA clock % is not due until %', OLD.id, OLD.due_at USING ERRCODE = 'check_violation';
        END IF;
        NEW.breached_at := now();
      WHEN 'met' THEN
        IF now() > OLD.due_at THEN
          RAISE EXCEPTION 'SLA clock % was due at % : it is breached, not met', OLD.id, OLD.due_at
            USING ERRCODE = 'check_violation';
        END IF;
        NEW.stopped_at := now();
      ELSE
        NULL;
    END CASE;
  END IF;
  IF NOT resumed AND (NEW.due_at, NEW.paused_seconds) IS DISTINCT FROM (OLD.due_at, OLD.paused_seconds) THEN
    RAISE EXCEPTION 'SLA clock % due time moves only by pausing', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER sla_clocks_transition BEFORE UPDATE ON sla_clocks
  FOR EACH ROW EXECUTE FUNCTION sla_clocks_transition();

-- ---------------------------------------------------------------------------
-- Routing rules and macros (configuration; merchant_id NULL = shared across the tenant)
-- ---------------------------------------------------------------------------
CREATE TABLE routing_rules (
  tenant_id       uuid        NOT NULL,
  id              uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id     uuid,
  position        int         NOT NULL CHECK (position >= 1),
  name            text        NOT NULL,
  conditions      jsonb       NOT NULL CHECK (jsonb_typeof(conditions) = 'object'),
  strategy        text        NOT NULL CHECK (strategy IN ('direct', 'round_robin', 'least_loaded')),
  target_team     text,
  target_user_id  uuid,
  active          boolean     NOT NULL DEFAULT true,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  -- evaluated in position order, so routing is deterministic (TicketRouter)
  UNIQUE NULLS NOT DISTINCT (tenant_id, merchant_id, position),
  CONSTRAINT routing_conditions_known CHECK (
    conditions - ARRAY['channel', 'tags', 'customer_group', 'language', 'priority'] = '{}'::jsonb),
  CONSTRAINT routing_target_matches_strategy CHECK (
    (strategy = 'direct' AND target_user_id IS NOT NULL AND target_team IS NULL)
    OR (strategy <> 'direct' AND target_team IS NOT NULL AND target_user_id IS NULL))
);

-- A macro changes the ticket only. Refunds, returns and reships are commands to orders (SUP-2), so no
-- macro action can move money.
CREATE TABLE macros (
  tenant_id      uuid        NOT NULL,
  id             uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id    uuid,
  name           citext      NOT NULL,
  body_template  text        NOT NULL CHECK (length(body_template) <= 20000),
  actions        jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(actions) = 'array'),
  active         boolean     NOT NULL DEFAULT true,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, merchant_id, name),
  CONSTRAINT macro_actions_ticket_only CHECK (NOT jsonb_path_exists(actions,
    '$[*] ? (!(@.type == "set_status" || @.type == "set_priority" || @.type == "add_tag"
              || @.type == "remove_tag" || @.type == "assign"))'))
);

-- ---------------------------------------------------------------------------
-- Help-centre articles: immutable versions, one of which is published
-- ---------------------------------------------------------------------------
CREATE TABLE articles (
  tenant_id          uuid        NOT NULL,
  id                 uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id        uuid,
  locale             text        NOT NULL CHECK (locale ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  slug               text        NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  category           text        NOT NULL,
  status             text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  published_version  int,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, merchant_id, locale, slug),
  CONSTRAINT published_has_version CHECK ((status = 'published') = (published_version IS NOT NULL))
);

CREATE TABLE article_versions (
  tenant_id   uuid        NOT NULL,
  article_id  uuid        NOT NULL,
  version     int         NOT NULL CHECK (version >= 1),
  title       text        NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  body        text        NOT NULL,
  created_by  uuid        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, article_id, version),
  FOREIGN KEY (tenant_id, article_id) REFERENCES articles (tenant_id, id)
);
-- The published version must exist; deferred, because an article and its first version are written together.
ALTER TABLE articles ADD CONSTRAINT published_version_exists
  FOREIGN KEY (tenant_id, id, published_version) REFERENCES article_versions (tenant_id, article_id, version)
  DEFERRABLE INITIALLY DEFERRED;

-- ---------------------------------------------------------------------------
-- CSAT: one response per ticket, once it has been solved
-- ---------------------------------------------------------------------------
CREATE TABLE csat_responses (
  tenant_id           uuid        NOT NULL,
  ticket_id           uuid        NOT NULL,
  merchant_id         uuid        NOT NULL,
  score               smallint    NOT NULL CHECK (score BETWEEN 1 AND 5),
  comment_ciphertext  bytea,
  comment_key_ref     text,
  received_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ticket_id),
  FOREIGN KEY (tenant_id, ticket_id, merchant_id) REFERENCES tickets (tenant_id, id, merchant_id),
  CONSTRAINT comment_parts_together CHECK ((comment_ciphertext IS NULL) = (comment_key_ref IS NULL))
);

CREATE FUNCTION csat_after_solve() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM tickets WHERE tenant_id = NEW.tenant_id AND id = NEW.ticket_id FOR KEY SHARE;
  IF st IS NULL OR st NOT IN ('solved', 'closed') THEN
    RAISE EXCEPTION 'ticket % is % : CSAT is asked only once it is solved', NEW.ticket_id, coalesce(st, 'not visible')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER csat_after_solve BEFORE INSERT ON csat_responses
  FOR EACH ROW EXECUTE FUNCTION csat_after_solve();

-- ---------------------------------------------------------------------------
-- RLS: tenant isolation everywhere, plus merchant scope (INV-SUP-5). Child configuration tables follow
-- their parent: a row is visible when its parent is, and writable when the parent's merchant is in the
-- principal's configuration scope.
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('business_hours');
CALL enable_tenant_rls('sla_policies');
CALL enable_tenant_rls('sla_targets');
CALL enable_tenant_rls('tickets');
CALL enable_tenant_rls('ticket_messages');
CALL enable_tenant_rls('ticket_links');
CALL enable_tenant_rls('sla_clocks');
CALL enable_tenant_rls('routing_rules');
CALL enable_tenant_rls('macros');
CALL enable_tenant_rls('articles');
CALL enable_tenant_rls('article_versions');
CALL enable_tenant_rls('csat_responses');

CALL enable_support_scope('tickets', false);
CALL enable_support_scope('ticket_messages', false);
CALL enable_support_scope('ticket_links', false);
CALL enable_support_scope('sla_clocks', false);
CALL enable_support_scope('csat_responses', false);
CALL enable_support_scope('business_hours', true);
CALL enable_support_scope('sla_policies', true);
CALL enable_support_scope('routing_rules', true);
CALL enable_support_scope('macros', true);
CALL enable_support_scope('articles', true);

CREATE POLICY support_scope_read ON sla_targets AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM sla_policies p WHERE p.tenant_id = sla_targets.tenant_id AND p.id = sla_targets.policy_id));
CREATE POLICY support_scope_insert ON sla_targets AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM sla_policies p WHERE p.tenant_id = sla_targets.tenant_id AND p.id = sla_targets.policy_id
                   AND ((SELECT support_all(true)) OR p.merchant_id = ANY ((SELECT support_merchants(true))::uuid[]))));
CREATE POLICY support_scope_update ON sla_targets AS RESTRICTIVE FOR UPDATE
  USING (EXISTS (SELECT 1 FROM sla_policies p WHERE p.tenant_id = sla_targets.tenant_id AND p.id = sla_targets.policy_id
                   AND ((SELECT support_all(true)) OR p.merchant_id = ANY ((SELECT support_merchants(true))::uuid[]))))
  WITH CHECK (EXISTS (SELECT 1 FROM sla_policies p WHERE p.tenant_id = sla_targets.tenant_id AND p.id = sla_targets.policy_id
                   AND ((SELECT support_all(true)) OR p.merchant_id = ANY ((SELECT support_merchants(true))::uuid[]))));
CREATE POLICY support_scope_read ON article_versions AS RESTRICTIVE FOR SELECT
  USING (EXISTS (SELECT 1 FROM articles a WHERE a.tenant_id = article_versions.tenant_id AND a.id = article_versions.article_id));
CREATE POLICY support_scope_insert ON article_versions AS RESTRICTIVE FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM articles a WHERE a.tenant_id = article_versions.tenant_id AND a.id = article_versions.article_id
                   AND ((SELECT support_all(true)) OR a.merchant_id = ANY ((SELECT support_merchants(true))::uuid[]))));

-- ---------------------------------------------------------------------------
-- Privileges. Messages, article versions and CSAT responses are append-only (INV-SUP-1); nothing is deleted.
-- ---------------------------------------------------------------------------
GRANT SELECT ON ticket_status_transitions, sla_clock_transitions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON business_hours, sla_policies, sla_targets, tickets, ticket_links, sla_clocks,
  routing_rules, macros, articles TO app_rw;
GRANT SELECT, INSERT ON ticket_messages, article_versions, csat_responses TO app_rw;
