-- orders service: first-party orders, returns and order refunds.
-- Spec: docs/spec/08-database-design.md §8.24.7, docs/spec/05-domain-model.md §5.14.7, sagas S5 and S6.
-- (ingestion's `orders` table is different: a read-only import of orders from external order sources.)
--
-- Orders are created only by checkout's PlaceOrder, idempotent per checkout. Lines and tenders are frozen
-- from the quote. Payment and fulfilment status are DERIVED from tenders and lines by trigger, never
-- written by the application, so they cannot drift from the facts (INV-O-6). Orders computes what to
-- refund; payments executes it (ADR-003).

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
CREATE TABLE order_status_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO order_status_transitions VALUES
  ('placed', 'cancellation_pending'),     -- S5 started: voids and refunds in flight
  ('cancellation_pending', 'cancelled'),  -- every effect observed, no money held
  ('placed', 'completed');                -- fulfilled and the return window closed

CREATE TABLE orders (
  tenant_id                    uuid        NOT NULL,
  id                           uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id                  uuid        NOT NULL,
  checkout_id                  uuid        NOT NULL,
  order_number                 text        NOT NULL CHECK (order_number ~ '^[A-Z0-9-]{4,32}$'),
  customer_id                  uuid,
  currency                     char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  quote_id                     uuid        NOT NULL,
  quote_hash                   bytea       NOT NULL CHECK (octet_length(quote_hash) = 32),
  tax_inclusive                boolean     NOT NULL,
  subtotal_minor               bigint      NOT NULL CHECK (subtotal_minor >= 0),
  discount_minor               bigint      NOT NULL CHECK (discount_minor <= 0),
  shipping_minor               bigint      NOT NULL CHECK (shipping_minor >= 0),
  shipping_tax_minor           bigint      NOT NULL CHECK (shipping_tax_minor >= 0),
  tax_minor                    bigint      NOT NULL CHECK (tax_minor >= 0),
  total_minor                  bigint      NOT NULL CHECK (total_minor >= 0),
  -- shipping address encrypted under the customer's data key (CU-1); NULL for digital-only orders
  shipping_address_ciphertext  bytea,
  address_key_ref              text,
  order_status                 text        NOT NULL DEFAULT 'placed'
                               CHECK (order_status IN ('placed', 'cancellation_pending', 'cancelled', 'completed')),
  payment_status               text        NOT NULL DEFAULT 'pending'
                               CHECK (payment_status IN ('pending', 'authorised', 'partially_captured', 'captured',
                                                         'partially_refunded', 'refunded', 'voided')),
  fulfilment_status            text        NOT NULL DEFAULT 'unfulfilled'
                               CHECK (fulfilment_status IN ('unfulfilled', 'partially_fulfilled', 'fulfilled',
                                                            'returned_partially', 'returned')),
  placed_at                    timestamptz NOT NULL DEFAULT now(),
  cancelled_at                 timestamptz,
  completed_at                 timestamptz,
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  version                      bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, checkout_id),                       -- PlaceOrder is idempotent per checkout (INV-CK-1)
  UNIQUE (tenant_id, merchant_id, order_number),
  UNIQUE (tenant_id, id, tax_inclusive),                 -- lets lines inherit the tax mode
  CONSTRAINT order_discount_floor CHECK (subtotal_minor + discount_minor >= 0),
  CONSTRAINT order_total_formula CHECK (total_minor = subtotal_minor + discount_minor + shipping_minor
    + CASE WHEN tax_inclusive THEN 0 ELSE tax_minor END),
  CONSTRAINT address_parts_together CHECK ((shipping_address_ciphertext IS NULL) = (address_key_ref IS NULL)),
  CONSTRAINT cancelled_has_time CHECK ((order_status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT completed_has_time CHECK ((order_status = 'completed') = (completed_at IS NOT NULL))
);
CREATE INDEX orders_by_customer ON orders (tenant_id, customer_id, placed_at DESC) WHERE customer_id IS NOT NULL;
CREATE INDEX orders_open ON orders (tenant_id, merchant_id, placed_at) WHERE order_status IN ('placed', 'cancellation_pending');

-- INV-O-2: everything priced at placement is frozen. Edits go through order_adjustments.
CREATE TRIGGER orders_frozen BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'checkout_id', 'order_number', 'customer_id',
    'currency', 'quote_id', 'quote_hash', 'tax_inclusive', 'subtotal_minor', 'discount_minor', 'shipping_minor',
    'shipping_tax_minor', 'tax_minor', 'total_minor', 'placed_at');

-- A new order always starts placed, pending and unfulfilled; the derived columns follow its tenders and lines.
CREATE FUNCTION orders_initial_state() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.order_status := 'placed';
  NEW.payment_status := 'pending';
  NEW.fulfilment_status := 'unfulfilled';
  NEW.cancelled_at := NULL;
  NEW.completed_at := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER orders_initial_state BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_initial_state();

-- INV-O-6: the application never writes the derived statuses. The WHEN clause sees the statement's role,
-- so the derivation trigger (SECURITY DEFINER, runs as the owner) passes and app_rw members do not.
CREATE FUNCTION orders_refuse_derived_status_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'order % payment and fulfilment status are derived from its tenders and lines (INV-O-6)', OLD.id
    USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER orders_00_derived_status_guard BEFORE UPDATE OF payment_status, fulfilment_status ON orders
  FOR EACH ROW
  WHEN (pg_has_role(current_user, 'app_rw', 'MEMBER')
        AND (NEW.payment_status, NEW.fulfilment_status) IS DISTINCT FROM (OLD.payment_status, OLD.fulfilment_status))
  EXECUTE FUNCTION orders_refuse_derived_status_write();

CREATE FUNCTION orders_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  fulfilled bigint;
  held      bigint;
BEGIN
  IF NEW.order_status <> OLD.order_status THEN
    PERFORM 1 FROM order_status_transitions WHERE from_status = OLD.order_status AND to_status = NEW.order_status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'order % cannot move from % to %', OLD.id, OLD.order_status, NEW.order_status
        USING ERRCODE = 'check_violation';
    END IF;
    -- INV-O-4. The order row is locked by this UPDATE; a concurrent fulfilment locks it too (order_lines_progress).
    IF NEW.order_status IN ('cancellation_pending', 'cancelled') THEN
      SELECT coalesce(sum(fulfilled_qty), 0) INTO fulfilled FROM order_lines
       WHERE tenant_id = NEW.tenant_id AND order_id = NEW.id;
      IF fulfilled > 0 THEN
        RAISE EXCEPTION 'order % has % fulfilled unit(s): it can no longer be cancelled, only returned (INV-O-4)', NEW.id, fulfilled
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    -- S5: never cancelled with money still held.
    IF NEW.order_status = 'cancelled' THEN
      SELECT coalesce(sum(CASE WHEN voided THEN captured_minor ELSE authorised_minor END - refunded_minor), 0)
        INTO held FROM order_tenders WHERE tenant_id = NEW.tenant_id AND order_id = NEW.id;
      IF held > 0 THEN
        RAISE EXCEPTION 'order % still holds % of the shopper''s money: void or refund it before cancelling', NEW.id, held
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.cancelled_at := now();
    END IF;
    IF NEW.order_status = 'completed' THEN
      IF NEW.fulfilment_status IN ('unfulfilled', 'partially_fulfilled') THEN
        RAISE EXCEPTION 'order % is not fulfilled', NEW.id USING ERRCODE = 'check_violation';
      END IF;
      NEW.completed_at := now();
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER orders_transition BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_transition();

-- ---------------------------------------------------------------------------
-- Lines (frozen from the quote) and their progress counters
-- ---------------------------------------------------------------------------
CREATE TABLE order_lines (
  tenant_id         uuid    NOT NULL,
  order_id          uuid    NOT NULL,
  line_no           int     NOT NULL CHECK (line_no >= 1),
  tax_inclusive     boolean NOT NULL,
  variant_id        uuid    NOT NULL,
  sku               text    NOT NULL,
  title             text    NOT NULL,
  quantity          int     NOT NULL CHECK (quantity >= 1),
  unit_price_minor  bigint  NOT NULL CHECK (unit_price_minor >= 0),
  subtotal_minor    bigint  NOT NULL,
  discount_minor    bigint  NOT NULL CHECK (discount_minor <= 0),
  tax_minor         bigint  NOT NULL CHECK (tax_minor >= 0),
  total_minor       bigint  NOT NULL,
  fulfilled_qty     int     NOT NULL DEFAULT 0 CHECK (fulfilled_qty >= 0),
  cancelled_qty     int     NOT NULL DEFAULT 0 CHECK (cancelled_qty >= 0),
  returned_qty      int     NOT NULL DEFAULT 0 CHECK (returned_qty >= 0),
  PRIMARY KEY (tenant_id, order_id, line_no),
  FOREIGN KEY (tenant_id, order_id, tax_inclusive) REFERENCES orders (tenant_id, id, tax_inclusive),
  CONSTRAINT line_subtotal CHECK (subtotal_minor = unit_price_minor * quantity),
  CONSTRAINT line_not_negative CHECK (subtotal_minor + discount_minor >= 0),
  CONSTRAINT line_total_formula CHECK (total_minor = subtotal_minor + discount_minor
    + CASE WHEN tax_inclusive THEN 0 ELSE tax_minor END),
  CONSTRAINT fulfil_within_ordered CHECK (fulfilled_qty + cancelled_qty <= quantity),   -- INV-F-1
  CONSTRAINT returned_within_fulfilled CHECK (returned_qty <= fulfilled_qty)            -- INV-O-3
  -- refunded per line = Σ order_refund_lines, checked against total_minor there (INV-O-3)
);

CREATE TRIGGER order_lines_frozen BEFORE UPDATE ON order_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('tax_inclusive', 'variant_id', 'sku', 'title', 'quantity',
    'unit_price_minor', 'subtotal_minor', 'discount_minor', 'tax_minor', 'total_minor');

CREATE FUNCTION order_lines_progress() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  IF NEW.fulfilled_qty < OLD.fulfilled_qty OR NEW.returned_qty < OLD.returned_qty
     OR NEW.cancelled_qty < OLD.cancelled_qty THEN
    RAISE EXCEPTION 'order % line % progress counters never decrease', NEW.order_id, NEW.line_no
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.fulfilled_qty > OLD.fulfilled_qty THEN
    -- §8.15: lock the order first, so a cancellation and a shipment cannot both pass (INV-O-4).
    SELECT order_status INTO st FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id FOR NO KEY UPDATE;
    IF st IN ('cancellation_pending', 'cancelled') THEN
      RAISE EXCEPTION 'order % is % : nothing more can be fulfilled (INV-O-4)', NEW.order_id, st
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_lines_progress BEFORE UPDATE ON order_lines
  FOR EACH ROW EXECUTE FUNCTION order_lines_progress();

-- ---------------------------------------------------------------------------
-- Tenders (M9.9). Amounts are frozen; authorised/captured/refunded/voided move only through
-- orders_apply_payment, which de-duplicates payments and stored-value events (INV-O-6). The app role
-- cannot UPDATE.
-- ---------------------------------------------------------------------------
CREATE TABLE order_tenders (
  tenant_id                uuid    NOT NULL,
  order_id                 uuid    NOT NULL,
  tender_index             int     NOT NULL CHECK (tender_index >= 1),
  kind                     text    NOT NULL CHECK (kind IN ('provider', 'stored_value')),
  payment_intent_id        uuid,
  stored_value_account_id  uuid,
  amount_minor             bigint  NOT NULL CHECK (amount_minor > 0),
  authorised_minor         bigint  NOT NULL DEFAULT 0 CHECK (authorised_minor >= 0),
  captured_minor           bigint  NOT NULL DEFAULT 0 CHECK (captured_minor >= 0),
  refunded_minor           bigint  NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  voided                   boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, order_id, tender_index),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  UNIQUE (tenant_id, payment_intent_id),
  CONSTRAINT tender_ref_matches_kind CHECK (
    (kind = 'provider' AND payment_intent_id IS NOT NULL AND stored_value_account_id IS NULL)
    OR (kind = 'stored_value' AND stored_value_account_id IS NOT NULL AND payment_intent_id IS NULL)),
  CONSTRAINT authorised_within_amount CHECK (authorised_minor <= amount_minor),
  CONSTRAINT captured_within_authorised CHECK (captured_minor <= authorised_minor),
  CONSTRAINT refunded_within_captured CHECK (refunded_minor <= captured_minor),         -- INV-O-3
  -- stored value is redeemed at placement (checkout's post-pivot step), so it is captured in full
  CONSTRAINT stored_value_settled CHECK (kind <> 'stored_value' OR (authorised_minor = amount_minor
                                                                    AND captured_minor = amount_minor AND NOT voided))
);

CREATE FUNCTION orders_apply_payment(p_event_id text, p_order_id uuid, p_tender_index int, p_kind text, p_amount_minor bigint)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t_kind text;
BEGIN
  IF p_kind NOT IN ('authorised', 'captured', 'refunded', 'voided') THEN
    RAISE EXCEPTION 'unknown payment event kind %', p_kind USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Amounts are positive, except a void, which carries none: a negative capture or refund would silently
  -- rewrite the money record (lower a capture, undo a refund).
  IF (p_kind = 'voided' AND p_amount_minor <> 0) OR (p_kind <> 'voided' AND NOT p_amount_minor > 0) THEN
    RAISE EXCEPTION 'payment event % of kind % has amount %: % amounts must be %', p_event_id, p_kind, p_amount_minor,
      p_kind, CASE WHEN p_kind = 'voided' THEN '0' ELSE 'positive' END USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT kind INTO t_kind FROM order_tenders
   WHERE tenant_id = app_current_tenant() AND order_id = p_order_id AND tender_index = p_tender_index
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tender % of order % is not visible in the current tenant context', p_tender_index, p_order_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Provider tenders follow payments' events. A gift-card or credit tender was redeemed in full at placement,
  -- so the only later fact is a refund back to it, reported by pricing's stored-value ledger.
  IF t_kind = 'stored_value' AND p_kind <> 'refunded' THEN
    RAISE EXCEPTION 'tender % of order % is stored value: only refunds apply, not %', p_tender_index, p_order_id, p_kind
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO inbox_messages (consumer, message_id)
  VALUES (CASE t_kind WHEN 'provider' THEN 'orders.payments' ELSE 'orders.stored_value' END, p_event_id)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RETURN false;                                    -- already applied: replays are harmless
  END IF;
  UPDATE order_tenders
     -- authorisation only grows (incremental authorisation); a late or out-of-order lower figure never
     -- undoes a capture, and a reversal arrives as 'voided'
     SET authorised_minor = CASE WHEN p_kind = 'authorised' THEN greatest(authorised_minor, p_amount_minor)
                                 ELSE authorised_minor END,
         captured_minor   = captured_minor + CASE WHEN p_kind = 'captured' THEN p_amount_minor ELSE 0 END,
         refunded_minor   = refunded_minor + CASE WHEN p_kind = 'refunded' THEN p_amount_minor ELSE 0 END,
         voided           = voided OR p_kind = 'voided'
   WHERE tenant_id = app_current_tenant() AND order_id = p_order_id AND tender_index = p_tender_index;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION orders_apply_payment(text, uuid, int, text, bigint) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Derived payment and fulfilment status. Runs as the owner (so the guard above lets it through).
-- ---------------------------------------------------------------------------
CREATE FUNCTION orders_derive_status() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t   record;
  l   record;
  ps  text;
  fs  text;
BEGIN
  SELECT count(*) FILTER (WHERE kind = 'provider')                                AS providers,
         coalesce(sum(amount_minor), 0)                                           AS amount,
         coalesce(sum(amount_minor) FILTER (WHERE kind = 'provider'), 0)          AS provider_amount,
         coalesce(sum(authorised_minor) FILTER (WHERE kind = 'provider'), 0)      AS provider_authorised,
         coalesce(sum(captured_minor) FILTER (WHERE kind = 'provider'), 0)        AS provider_captured,
         coalesce(sum(captured_minor), 0)                                         AS captured,
         coalesce(sum(refunded_minor), 0)                                         AS refunded,
         coalesce(bool_and(voided) FILTER (WHERE kind = 'provider'), false)       AS all_voided
    INTO t FROM order_tenders WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id;
  ps := CASE
          WHEN t.providers > 0 AND t.all_voided AND t.provider_captured = 0 THEN 'voided'
          WHEN t.refunded > 0 AND t.refunded = t.captured                  THEN 'refunded'
          WHEN t.refunded > 0                                              THEN 'partially_refunded'
          WHEN t.amount > 0 AND t.captured = t.amount                      THEN 'captured'
          WHEN t.provider_captured > 0                                     THEN 'partially_captured'
          WHEN t.providers > 0 AND t.provider_authorised = t.provider_amount THEN 'authorised'
          ELSE 'pending'
        END;
  SELECT coalesce(sum(quantity - cancelled_qty), 0) AS needed, coalesce(sum(fulfilled_qty), 0) AS fulfilled,
         coalesce(sum(returned_qty), 0) AS returned
    INTO l FROM order_lines WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id;
  fs := CASE
          WHEN l.returned > 0 AND l.returned = l.fulfilled THEN 'returned'
          WHEN l.returned > 0                              THEN 'returned_partially'
          WHEN l.fulfilled = 0                             THEN 'unfulfilled'
          WHEN l.fulfilled >= l.needed                     THEN 'fulfilled'
          ELSE 'partially_fulfilled'
        END;
  UPDATE orders SET payment_status = ps, fulfilment_status = fs
   WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id
     AND (payment_status, fulfilment_status) IS DISTINCT FROM (ps, fs);
  RETURN NULL;
END $$;
CREATE TRIGGER order_tenders_derive_status AFTER INSERT OR UPDATE ON order_tenders
  FOR EACH ROW EXECUTE FUNCTION orders_derive_status();
CREATE TRIGGER order_lines_derive_status AFTER INSERT OR UPDATE ON order_lines
  FOR EACH ROW EXECUTE FUNCTION orders_derive_status();

-- ---------------------------------------------------------------------------
-- INV-O-1: header = Σ lines + shipping = Σ tenders. Deferred: PlaceOrder writes all three in one transaction.
-- ---------------------------------------------------------------------------
CREATE FUNCTION order_totals_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  oid  uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  o    orders%ROWTYPE;
  l    record;
  tend bigint;
BEGIN
  SELECT * INTO o FROM orders WHERE tenant_id = NEW.tenant_id AND id = oid FOR NO KEY UPDATE;   -- §8.15
  SELECT count(*) AS n, coalesce(sum(subtotal_minor), 0) AS sub, coalesce(sum(discount_minor), 0) AS disc,
         coalesce(sum(tax_minor), 0) AS tax, coalesce(sum(total_minor), 0) AS total
    INTO l FROM order_lines WHERE tenant_id = o.tenant_id AND order_id = o.id;
  SELECT coalesce(sum(amount_minor), 0) INTO tend FROM order_tenders WHERE tenant_id = o.tenant_id AND order_id = o.id;
  IF l.n = 0 OR l.sub <> o.subtotal_minor OR l.disc <> o.discount_minor OR l.tax + o.shipping_tax_minor <> o.tax_minor
     OR l.total + o.shipping_minor + (CASE WHEN o.tax_inclusive THEN 0 ELSE o.shipping_tax_minor END) <> o.total_minor THEN
    RAISE EXCEPTION 'order % header does not match its % line(s) (INV-O-1)', o.id, l.n USING ERRCODE = 'check_violation';
  END IF;
  IF tend <> o.total_minor THEN
    RAISE EXCEPTION 'order % tenders sum to % but the total is % (INV-O-1)', o.id, tend, o.total_minor
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER orders_balance AFTER INSERT ON orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION order_totals_balance('id');
CREATE CONSTRAINT TRIGGER order_lines_balance AFTER INSERT ON order_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION order_totals_balance('order_id');
CREATE CONSTRAINT TRIGGER order_tenders_balance AFTER INSERT ON order_tenders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION order_totals_balance('order_id');

-- ---------------------------------------------------------------------------
-- Timeline and adjustments
-- ---------------------------------------------------------------------------
CREATE TABLE order_events (
  tenant_id    uuid        NOT NULL,
  order_id     uuid        NOT NULL,
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  kind         text        NOT NULL,
  actor        text        NOT NULL,             -- 'system', 'customer:<id>', 'staff:<id>', 'agent:<id>'
  payload      jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, order_id, seq),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id)
);

