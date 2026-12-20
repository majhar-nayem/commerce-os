-- checkout service: checkout sessions and the durable state of saga S4.
-- Spec: docs/spec/08-database-design.md §8.24.6, docs/spec/05-domain-model.md §5.14.5 and saga S4.
-- Carts live in DynamoDB (Redis adapter self-hosted) and are not authoritative for anything financial;
-- a checkout copies what it needs from the cart and from the frozen quote.
--
-- The orchestrator writes the step row BEFORE calling the step (CK-2), so a restarted orchestrator resumes
-- from this log. The database enforces the saga's shape: legal status moves, the quote frozen once payment
-- starts, the pivot at place_order (CK-3), and "no order means nothing left reserved" (INV-CK-3).

-- ---------------------------------------------------------------------------
-- Checkout status graph, as data (same pattern as payments)
-- ---------------------------------------------------------------------------
CREATE TABLE checkout_status_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO checkout_status_transitions VALUES
  ('open', 'awaiting_payment'),          -- quote frozen, reservations made, intent created
  ('open', 'compensating'),              -- a pre-payment step failed or the shopper left
  ('awaiting_payment', 'open'),          -- payment declined: retry allowed until expiry
  ('awaiting_payment', 'placing_order'), -- payment authorised or captured
  ('awaiting_payment', 'compensating'),
  ('placing_order', 'completed'),        -- the pivot succeeded
  ('placing_order', 'compensating'),     -- only when no order exists (checked against the step log)
  ('compensating', 'abandoned'),
  ('compensating', 'failed'),
  ('compensating', 'expired');

-- ---------------------------------------------------------------------------
-- Checkouts
-- ---------------------------------------------------------------------------
CREATE TABLE checkouts (
  tenant_id                  uuid        NOT NULL,
  id                         uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id                uuid        NOT NULL,
  cart_ref                   text        NOT NULL,                 -- DynamoDB / Redis cart key
  cart_version               bigint      NOT NULL CHECK (cart_version >= 1),  -- the cart version the quote priced
  customer_id                uuid,                                 -- NULL for guests
  idempotency_key            text        NOT NULL,                 -- from the storefront's StartCheckout
  currency                   char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status                     text        NOT NULL DEFAULT 'open',
  -- frozen quote (pricing owns the quote; these are the values the saga acts on)
  quote_id                   uuid,
  quote_hash                 bytea       CHECK (octet_length(quote_hash) = 32),
  quote_total_minor          bigint      CHECK (quote_total_minor >= 0),
  quote_expires_at           timestamptz,
  stored_value_minor         bigint      NOT NULL DEFAULT 0 CHECK (stored_value_minor >= 0),  -- gift cards, credit
  provider_amount_minor      bigint      GENERATED ALWAYS AS (quote_total_minor - stored_value_minor) STORED,
  -- payment as last confirmed by payments (via event, then retrieve; PAY-1)
  payment_intent_id          uuid,
  payment_status_seen        text        CHECK (payment_status_seen IN ('requires_action', 'authorised', 'captured', 'failed')),
  payment_amount_seen_minor  bigint      CHECK (payment_amount_seen_minor >= 0),
  -- outcome
  order_id                   uuid,
  placed_at                  timestamptz,
  failure_reason             text,
  expires_at                 timestamptz NOT NULL,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  version                    bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, order_id),                                                    -- INV-CK-1
  CONSTRAINT checkout_status_known CHECK (status IN ('open', 'awaiting_payment', 'placing_order', 'completed',
                                                     'compensating', 'abandoned', 'failed', 'expired')),
  CONSTRAINT stored_value_within_total CHECK (stored_value_minor <= coalesce(quote_total_minor, 0)),
  CONSTRAINT quote_complete CHECK ((quote_id IS NULL) = (quote_hash IS NULL)
                                   AND (quote_id IS NULL) = (quote_total_minor IS NULL)
                                   AND (quote_id IS NULL) = (quote_expires_at IS NULL)),
  CONSTRAINT payment_needs_quote CHECK (status IN ('open', 'compensating', 'abandoned', 'failed', 'expired')
                                        OR quote_id IS NOT NULL),
  -- INV-CK-2: an order is placed only against a confirmed payment of exactly the provider amount
  CONSTRAINT placing_needs_confirmed_payment CHECK (status NOT IN ('placing_order', 'completed')
    OR provider_amount_minor = 0
    -- coalesce: an unseen payment makes this NULL, and a CHECK only rejects FALSE
    OR coalesce(payment_intent_id IS NOT NULL AND payment_status_seen IN ('authorised', 'captured')
                AND payment_amount_seen_minor = provider_amount_minor, false)),
  CONSTRAINT completed_has_order CHECK ((status = 'completed') = (order_id IS NOT NULL AND placed_at IS NOT NULL)),
  CONSTRAINT ended_has_reason CHECK (status NOT IN ('failed', 'expired') OR failure_reason IS NOT NULL)
);
CREATE INDEX checkouts_to_sweep ON checkouts (expires_at) WHERE status IN ('open', 'awaiting_payment', 'compensating');
CREATE INDEX checkouts_by_intent ON checkouts (tenant_id, payment_intent_id) WHERE payment_intent_id IS NOT NULL;

