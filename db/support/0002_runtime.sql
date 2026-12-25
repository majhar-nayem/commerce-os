-- support 0002: what the running service needs on top of the domain's shape (0001).
-- Spec: docs/spec/08-database-design.md §8.24.9 "Runtime additions".
--
--   service principal     support's own work (storefront intake, inbound mail, timers, consumers)
--   tickets               team, follow-up lineage, and the time the next automatic step is due
--   sla_*                 what pauses a clock, when it warns, and pauses measured in business time
--   team_members, team_turns, support_next_in_team   who takes the next ticket of a team
--   support_mailboxes, inbound_emails   where mail arrives, and each email once
--   message_deliveries    sending a reply, leased and repeated under one key (SUP-5, option a)
--   order_refs            order number -> order, from orders.v1; nothing financial (SUP-1)
--   ticket_actions        commands sent to orders for a person, and what became of them (SUP-2)
--   ticket_events         the ticket's timeline

-- ---------------------------------------------------------------------------
-- The service's own principal. A shopper, an email and a timer have no role binding, and an API key per
-- tenant would have to exist before the first email could arrive. So support's own work runs as principal
-- type 'service', which says what it covers in app.service_merchant: one merchant, or 'all' for the
-- tenant. Unset covers nothing (fail closed). It never writes configuration, and the message guard still
-- lets only a signed-in user reply (INV-SUP-3).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION support_bindings(p_configure boolean) RETURNS SETOF uuid
LANGUAGE sql STABLE AS $$
  SELECT b.merchant_id FROM replica_role_bindings b
   WHERE b.tenant_id = app_current_tenant()
     AND b.principal_type = app_current_principal_type()
     AND b.principal_id = app_current_principal()
     AND NOT b.revoked
     AND b.role = ANY (CASE WHEN p_configure THEN ARRAY['support_lead', 'admin']
                            ELSE ARRAY['support_agent', 'support_lead', 'admin'] END)
  UNION ALL
  SELECT CASE WHEN s.scope = 'all' THEN NULL ELSE s.scope::uuid END
    FROM (SELECT nullif(current_setting('app.service_merchant', true), '') AS scope) s
   WHERE app_current_principal_type() = 'service' AND NOT p_configure AND s.scope IS NOT NULL
$$;