-- INV-O-2: a change after placement is a new quote plus an explicit money difference, approved by a second person.
CREATE TABLE order_adjustments (
  tenant_id         uuid        NOT NULL,
  id                uuid        NOT NULL DEFAULT uuidv7(),
  order_id          uuid        NOT NULL,
  new_quote_id      uuid        NOT NULL,
  new_quote_hash    bytea       NOT NULL CHECK (octet_length(new_quote_hash) = 32),
  difference_minor  bigint      NOT NULL,        -- > 0 shopper pays more, < 0 refund due
  reason            text        NOT NULL CHECK (length(reason) >= 5),
  requested_by      uuid        NOT NULL,
  approved_by       uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT adjustment_four_eyes CHECK (approved_by IS NULL OR approved_by <> requested_by)
);
CREATE TRIGGER order_adjustments_frozen BEFORE UPDATE ON order_adjustments
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_id', 'new_quote_id', 'new_quote_hash', 'difference_minor',
    'reason', 'requested_by');

-- ---------------------------------------------------------------------------
-- Returns (saga S6)
-- ---------------------------------------------------------------------------
CREATE TABLE return_status_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO return_status_transitions VALUES
  ('requested', 'approved'), ('requested', 'rejected'),
  ('approved', 'in_transit'), ('approved', 'received'), ('in_transit', 'received'),
  ('received', 'inspected'), ('inspected', 'settling'),
  ('settling', 'closed'), ('settling', 'inspected');            -- refund failed: compensated, decide again