CREATE TRIGGER checkouts_identity_immutable BEFORE UPDATE ON checkouts
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'cart_ref', 'cart_version', 'customer_id', 'idempotency_key', 'currency');

-- A new checkout always starts open, with no quote, no gift-card value, no payment seen and no order: every
-- later state is reached through the graph below. In particular the quote and stored_value_minor are set
-- by UPDATE while open, where the deferred stored-value sum check below sees them.
CREATE FUNCTION checkouts_initial_state() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.status := 'open';
  NEW.quote_id := NULL;
  NEW.quote_hash := NULL;
  NEW.quote_total_minor := NULL;
  NEW.quote_expires_at := NULL;
  NEW.stored_value_minor := 0;
  NEW.payment_status_seen := NULL;
  NEW.payment_amount_seen_minor := NULL;
  NEW.order_id := NULL;
  NEW.placed_at := NULL;
  NEW.failure_reason := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER checkouts_initial_state BEFORE INSERT ON checkouts
  FOR EACH ROW EXECUTE FUNCTION checkouts_initial_state();

CREATE FUNCTION checkouts_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM checkout_status_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'checkout % cannot move from % to %', OLD.id, OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    -- CK-3: after an ambiguous PlaceOrder, compensate only once the order is known not to exist.
    IF OLD.status = 'placing_order' AND NEW.status = 'compensating'
       AND EXISTS (SELECT 1 FROM checkout_steps s WHERE s.tenant_id = NEW.tenant_id AND s.checkout_id = NEW.id
                     AND s.step = 'place_order' AND s.state <> 'failed') THEN
      RAISE EXCEPTION 'checkout % cannot compensate: place_order has not definitively failed', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- INV-CK-2: the quote must be valid when the pivot starts, by the database's clock as this row changes
  -- (clock_timestamp: now() is when the transaction began and statement_timestamp() when the statement began, and
  -- either may be before the expiry while this statement waited for a row lock). Checked here and not at
  -- completion: once PlaceOrder has started, orders may already have created the order, and CK-3 allows only
  -- forward recovery, so a quote that expires during PlaceOrder must not strand it.
  IF NEW.status = 'placing_order' AND OLD.status <> 'placing_order' AND NEW.quote_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'checkout % quote expired at %: compensate and re-quote instead of placing the order',
      NEW.id, NEW.quote_expires_at USING ERRCODE = 'check_violation';
  END IF;
  -- The quote is frozen once payment starts (M9.3).
  IF OLD.status <> 'open' AND (NEW.quote_id, NEW.quote_hash, NEW.quote_total_minor, NEW.quote_expires_at, NEW.stored_value_minor)
       IS DISTINCT FROM (OLD.quote_id, OLD.quote_hash, OLD.quote_total_minor, OLD.quote_expires_at, OLD.stored_value_minor) THEN
    RAISE EXCEPTION 'checkout % quote is frozen in status %', OLD.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.order_id IS NOT NULL AND NEW.order_id IS DISTINCT FROM OLD.order_id THEN                -- INV-CK-1
    RAISE EXCEPTION 'checkout % already placed order %', OLD.id, OLD.order_id USING ERRCODE = 'check_violation';
  END IF;
  -- The placement time is the database's clock, never the caller's.
  IF NEW.status = 'completed' AND OLD.status <> 'completed' THEN
    NEW.placed_at := now();
  ELSIF NEW.placed_at IS DISTINCT FROM OLD.placed_at THEN
    RAISE EXCEPTION 'checkout % placement time is set by the database when it completes', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER checkouts_transition BEFORE UPDATE ON checkouts
  FOR EACH ROW EXECUTE FUNCTION checkouts_transition();