-- ---------------------------------------------------------------------------
-- Tickets
-- ---------------------------------------------------------------------------
ALTER TABLE tickets
  ADD COLUMN team             text CHECK (team ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  -- the ticket this one continues: the customer wrote again after it closed (WF-34 A4)
  ADD COLUMN follow_up_of_id  uuid,
  -- pending: when it is solved without an answer; solved: when the reopen window ends and it closes
  ADD COLUMN timer_at         timestamptz,
  ADD CONSTRAINT follow_up_same_merchant FOREIGN KEY (tenant_id, follow_up_of_id, merchant_id)
    REFERENCES tickets (tenant_id, id, merchant_id),
  ADD CONSTRAINT not_a_follow_up_of_itself CHECK (follow_up_of_id <> id),
  ADD CONSTRAINT timer_only_while_waiting CHECK (timer_at IS NULL OR status IN ('pending', 'solved'));
CREATE TRIGGER tickets_lineage BEFORE UPDATE ON tickets
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('follow_up_of_id');

CREATE INDEX tickets_timer ON tickets (timer_at) WHERE timer_at IS NOT NULL;
CREATE UNIQUE INDEX tickets_by_number ON tickets (tenant_id, number);
CREATE INDEX tickets_by_merchant ON tickets (tenant_id, merchant_id, id DESC);
CREATE INDEX tickets_by_follow_up ON tickets (tenant_id, follow_up_of_id) WHERE follow_up_of_id IS NOT NULL;

ALTER TABLE ticket_messages
  -- email only: whether the mail provider authenticated the sender's domain (DMARC)
  ADD COLUMN sender_verified  boolean,
  -- an out-of-office or other automatic answer: kept, but it moves neither the status nor a clock
  ADD COLUMN auto_submitted   boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------
-- SLA (SUP-4). A clock counts business time, so a pause must too. The first version moved the due time by
-- the pause's wall-clock length: a 4-hour clock paused from Friday 16:00 to Monday 10:00 came back due on
-- Thursday morning at 05:00. The service now stores the business time left when it pauses, and computes the
-- new due time from it when it resumes; the database holds it to "never sooner than what was left".
-- ---------------------------------------------------------------------------
ALTER TABLE sla_policies
  ADD COLUMN pause_on_pending  boolean NOT NULL DEFAULT true,
  ADD COLUMN pause_on_hold     boolean NOT NULL DEFAULT true,
  -- a warning when this share of the target is used up
  ADD COLUMN warn_percent      int     NOT NULL DEFAULT 80 CHECK (warn_percent BETWEEN 1 AND 99);
ALTER TABLE sla_clocks
  ADD COLUMN warn_at       timestamptz,
  ADD COLUMN warned_at     timestamptz,
  ADD COLUMN remaining_ms  bigint CHECK (remaining_ms >= 0);       -- business time left, while paused
CREATE INDEX sla_clocks_to_warn ON sla_clocks (warn_at) WHERE status = 'running' AND warned_at IS NULL;
CREATE INDEX sla_clocks_by_ticket ON sla_clocks (tenant_id, ticket_id);

CREATE OR REPLACE FUNCTION sla_clocks_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  resumed boolean := false;
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM sla_clock_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'SLA clock % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'running' AND NEW.status IN ('met', 'paused', 'cancelled') AND now() > OLD.due_at THEN
      RAISE EXCEPTION 'SLA clock % was due at % : it is breached, not %', OLD.id, OLD.due_at, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    CASE NEW.status
      WHEN 'paused' THEN
        NEW.paused_at := now();
        IF NEW.remaining_ms > extract(epoch FROM OLD.due_at - now()) * 1000 + 1 THEN
          RAISE EXCEPTION 'SLA clock % has less time left than that', OLD.id USING ERRCODE = 'check_violation';
        END IF;
      WHEN 'running' THEN                                    -- resumed: the pause does not count
        NEW.paused_seconds := OLD.paused_seconds + greatest(0, floor(extract(epoch FROM now() - OLD.paused_at)))::bigint;  -- 0: this transaction waited for the ticket and is the older one
        IF OLD.remaining_ms IS NULL THEN                     -- around the clock: the due time moves by the pause
          NEW.due_at := OLD.due_at + (now() - OLD.paused_at);
        ELSIF NEW.due_at < now() + (OLD.remaining_ms - 1) * interval '1 millisecond' THEN
          RAISE EXCEPTION 'SLA clock % had more time left than that', OLD.id USING ERRCODE = 'check_violation';
        END IF;
        NEW.paused_at := NULL;
        NEW.remaining_ms := NULL;
        resumed := true;
      WHEN 'breached' THEN
        IF now() < OLD.due_at THEN
          RAISE EXCEPTION 'SLA clock % is not due until %', OLD.id, OLD.due_at USING ERRCODE = 'check_violation';
        END IF;
        NEW.breached_at := now();
      WHEN 'met' THEN
        NEW.stopped_at := now();
      ELSE
        NEW.paused_at := NULL;                               -- cancelled, perhaps while paused
        NEW.remaining_ms := NULL;
    END CASE;
  END IF;
  IF NOT resumed AND (NEW.due_at, NEW.paused_seconds) IS DISTINCT FROM (OLD.due_at, OLD.paused_seconds) THEN
    RAISE EXCEPTION 'SLA clock % due time moves only by pausing', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = OLD.status AND NEW.remaining_ms IS DISTINCT FROM OLD.remaining_ms THEN
    RAISE EXCEPTION 'SLA clock % keeps the time it had left', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.warned_at IS NOT NULL AND NEW.warned_at IS DISTINCT FROM OLD.warned_at THEN
    RAISE EXCEPTION 'SLA clock % warned once already', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Teams. Routing to a team picks one member who holds a live support role over the merchant.
-- ---------------------------------------------------------------------------
CREATE TABLE team_members (
  tenant_id    uuid        NOT NULL,
  merchant_id  uuid        NOT NULL,
  team         text        NOT NULL CHECK (team ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  user_id      uuid        NOT NULL,
  active       boolean     NOT NULL DEFAULT true,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, merchant_id, team, user_id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id)
);
-- Whose turn it was last. The row is also the lock that makes a team's assignments take turns.
CREATE TABLE team_turns (
  tenant_id     uuid  NOT NULL,
  merchant_id   uuid  NOT NULL,
  team          text  NOT NULL,
  last_user_id  uuid,
  PRIMARY KEY (tenant_id, merchant_id, team)
);

-- The member who takes the next ticket, or NULL when nobody can. round_robin goes round in user_id order;
-- least_loaded takes whoever has the fewest live tickets of this merchant, user_id breaking ties. The lock
-- is held until the assignment commits, so two tickets at once never count the same load.
CREATE FUNCTION support_next_in_team(p_merchant uuid, p_team text, p_strategy text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  last   uuid;
  chosen uuid;
BEGIN
  INSERT INTO team_turns AS t (tenant_id, merchant_id, team) VALUES (app_current_tenant(), p_merchant, p_team)
    ON CONFLICT (tenant_id, merchant_id, team) DO UPDATE SET last_user_id = t.last_user_id
    RETURNING last_user_id INTO last;
  SELECT m.user_id INTO chosen
    FROM team_members m
   WHERE m.tenant_id = app_current_tenant() AND m.merchant_id = p_merchant AND m.team = p_team AND m.active
     AND EXISTS (SELECT 1 FROM replica_role_bindings b
                  WHERE b.tenant_id = m.tenant_id AND b.principal_type = 'user' AND b.principal_id = m.user_id
                    AND NOT b.revoked AND b.role IN ('support_agent', 'support_lead', 'admin')
                    AND (b.merchant_id IS NULL OR b.merchant_id = p_merchant))
   ORDER BY CASE WHEN p_strategy = 'least_loaded' THEN
                   (SELECT count(*) FROM tickets k
                     WHERE k.tenant_id = m.tenant_id AND k.merchant_id = p_merchant AND k.assignee_user_id = m.user_id
                       AND k.status IN ('new', 'open', 'pending', 'on_hold')) ELSE 0 END,
            CASE WHEN p_strategy = 'least_loaded' THEN false ELSE coalesce(m.user_id <= last, false) END,
            m.user_id
   LIMIT 1;
  IF chosen IS NOT NULL THEN
    UPDATE team_turns SET last_user_id = chosen
     WHERE tenant_id = app_current_tenant() AND merchant_id = p_merchant AND team = p_team;
  END IF;
  RETURN chosen;
END $$;

-- ---------------------------------------------------------------------------
-- Inbound email. The service makes the address (a random local part under its own mail domain) and the
-- merchant forwards mail to it, so nobody can claim another merchant's address. local_part is unique
-- across tenants because the address is all an email brings to say whose it is.
-- ---------------------------------------------------------------------------
CREATE TABLE support_mailboxes (
  tenant_id    uuid        NOT NULL,
  id           uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id  uuid        NOT NULL,
  local_part   text        NOT NULL UNIQUE CHECK (local_part ~ '^[a-z0-9][a-z0-9-]{7,19}$'),
  name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  active       boolean     NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, id, merchant_id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id)
);
CREATE TRIGGER support_mailboxes_identity BEFORE UPDATE ON support_mailboxes
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'local_part', 'created_at');
CREATE INDEX support_mailboxes_by_merchant ON support_mailboxes (tenant_id, merchant_id);