CREATE TABLE return_requests (
  tenant_id         uuid        NOT NULL,
  id                uuid        NOT NULL DEFAULT uuidv7(),
  order_id          uuid        NOT NULL,
  status            text        NOT NULL DEFAULT 'requested'
                    CHECK (status IN ('requested', 'approved', 'rejected', 'in_transit', 'received', 'inspected',
                                      'settling', 'closed')),
  method            text        NOT NULL CHECK (method IN ('ship_back', 'drop_off')),
  reason            text        NOT NULL,
  resolution        text        CHECK (resolution IN ('refund', 'exchange', 'store_credit')),
  rejection_reason  text,
  requested_by      text        NOT NULL,
  requested_at      timestamptz NOT NULL DEFAULT now(),
  closed_at         timestamptz,
  version           bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, id, order_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT rejected_has_reason CHECK (status <> 'rejected' OR rejection_reason IS NOT NULL),
  CONSTRAINT settling_has_resolution CHECK (status NOT IN ('settling', 'closed') OR resolution IS NOT NULL),
  CONSTRAINT closed_has_time CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);
CREATE INDEX return_requests_open ON return_requests (tenant_id, status) WHERE status NOT IN ('rejected', 'closed');

CREATE TRIGGER return_requests_identity BEFORE UPDATE ON return_requests
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_id', 'method', 'reason', 'requested_by', 'requested_at');