-- ---------------------------------------------------------------------------
-- Stored-value tenders chosen at checkout (gift cards, store credit). They sum to stored_value_minor.
-- ---------------------------------------------------------------------------
CREATE TABLE checkout_stored_value (
  tenant_id      uuid    NOT NULL,
  checkout_id    uuid    NOT NULL,
  account_id     uuid    NOT NULL,             -- pricing stored_value_accounts.id
  amount_minor   bigint  NOT NULL CHECK (amount_minor > 0),
  PRIMARY KEY (tenant_id, checkout_id, account_id),
  FOREIGN KEY (tenant_id, checkout_id) REFERENCES checkouts (tenant_id, id)
);

CREATE FUNCTION checkout_stored_value_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cid      uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  declared bigint;
  actual   bigint;
BEGIN
  -- Lock the checkout first (§8.15 write-skew rule), then compare.
  SELECT stored_value_minor INTO declared FROM checkouts WHERE tenant_id = NEW.tenant_id AND id = cid FOR NO KEY UPDATE;
  SELECT coalesce(sum(amount_minor), 0) INTO actual FROM checkout_stored_value
   WHERE tenant_id = NEW.tenant_id AND checkout_id = cid;
  IF declared IS DISTINCT FROM actual THEN
    RAISE EXCEPTION 'checkout % stored-value tenders sum to % but % is declared', cid, actual, declared
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
-- The tenders are part of the frozen quote: once payment starts, no card is swapped for another (M9.3).
CREATE FUNCTION checkout_stored_value_frozen() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM checkouts WHERE tenant_id = NEW.tenant_id AND id = NEW.checkout_id FOR NO KEY UPDATE;
  IF st <> 'open' THEN
    RAISE EXCEPTION 'checkout % stored-value tenders are frozen in status %', NEW.checkout_id, st
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER checkout_stored_value_frozen BEFORE INSERT OR UPDATE ON checkout_stored_value
  FOR EACH ROW EXECUTE FUNCTION checkout_stored_value_frozen();

CREATE CONSTRAINT TRIGGER checkout_stored_value_balance AFTER INSERT OR UPDATE ON checkout_stored_value
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION checkout_stored_value_balance('checkout_id');
CREATE CONSTRAINT TRIGGER checkouts_stored_value_balance AFTER INSERT OR UPDATE OF stored_value_minor ON checkouts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION checkout_stored_value_balance('id');

-- ---------------------------------------------------------------------------
-- Saga step log: one row per step, written before the call (CK-2).
-- ---------------------------------------------------------------------------
CREATE TABLE checkout_steps (
  tenant_id         uuid        NOT NULL,
  checkout_id       uuid        NOT NULL,
  step              text        NOT NULL CHECK (step IN (
                      'quote', 'reserve_stock', 'reserve_promotions', 'reserve_stored_value', 'create_payment_intent',
                      'place_order',                                                    -- the pivot (CK-3)
                      'confirm_stock', 'redeem_promotions', 'redeem_stored_value')),
  state             text        NOT NULL DEFAULT 'started'
                                CHECK (state IN ('started', 'succeeded', 'failed', 'unknown', 'compensating', 'compensated')),
  idempotency_key   text        NOT NULL,
  attempts          int         NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  remote_ref        text,                        -- reservation ID, intent ID, order ID ... returned by the step
  error_code        text,
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  compensated_at    timestamptz,
  PRIMARY KEY (tenant_id, checkout_id, step),
  FOREIGN KEY (tenant_id, checkout_id) REFERENCES checkouts (tenant_id, id),
  -- every downstream call uses this key, so a retried step can never act twice (INV-PAY-2, INV-STK-3)
  CONSTRAINT step_key_derived CHECK (idempotency_key = 'checkout:' || checkout_id || ':' || step),
  CONSTRAINT only_reservations_compensate CHECK (state NOT IN ('compensating', 'compensated')
    OR step IN ('reserve_stock', 'reserve_promotions', 'reserve_stored_value', 'create_payment_intent')),
  CONSTRAINT compensated_has_time CHECK ((state = 'compensated') = (compensated_at IS NOT NULL)),
  CONSTRAINT failed_has_error CHECK (state NOT IN ('failed', 'unknown') OR error_code IS NOT NULL)
);

CREATE TABLE checkout_step_transitions (
  from_state  text NOT NULL,
  to_state    text NOT NULL,
  PRIMARY KEY (from_state, to_state)
);
INSERT INTO checkout_step_transitions VALUES
  ('started', 'succeeded'), ('started', 'failed'), ('started', 'unknown'),
  ('unknown', 'succeeded'), ('unknown', 'failed'), ('unknown', 'unknown'),   -- retried with the same key
  ('failed', 'started'),                                                       -- retry after a definite failure
  ('succeeded', 'compensating'), ('unknown', 'compensating'),                  -- an unknown reservation is undone too
  ('compensating', 'compensating'), ('compensating', 'compensated');