CREATE TABLE inbound_emails (
  tenant_id     uuid        NOT NULL,
  mailbox_id    uuid        NOT NULL,
  merchant_id   uuid        NOT NULL,
  message_key   bytea       NOT NULL CHECK (octet_length(message_key) = 32),     -- keyed hash of the Message-ID
  ticket_id     uuid        NOT NULL,
  message_id    uuid        NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mailbox_id, message_key),
  FOREIGN KEY (tenant_id, mailbox_id, merchant_id) REFERENCES support_mailboxes (tenant_id, id, merchant_id),
  FOREIGN KEY (tenant_id, ticket_id, message_id) REFERENCES ticket_messages (tenant_id, ticket_id, id)
);

-- ---------------------------------------------------------------------------
-- Outbound email (SUP-5, option a). One row per reply, written with it. The recipient is read from the
-- ticket when it is sent, never copied here.
-- ---------------------------------------------------------------------------
CREATE TABLE message_deliveries (
  tenant_id            uuid        NOT NULL,
  message_id           uuid        NOT NULL,
  ticket_id            uuid        NOT NULL,
  merchant_id          uuid        NOT NULL,
  -- simulated: the sandbox adapter recorded it and sent nothing; skipped: there is no address to send to
  status               text        NOT NULL DEFAULT 'queued'
                                   CHECK (status IN ('queued', 'sent', 'simulated', 'failed', 'skipped')),
  provider             text,
  provider_message_id  text        CHECK (length(provider_message_id) <= 200),
  attempts             int         NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at      timestamptz NOT NULL DEFAULT now(),
  lease_owner          uuid,
  lease_until          timestamptz,
  last_error           text        CHECK (length(last_error) <= 200),
  created_at           timestamptz NOT NULL DEFAULT now(),
  finished_at          timestamptz,
  PRIMARY KEY (tenant_id, message_id),
  FOREIGN KEY (tenant_id, ticket_id, message_id) REFERENCES ticket_messages (tenant_id, ticket_id, id),
  FOREIGN KEY (tenant_id, ticket_id, merchant_id) REFERENCES tickets (tenant_id, id, merchant_id),
  CONSTRAINT lease_complete CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
  CONSTRAINT finished_has_time CHECK ((status = 'queued') = (finished_at IS NULL)),
  CONSTRAINT sent_names_provider CHECK (status NOT IN ('sent', 'simulated') OR provider IS NOT NULL)
);
CREATE INDEX message_deliveries_due ON message_deliveries (next_attempt_at) WHERE status = 'queued';
CREATE INDEX message_deliveries_by_ticket ON message_deliveries (tenant_id, ticket_id);