CREATE FUNCTION return_requests_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM return_status_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'return % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'closed' THEN
      NEW.closed_at := now();
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER return_requests_transition BEFORE UPDATE ON return_requests
  FOR EACH ROW EXECUTE FUNCTION return_requests_transition();

CREATE TABLE return_lines (
  tenant_id     uuid    NOT NULL,
  return_id     uuid    NOT NULL,
  order_id      uuid    NOT NULL,
  line_no       int     NOT NULL,
  quantity      int     NOT NULL CHECK (quantity >= 1),
  received_qty  int     NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  restock       boolean,                       -- decided at inspection; true ⇒ inventory return_restock movement
  PRIMARY KEY (tenant_id, return_id, line_no),
  FOREIGN KEY (tenant_id, return_id, order_id) REFERENCES return_requests (tenant_id, id, order_id),
  FOREIGN KEY (tenant_id, order_id, line_no) REFERENCES order_lines (tenant_id, order_id, line_no),
  CONSTRAINT received_within_requested CHECK (received_qty <= quantity)
);
CREATE TRIGGER return_lines_frozen BEFORE UPDATE ON return_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_id', 'line_no', 'quantity');

-- INV-O-3: across all returns that are not rejected, the quantity asked back per line ≤ what was fulfilled.
CREATE FUNCTION return_lines_within_fulfilled() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad record;
BEGIN
  PERFORM 1 FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id FOR NO KEY UPDATE;   -- §8.15
  SELECT ol.line_no, ol.fulfilled_qty, sum(rl.quantity) AS asked INTO bad
    FROM return_lines rl
    JOIN return_requests rr ON rr.tenant_id = rl.tenant_id AND rr.id = rl.return_id
    JOIN order_lines ol ON ol.tenant_id = rl.tenant_id AND ol.order_id = rl.order_id AND ol.line_no = rl.line_no
   WHERE rl.tenant_id = NEW.tenant_id AND rl.order_id = NEW.order_id AND rr.status <> 'rejected'
   GROUP BY ol.line_no, ol.fulfilled_qty
  HAVING sum(rl.quantity) > ol.fulfilled_qty
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'order % line % : % unit(s) asked back but only % fulfilled (INV-O-3)',
      NEW.order_id, bad.line_no, bad.asked, bad.fulfilled_qty USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER return_lines_within_fulfilled AFTER INSERT ON return_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION return_lines_within_fulfilled();