CREATE FUNCTION checkout_steps_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ck_status text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.state <> OLD.state OR NEW.state IN ('unknown', 'compensating') THEN
      PERFORM 1 FROM checkout_step_transitions WHERE from_state = OLD.state AND to_state = NEW.state;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'step % of checkout % cannot move from % to %', OLD.step, OLD.checkout_id, OLD.state, NEW.state
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW.state <> OLD.state AND NEW.state IN ('started', 'unknown') THEN
      NEW.attempts := OLD.attempts + 1;
    END IF;
  END IF;
  -- Steps of one checkout are serialised on the checkout row (§8.15).
  SELECT status INTO ck_status FROM checkouts
   WHERE tenant_id = NEW.tenant_id AND id = NEW.checkout_id FOR NO KEY UPDATE;
  -- INV-CK-3 is checked when a checkout ends; after that its step log is closed, so nothing can be
  -- reserved behind the check. A completed checkout only finishes its post-pivot steps.
  IF ck_status IN ('abandoned', 'failed', 'expired') THEN
    RAISE EXCEPTION 'checkout % has ended as %: its steps are closed', NEW.checkout_id, ck_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF ck_status = 'completed' AND NEW.step NOT IN ('confirm_stock', 'redeem_promotions', 'redeem_stored_value') THEN
    RAISE EXCEPTION 'checkout % is completed: only post-pivot steps may run, not %', NEW.checkout_id, NEW.step
      USING ERRCODE = 'check_violation';
  END IF;
  -- CK-3: no compensation once the pivot has succeeded.
  IF NEW.state = 'compensating' AND EXISTS (
       SELECT 1 FROM checkout_steps s WHERE s.tenant_id = NEW.tenant_id AND s.checkout_id = NEW.checkout_id
          AND s.step = 'place_order' AND s.state = 'succeeded') THEN
    RAISE EXCEPTION 'checkout % is past the pivot: forward recovery only', NEW.checkout_id
      USING ERRCODE = 'check_violation';
  END IF;
  -- The pivot runs only while placing the order; post-pivot steps only after it succeeded.
  IF NEW.step = 'place_order' AND NEW.state = 'started' AND ck_status <> 'placing_order' THEN
    RAISE EXCEPTION 'checkout % cannot place an order in status %', NEW.checkout_id, ck_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.step IN ('confirm_stock', 'redeem_promotions', 'redeem_stored_value') AND NOT EXISTS (
       SELECT 1 FROM checkout_steps s WHERE s.tenant_id = NEW.tenant_id AND s.checkout_id = NEW.checkout_id
          AND s.step = 'place_order' AND s.state = 'succeeded') THEN
    RAISE EXCEPTION 'step % of checkout % runs only after place_order succeeded', NEW.step, NEW.checkout_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state IN ('succeeded', 'failed', 'unknown') AND (TG_OP = 'INSERT' OR NEW.state <> OLD.state) THEN
    NEW.finished_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER checkout_steps_guard BEFORE INSERT OR UPDATE ON checkout_steps
  FOR EACH ROW EXECUTE FUNCTION checkout_steps_guard();

-- INV-CK-3: a checkout that ends without an order has undone every reservation it made. Checked at
-- commit, so the final compensation and the status change can share one transaction.
CREATE FUNCTION checkout_end_released() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  open_steps text;
BEGIN
  SELECT string_agg(step || '=' || state, ', ' ORDER BY step) INTO open_steps
    FROM checkout_steps
   WHERE tenant_id = NEW.tenant_id AND checkout_id = NEW.id
     AND step IN ('reserve_stock', 'reserve_promotions', 'reserve_stored_value', 'create_payment_intent')
     AND state NOT IN ('failed', 'compensated');
  IF open_steps IS NOT NULL THEN
    RAISE EXCEPTION 'checkout % cannot end as % with reservations outstanding: %', NEW.id, NEW.status, open_steps
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER checkout_end_released AFTER UPDATE OF status ON checkouts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status IN ('abandoned', 'failed', 'expired'))
  EXECUTE FUNCTION checkout_end_released();

-- ---------------------------------------------------------------------------
-- RLS and privileges. The step log is never deleted (it is the saga's audit trail), and stored-value
-- tenders are never deleted (the deferred sum check fires on insert and update; set the checkout's
-- stored_value_minor and the tender amounts instead).
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('checkouts');
CALL enable_tenant_rls('checkout_stored_value');
CALL enable_tenant_rls('checkout_steps');

GRANT SELECT ON checkout_status_transitions, checkout_step_transitions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON checkouts, checkout_steps, checkout_stored_value TO app_rw;