CREATE FUNCTION message_deliveries_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM ticket_messages
      WHERE tenant_id = NEW.tenant_id AND id = NEW.message_id AND direction = 'outbound' AND sent_by_user_id IS NOT NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'only a reply a person wrote is delivered (INV-SUP-3)' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.status <> 'queued' THEN
    RAISE EXCEPTION 'delivery of message % is already %', OLD.message_id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER message_deliveries_guard BEFORE INSERT OR UPDATE ON message_deliveries
  FOR EACH ROW EXECUTE FUNCTION message_deliveries_guard();
CREATE TRIGGER message_deliveries_identity BEFORE UPDATE ON message_deliveries
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('message_id', 'ticket_id', 'merchant_id', 'created_at');

-- ---------------------------------------------------------------------------
-- Orders, as far as linking and search need them (SUP-1): no amount and no payment status.
-- ---------------------------------------------------------------------------
CREATE TABLE order_refs (
  tenant_id     uuid        NOT NULL,
  order_id      uuid        NOT NULL,
  merchant_id   uuid        NOT NULL,
  order_number  text        NOT NULL CHECK (length(order_number) BETWEEN 1 AND 100),
  customer_id   uuid,                                   -- NULL: a guest's order
  order_status  text        NOT NULL CHECK (order_status ~ '^[a-z_]{1,40}$'),
  placed_at     timestamptz NOT NULL,
  version       bigint      NOT NULL CHECK (version >= 1),
  PRIMARY KEY (tenant_id, order_id)
);
CREATE INDEX order_refs_by_number ON order_refs (tenant_id, merchant_id, order_number);
CREATE INDEX order_refs_by_customer ON order_refs (tenant_id, customer_id, placed_at DESC) WHERE customer_id IS NOT NULL;
CREATE TRIGGER order_refs_identity BEFORE UPDATE ON order_refs
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'order_number', 'customer_id');
CREATE FUNCTION order_refs_forward() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'order % is already at version %', OLD.order_id, OLD.version USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_refs_forward BEFORE UPDATE ON order_refs
  FOR EACH ROW EXECUTE FUNCTION order_refs_forward();