-- ---------------------------------------------------------------------------
-- Order refunds: orders decides what to refund and from which tenders; payments executes (ADR-003)
-- ---------------------------------------------------------------------------
CREATE TABLE refund_status_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO refund_status_transitions VALUES
  ('pending_approval', 'approved'), ('pending_approval', 'rejected'),
  ('approved', 'processing'), ('processing', 'succeeded'), ('processing', 'failed'),
  ('failed', 'processing');                                     -- retried: a new attempt key after a definite decline

CREATE TABLE order_refunds (
  tenant_id          uuid        NOT NULL,
  id                 uuid        NOT NULL DEFAULT uuidv7(),
  order_id           uuid        NOT NULL,
  idempotency_key    text        NOT NULL,     -- one refund per business decision
  source             text        NOT NULL
                     CHECK (source IN ('return', 'cancellation', 'support', 'goodwill', 'exception')),
  return_id          uuid,
  amount_minor       bigint      NOT NULL CHECK (amount_minor > 0),
  reason             text        NOT NULL,
  requested_by       uuid        NOT NULL,
  requires_approval  boolean     NOT NULL DEFAULT true,   -- set by trigger from policy, never by the caller
  approved_by        uuid,
  status             text        NOT NULL DEFAULT 'pending_approval'
                     CHECK (status IN ('pending_approval', 'approved', 'rejected', 'processing', 'succeeded', 'failed')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  version            bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, id, order_id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  FOREIGN KEY (tenant_id, return_id, order_id) REFERENCES return_requests (tenant_id, id, order_id),
  CONSTRAINT return_refund_names_return CHECK ((source = 'return') = (return_id IS NOT NULL)),
  -- A refund asked for by a reconciliation exception is keyed by its resolution: one refund per resolution.
  CONSTRAINT exception_refund_keyed_by_resolution CHECK ((source = 'exception') = (idempotency_key LIKE 'exception:%')),
  CONSTRAINT refund_four_eyes CHECK (approved_by IS NULL OR approved_by <> requested_by),            -- INV-O-5
  CONSTRAINT approval_before_money CHECK (NOT requires_approval
    OR status IN ('pending_approval', 'rejected') OR approved_by IS NOT NULL)
);
CREATE INDEX order_refunds_pending ON order_refunds (tenant_id, created_at) WHERE status = 'pending_approval';
CREATE INDEX order_refunds_by_order ON order_refunds (tenant_id, order_id);          -- the INV-O-3 cap checks

CREATE TRIGGER order_refunds_frozen BEFORE UPDATE ON order_refunds
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_id', 'idempotency_key', 'source', 'return_id',
    'amount_minor', 'reason', 'requested_by', 'requires_approval');