-- ---------------------------------------------------------------------------
-- Actions asked of orders from a ticket (SUP-2). `id` is RequestOrderRefund.source_id, and command_id the
-- envelope's ID, which is how orders' answer finds its way back. The amount is not kept here: orders holds
-- it, and the evidence panel reads it there.
-- ---------------------------------------------------------------------------
CREATE TABLE ticket_action_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO ticket_action_transitions VALUES
  ('requested', 'refused'),                                             -- command.refused
  ('requested', 'pending_approval'), ('requested', 'processing'),       -- refund.requested
  ('requested', 'done'), ('requested', 'failed'), ('requested', 'rejected'),
  ('pending_approval', 'processing'), ('pending_approval', 'rejected'),
  ('pending_approval', 'done'), ('pending_approval', 'failed'),
  ('processing', 'done'), ('processing', 'failed'), ('processing', 'rejected'),
  ('processing', 'refused'),                                            -- cancellation.refused
  ('failed', 'processing'), ('failed', 'done');                         -- orders retried the declined part

CREATE TABLE ticket_actions (
  tenant_id     uuid        NOT NULL,
  id            uuid        NOT NULL DEFAULT uuidv7(),
  ticket_id     uuid        NOT NULL,
  merchant_id   uuid        NOT NULL,
  kind          text        NOT NULL CHECK (kind IN ('refund', 'return', 'cancel')),
  goodwill      boolean     NOT NULL DEFAULT false,
  order_id      uuid        NOT NULL,
  command_id    uuid        NOT NULL,
  requested_by  uuid        NOT NULL,
  status        text        NOT NULL DEFAULT 'requested',
  reason_code   text        CHECK (reason_code ~ '^[a-z][a-z0-9_.]{0,63}$'),   -- why it was refused
  ref_id        uuid,                                                          -- the refund or return in orders
  requested_at  timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, command_id),
  FOREIGN KEY (tenant_id, ticket_id, merchant_id) REFERENCES tickets (tenant_id, id, merchant_id),
  CONSTRAINT action_status_known CHECK (status IN ('requested', 'pending_approval', 'processing', 'done', 'failed',
                                                   'rejected', 'refused'))
);
CREATE INDEX ticket_actions_by_ticket ON ticket_actions (tenant_id, ticket_id);
CREATE INDEX ticket_actions_by_order ON ticket_actions (tenant_id, order_id);
CREATE INDEX ticket_actions_by_ref ON ticket_actions (tenant_id, ref_id) WHERE ref_id IS NOT NULL;

CREATE FUNCTION ticket_actions_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A person decides that money or goods move, and as themselves.
    IF app_current_principal_type() IS DISTINCT FROM 'user' OR NEW.requested_by IS DISTINCT FROM app_current_principal() THEN
      RAISE EXCEPTION 'an action is requested by the signed-in user' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM 1 FROM ticket_links WHERE tenant_id = NEW.tenant_id AND ticket_id = NEW.ticket_id AND kind = 'order'
        AND ref_id = NEW.order_id AND unlinked_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'order % is not linked to ticket %', NEW.order_id, NEW.ticket_id USING ERRCODE = 'check_violation';
    END IF;
    NEW.status := 'requested';
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM ticket_action_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'action % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER ticket_actions_guard BEFORE INSERT OR UPDATE ON ticket_actions
  FOR EACH ROW EXECUTE FUNCTION ticket_actions_guard();