-- INV-O-5: approval is required for every goodwill refund and for any refund above the merchant's threshold.
-- The threshold is in the merchant's reporting currency, so a refund in any other currency always needs approval
-- (comparing minor units across currencies would let a large refund pass as small).
-- A return refund is accepted only once its return has been inspected (S6).
CREATE FUNCTION order_refunds_policy() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  threshold bigint;
BEGIN
  SELECT CASE WHEN o.currency = m.reporting_currency THEN m.approval_threshold_minor ELSE -1 END INTO threshold
    FROM orders o JOIN replica_merchants m ON m.tenant_id = o.tenant_id AND m.id = o.merchant_id
   WHERE o.tenant_id = NEW.tenant_id AND o.id = NEW.order_id;
  -- S6: money for a return moves only once the goods are back and inspected.
  IF NEW.source = 'return' AND NOT EXISTS (
       SELECT 1 FROM return_requests r WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.return_id
          AND r.status IN ('inspected', 'settling') FOR SHARE) THEN
    RAISE EXCEPTION 'return % is not inspected yet: no refund before the goods are checked', NEW.return_id
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.requires_approval := NEW.source = 'goodwill' OR NEW.amount_minor > threshold;
  NEW.status := CASE WHEN NEW.requires_approval THEN 'pending_approval' ELSE 'approved' END;
  NEW.approved_by := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER order_refunds_policy BEFORE INSERT ON order_refunds
  FOR EACH ROW EXECUTE FUNCTION order_refunds_policy();