CREATE TRIGGER ticket_actions_identity BEFORE UPDATE ON ticket_actions
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('ticket_id', 'merchant_id', 'kind', 'goodwill', 'order_id',
    'command_id', 'requested_by', 'requested_at');

-- ---------------------------------------------------------------------------
-- The ticket's timeline: who did what. Identifiers and codes only.
-- ---------------------------------------------------------------------------
CREATE TABLE ticket_events (
  tenant_id    uuid        NOT NULL,
  ticket_id    uuid        NOT NULL,
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  merchant_id  uuid        NOT NULL,
  kind         text        NOT NULL CHECK (kind ~ '^[a-z_]{1,40}$'),
  actor        text        NOT NULL CHECK (length(actor) BETWEEN 1 AND 100),
  payload      jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ticket_id, seq),
  FOREIGN KEY (tenant_id, ticket_id, merchant_id) REFERENCES tickets (tenant_id, id, merchant_id)
);

-- ---------------------------------------------------------------------------
-- Help-centre search runs over a merchant's published articles in the query itself. An index would not be
-- used: under row-level security @@ may not run before the policy, as it is not leakproof. The bound keeps
-- one article inside what a tsvector holds [OPEN: OpenSearch, Part 05 §5.14.9].
-- ---------------------------------------------------------------------------
ALTER TABLE article_versions ADD CONSTRAINT article_body_size CHECK (length(body) BETWEEN 1 AND 100000);

-- ---------------------------------------------------------------------------
-- RLS and privileges. The worker finds due work across tenants as svc_maintenance (BYPASSRLS), which reads
-- only the columns that locate it; each piece is then done inside its tenant as app_rw.
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('team_members');
CALL enable_tenant_rls('team_turns');
CALL enable_tenant_rls('support_mailboxes');
CALL enable_tenant_rls('inbound_emails');
CALL enable_tenant_rls('message_deliveries');
CALL enable_tenant_rls('order_refs');
CALL enable_tenant_rls('ticket_actions');
CALL enable_tenant_rls('ticket_events');
CALL enable_support_scope('team_members', true);
CALL enable_support_scope('support_mailboxes', true);
CALL enable_support_scope('team_turns', false);
CALL enable_support_scope('inbound_emails', false);
CALL enable_support_scope('message_deliveries', false);
CALL enable_support_scope('order_refs', false);
CALL enable_support_scope('ticket_actions', false);
CALL enable_support_scope('ticket_events', false);

GRANT SELECT ON ticket_action_transitions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON team_members, team_turns, support_mailboxes, message_deliveries, order_refs, ticket_actions TO app_rw;
GRANT SELECT, INSERT ON inbound_emails, ticket_events TO app_rw;
-- Saving a policy replaces its targets, so one that is no longer listed must go.
GRANT DELETE ON sla_targets TO app_rw;
CREATE POLICY support_scope_delete ON sla_targets AS RESTRICTIVE FOR DELETE
  USING (EXISTS (SELECT 1 FROM sla_policies p WHERE p.tenant_id = sla_targets.tenant_id AND p.id = sla_targets.policy_id
                   AND ((SELECT support_all(true)) OR p.merchant_id = ANY ((SELECT support_merchants(true))::uuid[]))));

GRANT SELECT (tenant_id, id, merchant_id, local_part, active) ON support_mailboxes TO svc_maintenance;
GRANT SELECT (tenant_id, message_id, merchant_id, status, next_attempt_at, lease_until) ON message_deliveries TO svc_maintenance;
GRANT SELECT (tenant_id, id, merchant_id, timer_at) ON tickets TO svc_maintenance;
GRANT SELECT (tenant_id, id, ticket_id, merchant_id, status, due_at, warn_at, warned_at) ON sla_clocks TO svc_maintenance;