CREATE FUNCTION order_refunds_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM refund_status_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'refund % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by THEN
    RAISE EXCEPTION 'refund % approval cannot be changed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  -- The refund's outcome follows its tenders: failed only once nothing is in flight and something failed,
  -- succeeded only once every tender has.
  IF NEW.status = 'failed' AND OLD.status <> 'failed' AND (
       EXISTS (SELECT 1 FROM order_refund_allocations a WHERE a.tenant_id = NEW.tenant_id AND a.refund_id = NEW.id
                 AND a.status IN ('pending', 'requested'))
       OR NOT EXISTS (SELECT 1 FROM order_refund_allocations a WHERE a.tenant_id = NEW.tenant_id
                        AND a.refund_id = NEW.id AND a.status = 'failed')) THEN
    RAISE EXCEPTION 'refund % cannot fail while a tender is in flight or none failed', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'succeeded' AND EXISTS (SELECT 1 FROM order_refund_allocations a WHERE a.tenant_id = NEW.tenant_id
                                            AND a.refund_id = NEW.id AND a.status <> 'succeeded') THEN
    RAISE EXCEPTION 'refund % cannot succeed before every tender has', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER order_refunds_transition BEFORE UPDATE ON order_refunds
  FOR EACH ROW EXECUTE FUNCTION order_refunds_transition();

CREATE TABLE order_refund_allocations (
  tenant_id          uuid    NOT NULL,
  refund_id          uuid    NOT NULL,
  order_id           uuid    NOT NULL,
  tender_index       int     NOT NULL,
  amount_minor       bigint  NOT NULL CHECK (amount_minor > 0),
  payment_refund_id  uuid,                     -- payments' refund ID once requested (provider tenders)
  -- Each tender's part has its own outcome, so a refund that fails on one tender does not forget the money another
  -- tender already returned. A retry re-requests only the failed parts; after a definite decline it needs a new
  -- attempt key, since the same key would replay the decline (Part 02 WF-26, [OPEN]).
  status             text    NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'requested', 'succeeded', 'failed')),
  PRIMARY KEY (tenant_id, refund_id, tender_index),
  FOREIGN KEY (tenant_id, refund_id, order_id) REFERENCES order_refunds (tenant_id, id, order_id),
  FOREIGN KEY (tenant_id, order_id, tender_index) REFERENCES order_tenders (tenant_id, order_id, tender_index)
);
CREATE INDEX order_refund_allocations_by_order ON order_refund_allocations (tenant_id, order_id);
CREATE TRIGGER order_refund_allocations_frozen BEFORE UPDATE ON order_refund_allocations
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('refund_id', 'order_id', 'tender_index', 'amount_minor');

CREATE FUNCTION order_refund_allocations_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  refund_status text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.status := 'pending';                   -- whatever the caller sends
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF (OLD.status, NEW.status) NOT IN (('pending', 'requested'), ('requested', 'succeeded'), ('requested', 'failed'),
                                        ('failed', 'requested')) THEN
      RAISE EXCEPTION 'refund % tender % cannot move from % to %', OLD.refund_id, OLD.tender_index, OLD.status,
        NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'requested' THEN           -- no money moves before approval (INV-O-5)
      SELECT status INTO refund_status FROM order_refunds
       WHERE tenant_id = NEW.tenant_id AND id = NEW.refund_id FOR SHARE;
      IF refund_status <> 'processing' THEN
        RAISE EXCEPTION 'refund % is %, so tender % cannot be requested', NEW.refund_id, refund_status,
          NEW.tender_index USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_refund_allocations_transition BEFORE INSERT OR UPDATE ON order_refund_allocations
  FOR EACH ROW EXECUTE FUNCTION order_refund_allocations_transition();

-- Optional itemisation of a refund by order line (shipping and goodwill refunds may be un-itemised).
CREATE TABLE order_refund_lines (
  tenant_id     uuid    NOT NULL,
  refund_id     uuid    NOT NULL,
  order_id      uuid    NOT NULL,
  line_no       int     NOT NULL,
  amount_minor  bigint  NOT NULL CHECK (amount_minor > 0),
  PRIMARY KEY (tenant_id, refund_id, line_no),
  FOREIGN KEY (tenant_id, refund_id, order_id) REFERENCES order_refunds (tenant_id, id, order_id),
  FOREIGN KEY (tenant_id, order_id, line_no) REFERENCES order_lines (tenant_id, order_id, line_no)
);

-- Allocations sum to their refund, and per tender, the parts of refunds that are not rejected and did not fail
-- stay within what was captured (INV-O-3). A part that succeeded counts even when its refund failed elsewhere. Line items stay within their refund, and per line, refunds that are not rejected
-- or failed stay within what the line cost (INV-O-3). The order row is locked first (§8.15), so concurrent
-- refunds are checked in turn.
CREATE FUNCTION order_refunds_within_captured() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad record;
BEGIN
  PERFORM 1 FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id FOR NO KEY UPDATE;
  SELECT r.id, r.amount_minor, coalesce(sum(a.amount_minor), 0) AS allocated INTO bad
    FROM order_refunds r
    LEFT JOIN order_refund_allocations a ON a.tenant_id = r.tenant_id AND a.refund_id = r.id
   WHERE r.tenant_id = NEW.tenant_id AND r.order_id = NEW.order_id
   GROUP BY r.id, r.amount_minor
  HAVING coalesce(sum(a.amount_minor), 0) <> r.amount_minor
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'refund % allocates % across tenders but is for %', bad.id, bad.allocated, bad.amount_minor
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT t.tender_index, t.captured_minor, sum(a.amount_minor) AS claimed INTO bad
    FROM order_refund_allocations a
    JOIN order_refunds r ON r.tenant_id = a.tenant_id AND r.id = a.refund_id
    JOIN order_tenders t ON t.tenant_id = a.tenant_id AND t.order_id = a.order_id AND t.tender_index = a.tender_index
   WHERE a.tenant_id = NEW.tenant_id AND a.order_id = NEW.order_id AND r.status <> 'rejected' AND a.status <> 'failed'
   GROUP BY t.tender_index, t.captured_minor
  HAVING sum(a.amount_minor) > t.captured_minor
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'order % tender % : % claimed by refunds but only % captured (INV-O-3)',
      NEW.order_id, bad.tender_index, bad.claimed, bad.captured_minor USING ERRCODE = 'check_violation';
  END IF;
  SELECT r.id, r.amount_minor, sum(rl.amount_minor) AS itemised INTO bad
    FROM order_refund_lines rl
    JOIN order_refunds r ON r.tenant_id = rl.tenant_id AND r.id = rl.refund_id
   WHERE rl.tenant_id = NEW.tenant_id AND rl.order_id = NEW.order_id
   GROUP BY r.id, r.amount_minor
  HAVING sum(rl.amount_minor) > r.amount_minor
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'refund % itemises % across lines but is for %', bad.id, bad.itemised, bad.amount_minor
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT ol.line_no, ol.total_minor, sum(rl.amount_minor) AS claimed INTO bad
    FROM order_refund_lines rl
    JOIN order_refunds r ON r.tenant_id = rl.tenant_id AND r.id = rl.refund_id
    JOIN order_lines ol ON ol.tenant_id = rl.tenant_id AND ol.order_id = rl.order_id AND ol.line_no = rl.line_no
   WHERE rl.tenant_id = NEW.tenant_id AND rl.order_id = NEW.order_id AND r.status <> 'rejected'
     AND NOT (r.status = 'failed' AND NOT EXISTS (     -- a refund that failed on every tender frees its lines
              SELECT 1 FROM order_refund_allocations a2
               WHERE a2.tenant_id = r.tenant_id AND a2.refund_id = r.id AND a2.status = 'succeeded'))
   GROUP BY ol.line_no, ol.total_minor
  HAVING sum(rl.amount_minor) > ol.total_minor
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'order % line % : % claimed by refunds but the line cost % (INV-O-3)',
      NEW.order_id, bad.line_no, bad.claimed, bad.total_minor USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER order_refunds_within_captured AFTER INSERT OR UPDATE OF status ON order_refunds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION order_refunds_within_captured();
CREATE CONSTRAINT TRIGGER order_refund_allocations_within_captured AFTER INSERT OR UPDATE OF status, refund_id ON order_refund_allocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION order_refunds_within_captured();
CREATE CONSTRAINT TRIGGER order_refund_lines_within_paid AFTER INSERT ON order_refund_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION order_refunds_within_captured();

-- ---------------------------------------------------------------------------
-- RLS and privileges. Tenders are read-and-insert only (money facts arrive through orders_apply_payment);
-- the timeline and refund line items are append-only; nothing here is deleted.
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('orders');
CALL enable_tenant_rls('order_lines');
CALL enable_tenant_rls('order_tenders');
CALL enable_tenant_rls('order_events');
CALL enable_tenant_rls('order_adjustments');
CALL enable_tenant_rls('return_requests');
CALL enable_tenant_rls('return_lines');
CALL enable_tenant_rls('order_refunds');
CALL enable_tenant_rls('order_refund_allocations');
CALL enable_tenant_rls('order_refund_lines');

GRANT SELECT ON order_status_transitions, return_status_transitions, refund_status_transitions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON orders, order_lines, order_adjustments, return_requests, return_lines,
  order_refunds, order_refund_allocations TO app_rw;
GRANT SELECT, INSERT ON order_tenders, order_events, order_refund_lines TO app_rw;
GRANT EXECUTE ON FUNCTION orders_apply_payment(text, uuid, int, text, bigint) TO app_rw;
