-- orders 0002: what the running service needs on top of the domain's shape (0001).
-- Spec: docs/spec/08-database-design.md §8.24.7 "Runtime additions".
--
--   catalog_variants     SKU and title per variant, so a line is named as it was sold
--   closed_checkouts     checkouts that were told "no order, and none ever will be" (INV-CK-1)
--   order_details        what an order keeps beside its money: reservation, sealed contact, placement hash
--   payment_snapshots    each payment's running totals, so an event that arrives before its order is not lost
--   orders_sync_payment  the only path from payments' totals to a provider tender (INV-O-6)
--   order_cancellations  saga S5's log
--   order_shipments, order_captures   what shipped, and the capture asked for it (S7)
--   order_tasks          calls to other services, written with the decision they carry out

-- ---------------------------------------------------------------------------
-- Catalog replica, from catalog.products.v1. Every event carries the whole product at one version, so
-- applying one is "keep the highest version".
-- ---------------------------------------------------------------------------
CREATE TABLE catalog_variants (
  tenant_id    uuid        NOT NULL,
  id           uuid        NOT NULL,
  product_id   uuid        NOT NULL,
  merchant_id  uuid        NOT NULL,
  sku          text        NOT NULL CHECK (length(sku) BETWEEN 1 AND 200),
  title        text        NOT NULL CHECK (length(title) BETWEEN 1 AND 1000),
  version      bigint      NOT NULL CHECK (version >= 1),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE TRIGGER catalog_variants_identity BEFORE UPDATE ON catalog_variants
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('product_id', 'merchant_id');

-- ---------------------------------------------------------------------------
-- A checkout ends with an order or with none, never both. checkout asks "is there an order?" when
-- PlaceOrder's outcome is unknown, and releases the shopper's money on a no: so the no is recorded, and a
-- PlaceOrder still on its way is refused. Both triggers take one lock per checkout, so whichever commits
-- first decides.
-- ---------------------------------------------------------------------------
CREATE TABLE closed_checkouts (
  tenant_id    uuid        NOT NULL,
  checkout_id  uuid        NOT NULL,
  closed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, checkout_id)
);

CREATE FUNCTION lock_checkout(p_tenant uuid, p_checkout uuid) RETURNS void
LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('orders.checkout/' || p_tenant || '/' || p_checkout, 0));
$$;

CREATE FUNCTION orders_checkout_open() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lock_checkout(NEW.tenant_id, NEW.checkout_id);
  IF EXISTS (SELECT 1 FROM closed_checkouts WHERE tenant_id = NEW.tenant_id AND checkout_id = NEW.checkout_id) THEN
    RAISE EXCEPTION 'checkout % was told it has no order: it can no longer place one (INV-CK-1)', NEW.checkout_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER orders_checkout_open BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_checkout_open();

CREATE FUNCTION closed_checkouts_without_order() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lock_checkout(NEW.tenant_id, NEW.checkout_id);
  IF EXISTS (SELECT 1 FROM orders WHERE tenant_id = NEW.tenant_id AND checkout_id = NEW.checkout_id) THEN
    RAISE EXCEPTION 'checkout % has an order (INV-CK-1)', NEW.checkout_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER closed_checkouts_without_order BEFORE INSERT ON closed_checkouts
  FOR EACH ROW EXECUTE FUNCTION closed_checkouts_without_order();

-- ---------------------------------------------------------------------------
-- Details. The contact (email, name, phone and address together) is sealed by the service with the order
-- as associated data; orders.shipping_address_ciphertext stays unused. It can be cleared (erasure, S8),
-- never replaced.
-- ---------------------------------------------------------------------------
CREATE TABLE order_details (
  tenant_id       uuid        NOT NULL,
  order_id        uuid        NOT NULL,
  -- SHA-256 of PlaceOrder without the contact: the same checkout with another order is refused.
  placement_hash  bytea       NOT NULL CHECK (octet_length(placement_hash) = 32),
  reservation_id  uuid        NOT NULL,
  contact_sealed  bytea       CHECK (octet_length(contact_sealed) BETWEEN 29 AND 16384),
  key_ref         text        NOT NULL CHECK (key_ref ~ '^[a-z0-9:/._-]{1,100}$'),
  erased_at       timestamptz,
  PRIMARY KEY (tenant_id, order_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT contact_until_erased CHECK ((contact_sealed IS NULL) = (erased_at IS NOT NULL))
);
CREATE TRIGGER order_details_frozen BEFORE UPDATE ON order_details
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_id', 'placement_hash', 'reservation_id', 'key_ref');

CREATE FUNCTION order_details_only_erase() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.contact_sealed IS NOT NULL OR OLD.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'order % contact can be erased once, never rewritten', OLD.order_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_details_only_erase BEFORE UPDATE ON order_details
  FOR EACH ROW EXECUTE FUNCTION order_details_only_erase();

-- When the last parcel left: the return window runs from here, and the order completes when it closes.
ALTER TABLE orders ADD COLUMN last_shipped_at timestamptz;

-- ---------------------------------------------------------------------------
-- Payment totals. payments.v1 carries each payment's running totals, which only grow, so the highest seen
-- is the truth whatever the order of delivery, and applying one twice changes nothing. An event can beat
-- its order here (a card is authorised before the order is placed), so totals are kept per payment and the
-- tender takes them over when it is inserted. One lock per payment makes the two paths take turns.
-- ---------------------------------------------------------------------------
CREATE TABLE payment_snapshots (
  tenant_id          uuid        NOT NULL,
  payment_intent_id  uuid        NOT NULL,
  authorised_minor   bigint      NOT NULL CHECK (authorised_minor >= 0),
  captured_minor     bigint      NOT NULL CHECK (captured_minor >= 0),
  refunded_minor     bigint      NOT NULL CHECK (refunded_minor >= 0),
  -- voided, failed or closed: nothing more will be captured
  ended              boolean     NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, payment_intent_id)
);

CREATE FUNCTION lock_payment(p_tenant uuid, p_intent uuid) RETURNS void
LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('orders.payment/' || p_tenant || '/' || p_intent, 0));
$$;

CREATE FUNCTION order_tenders_take_snapshot() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  s payment_snapshots%ROWTYPE;
BEGIN
  PERFORM lock_payment(NEW.tenant_id, NEW.payment_intent_id);
  SELECT * INTO s FROM payment_snapshots WHERE tenant_id = NEW.tenant_id AND payment_intent_id = NEW.payment_intent_id;
  IF FOUND THEN
    NEW.captured_minor := least(NEW.amount_minor, greatest(NEW.captured_minor, s.captured_minor));
    NEW.authorised_minor := least(NEW.amount_minor, greatest(NEW.authorised_minor, s.authorised_minor, NEW.captured_minor));
    NEW.refunded_minor := least(NEW.captured_minor, greatest(NEW.refunded_minor, s.refunded_minor));
    NEW.voided := NEW.voided OR s.ended;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_tenders_take_snapshot BEFORE INSERT ON order_tenders
  FOR EACH ROW WHEN (NEW.kind = 'provider') EXECUTE FUNCTION order_tenders_take_snapshot();

-- Records a payment's totals and brings its tender up to them. Returns the order whose tender changed,
-- NULL when none did. Runs as the owner: the application role cannot write tender money facts.
CREATE FUNCTION orders_sync_payment(p_intent uuid, p_authorised bigint, p_captured bigint, p_refunded bigint, p_ended boolean)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t    uuid := app_current_tenant();
  s    payment_snapshots%ROWTYPE;
  oid  uuid;
BEGIN
  IF t IS NULL THEN
    RAISE EXCEPTION 'no tenant context' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM lock_payment(t, p_intent);
  INSERT INTO payment_snapshots AS ps (tenant_id, payment_intent_id, authorised_minor, captured_minor, refunded_minor, ended)
  VALUES (t, p_intent, p_authorised, p_captured, p_refunded, p_ended)
  ON CONFLICT (tenant_id, payment_intent_id) DO UPDATE
     SET authorised_minor = greatest(ps.authorised_minor, EXCLUDED.authorised_minor),
         captured_minor   = greatest(ps.captured_minor, EXCLUDED.captured_minor),
         refunded_minor   = greatest(ps.refunded_minor, EXCLUDED.refunded_minor),
         ended            = ps.ended OR EXCLUDED.ended,
         updated_at       = now()
  RETURNING * INTO s;
  SELECT order_id INTO oid FROM order_tenders WHERE tenant_id = t AND payment_intent_id = p_intent;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM orders WHERE tenant_id = t AND id = oid FOR NO KEY UPDATE;                         -- §8.15
  UPDATE order_tenders x
     SET captured_minor   = least(x.amount_minor, greatest(x.captured_minor, s.captured_minor)),
         authorised_minor = least(x.amount_minor, greatest(x.authorised_minor, s.authorised_minor, x.captured_minor, s.captured_minor)),
         refunded_minor   = least(x.amount_minor, greatest(x.captured_minor, s.captured_minor),
                                  greatest(x.refunded_minor, s.refunded_minor)),
         voided           = x.voided OR s.ended
   WHERE x.tenant_id = t AND x.payment_intent_id = p_intent
     AND (x.captured_minor < least(x.amount_minor, s.captured_minor)
          OR x.authorised_minor < least(x.amount_minor, s.authorised_minor)
          OR x.refunded_minor < least(x.amount_minor, s.refunded_minor)
          OR (s.ended AND NOT x.voided));
  RETURN CASE WHEN FOUND THEN oid END;
END $$;
REVOKE ALL ON FUNCTION orders_sync_payment(uuid, bigint, bigint, bigint, boolean) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Cancellation (S5). The request is written before inventory is asked, so a crash loses nothing. The order
-- stays placed until inventory has let the stock go: a refusal (something shipped) leaves it untouched.
-- ---------------------------------------------------------------------------
CREATE TABLE order_cancellations (
  tenant_id     uuid        NOT NULL,
  order_id      uuid        NOT NULL,
  status        text        NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'refused', 'settling', 'done')),
  reason_code   text        NOT NULL CHECK (reason_code ~ '^[a-z][a-z0-9_.]{0,63}$'),
  requested_by  uuid        NOT NULL,
  actor         text        NOT NULL,
  refusal_code  text        CHECK (refusal_code ~ '^[a-z][a-z0-9_.]{0,63}$'),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  PRIMARY KEY (tenant_id, order_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT refusal_has_code CHECK ((status = 'refused') = (refusal_code IS NOT NULL)),
  CONSTRAINT finished_has_time CHECK ((status IN ('refused', 'done')) = (finished_at IS NOT NULL))
);
CREATE TRIGGER order_cancellations_frozen BEFORE UPDATE ON order_cancellations
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_id', 'reason_code', 'requested_by', 'actor', 'requested_at');

CREATE FUNCTION order_cancellations_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.status, NEW.status) NOT IN (('requested', 'refused'), ('requested', 'settling'), ('settling', 'done')) THEN
    RAISE EXCEPTION 'cancellation of order % cannot move from % to %', OLD.order_id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_cancellations_transition BEFORE UPDATE ON order_cancellations
  FOR EACH ROW EXECUTE FUNCTION order_cancellations_transition();

-- ---------------------------------------------------------------------------
-- Shipments and their captures (S7). One capture per parcel; a definite decline allows the next attempt,
-- an unknown outcome does not (S3).
-- ---------------------------------------------------------------------------
CREATE TABLE order_shipments (
  tenant_id    uuid        NOT NULL,
  shipment_id  uuid        NOT NULL,
  order_id     uuid        NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, shipment_id),
  UNIQUE (tenant_id, shipment_id, order_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id)
);
CREATE INDEX order_shipments_by_order ON order_shipments (tenant_id, order_id);

CREATE TABLE order_shipment_lines (
  tenant_id    uuid NOT NULL,
  shipment_id  uuid NOT NULL,
  order_id     uuid NOT NULL,
  line_no      int  NOT NULL,
  quantity     int  NOT NULL CHECK (quantity >= 1),
  PRIMARY KEY (tenant_id, shipment_id, line_no),
  FOREIGN KEY (tenant_id, shipment_id, order_id) REFERENCES order_shipments (tenant_id, shipment_id, order_id),
  FOREIGN KEY (tenant_id, order_id, line_no) REFERENCES order_lines (tenant_id, order_id, line_no)
);

CREATE TABLE order_captures (
  tenant_id           uuid        NOT NULL,
  shipment_id         uuid        NOT NULL,
  order_id            uuid        NOT NULL,
  payment_intent_id   uuid        NOT NULL,
  amount_minor        bigint      NOT NULL CHECK (amount_minor > 0),
  final               boolean     NOT NULL,
  attempt             int         NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 100),
  status              text        NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'succeeded', 'failed')),
  failure_code        text        CHECK (length(failure_code) <= 100),
  outcome_unknown_at  timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, shipment_id),
  FOREIGN KEY (tenant_id, shipment_id, order_id) REFERENCES order_shipments (tenant_id, shipment_id, order_id)
);
CREATE INDEX order_captures_by_order ON order_captures (tenant_id, order_id);
CREATE INDEX order_captures_failed ON order_captures (tenant_id, shipment_id) WHERE status = 'failed';
CREATE TRIGGER order_captures_frozen BEFORE UPDATE ON order_captures
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_id', 'payment_intent_id', 'amount_minor');

CREATE FUNCTION order_captures_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status
     AND (OLD.status, NEW.status) NOT IN (('requested', 'succeeded'), ('requested', 'failed'), ('failed', 'requested')) THEN
    RAISE EXCEPTION 'capture for shipment % cannot move from % to %', OLD.shipment_id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  -- S3: a new attempt follows a definite decline, and only that. Numbered here so that no caller can reuse one.
  NEW.attempt := OLD.attempt + CASE WHEN OLD.status = 'failed' AND NEW.status = 'requested' THEN 1 ELSE 0 END;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER order_captures_transition BEFORE UPDATE ON order_captures
  FOR EACH ROW EXECUTE FUNCTION order_captures_transition();

-- ---------------------------------------------------------------------------
-- Refunds: where the money goes, and an identity and attempt number per tender's part. The part's ID is
-- the source_id payments and pricing know it by, so one part moves money once.
-- ---------------------------------------------------------------------------
ALTER TABLE order_refunds
  ADD COLUMN destination text NOT NULL DEFAULT 'tender' CHECK (destination IN ('tender', 'store_credit'));
CREATE TRIGGER order_refunds_destination_frozen BEFORE UPDATE ON order_refunds
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('destination');
CREATE INDEX order_refunds_by_return ON order_refunds (tenant_id, return_id) WHERE return_id IS NOT NULL;

-- INV-O-5: 0001 compared each refund with the threshold on its own, so a large one could be split into
-- several small ones. The threshold now covers everything the order gave back without a second person.
CREATE OR REPLACE FUNCTION order_refunds_policy() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  threshold bigint;
  unapproved bigint;
BEGIN
  PERFORM 1 FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id FOR NO KEY UPDATE;   -- §8.15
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
  -- A failed refund counts, because it can be retried. The exception is a return's that moved nothing: its
  -- return is settled again with a new refund.
  SELECT coalesce(sum(f.amount_minor), 0) INTO unapproved
    FROM order_refunds f
   WHERE f.tenant_id = NEW.tenant_id AND f.order_id = NEW.order_id AND NOT f.requires_approval
     AND NOT (f.source = 'return' AND f.status = 'failed' AND NOT EXISTS (
           SELECT 1 FROM order_refund_allocations a
            WHERE a.tenant_id = f.tenant_id AND a.refund_id = f.id AND a.status = 'succeeded'));
  -- Without a threshold (the merchant's settings have not arrived) every refund waits for a second person.
  NEW.requires_approval := NEW.source = 'goodwill' OR threshold IS NULL OR NEW.amount_minor + unapproved > threshold;
  NEW.status := CASE WHEN NEW.requires_approval THEN 'pending_approval' ELSE 'approved' END;
  NEW.approved_by := NULL;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Returns whose goods never came, or came short. Staff may end an approved return, and units that did not
-- arrive are the shopper's to return again.
-- ---------------------------------------------------------------------------
INSERT INTO return_status_transitions VALUES ('approved', 'rejected'), ('in_transit', 'rejected');

CREATE OR REPLACE FUNCTION return_lines_within_fulfilled() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad record;
BEGIN
  PERFORM 1 FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id FOR NO KEY UPDATE;   -- §8.15
  SELECT ol.line_no, ol.fulfilled_qty, sum(x.units) AS asked INTO bad
    FROM return_lines rl
    JOIN return_requests rr ON rr.tenant_id = rl.tenant_id AND rr.id = rl.return_id
    JOIN order_lines ol ON ol.tenant_id = rl.tenant_id AND ol.order_id = rl.order_id AND ol.line_no = rl.line_no
   CROSS JOIN LATERAL (SELECT CASE WHEN rr.status IN ('requested', 'approved', 'in_transit')
                                   THEN rl.quantity ELSE rl.received_qty END AS units) x
   WHERE rl.tenant_id = NEW.tenant_id AND rl.order_id = NEW.order_id AND rr.status <> 'rejected'
   GROUP BY ol.line_no, ol.fulfilled_qty
  HAVING sum(x.units) > ol.fulfilled_qty
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'order % line % : % unit(s) asked back but only % fulfilled (INV-O-3)',
      NEW.order_id, bad.line_no, bad.asked, bad.fulfilled_qty USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

ALTER TABLE order_refund_allocations
  ADD COLUMN id                 uuid        NOT NULL DEFAULT uuidv7(),
  ADD COLUMN attempt            int         NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 100),
  ADD COLUMN failure_code       text        CHECK (length(failure_code) <= 100),
  ADD COLUMN outcome_unknown_at timestamptz,
  ADD CONSTRAINT order_refund_allocations_id UNIQUE (tenant_id, id);
CREATE TRIGGER order_refund_allocations_identity BEFORE UPDATE ON order_refund_allocations
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('id');

-- S3: every request is a new attempt, numbered here so that no caller can reuse one.
CREATE FUNCTION order_refund_allocations_attempt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.attempt := OLD.attempt + CASE WHEN NEW.status = 'requested' AND OLD.status <> 'requested' THEN 1 ELSE 0 END;
  RETURN NEW;
END $$;
CREATE TRIGGER order_refund_allocations_attempt BEFORE UPDATE ON order_refund_allocations
  FOR EACH ROW EXECUTE FUNCTION order_refund_allocations_attempt();

-- ---------------------------------------------------------------------------
-- Tasks: a call to another service, inserted in the transaction that decided it. A worker leases one,
-- calls with a key derived from `ref`, and records the outcome. Never closed without a definite answer.
-- ---------------------------------------------------------------------------
CREATE TABLE order_tasks (
  tenant_id        uuid        NOT NULL,
  id               uuid        NOT NULL DEFAULT uuidv7(),
  order_id         uuid        NOT NULL,
  kind             text        NOT NULL CHECK (kind IN ('release_stock', 'refund_credit', 'store_credit', 'restock')),
  -- release_stock: the order; refund_credit, store_credit: the allocation; restock: <return>:<line>
  ref              text        NOT NULL CHECK (length(ref) BETWEEN 1 AND 100),
  correlation_id   uuid        NOT NULL,
  attempts         int         NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  lease_owner      uuid,
  lease_until      timestamptz,
  last_error       text        CHECK (length(last_error) <= 200),
  done_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, kind, ref),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  CONSTRAINT lease_complete CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);
CREATE INDEX order_tasks_due ON order_tasks (next_attempt_at) WHERE done_at IS NULL;
CREATE TRIGGER order_tasks_identity BEFORE UPDATE ON order_tasks
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_id', 'kind', 'ref');

-- ---------------------------------------------------------------------------
-- Access paths. IDs are UUIDv7, so newest first is id DESC and a page is one row comparison.
-- ---------------------------------------------------------------------------
CREATE INDEX orders_by_merchant ON orders (tenant_id, merchant_id, id DESC);
CREATE INDEX orders_by_customer_keyset ON orders (tenant_id, customer_id, id DESC) WHERE customer_id IS NOT NULL;
CREATE INDEX return_requests_by_order ON return_requests (tenant_id, order_id);
CREATE INDEX return_lines_by_order ON return_lines (tenant_id, order_id, line_no);             -- the INV-O-3 checks
CREATE INDEX order_refund_lines_by_order ON order_refund_lines (tenant_id, order_id, line_no);
CREATE INDEX orders_to_complete ON orders (last_shipped_at)
  WHERE order_status = 'placed' AND fulfilment_status IN ('fulfilled', 'returned_partially', 'returned');

-- ---------------------------------------------------------------------------
-- RLS and privileges. The sweeper (svc_maintenance, BYPASSRLS) reads only what locates work; each piece is
-- then done inside its tenant as app_rw.
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('catalog_variants');
CALL enable_tenant_rls('closed_checkouts');
CALL enable_tenant_rls('order_details');
CALL enable_tenant_rls('payment_snapshots');
CALL enable_tenant_rls('order_cancellations');
CALL enable_tenant_rls('order_shipments');
CALL enable_tenant_rls('order_shipment_lines');
CALL enable_tenant_rls('order_captures');
CALL enable_tenant_rls('order_tasks');

GRANT SELECT, INSERT, UPDATE ON catalog_variants, order_cancellations, order_captures, order_tasks TO app_rw;
GRANT SELECT, INSERT ON closed_checkouts, order_details, order_shipments, order_shipment_lines TO app_rw;
GRANT UPDATE (contact_sealed, erased_at) ON order_details TO app_rw;
GRANT SELECT ON payment_snapshots TO app_rw;                              -- written only by orders_sync_payment
GRANT EXECUTE ON FUNCTION orders_sync_payment(uuid, bigint, bigint, bigint, boolean) TO app_rw;

GRANT SELECT (tenant_id, id, next_attempt_at, lease_until, done_at) ON order_tasks TO svc_maintenance;
GRANT SELECT (tenant_id, id, order_status, fulfilment_status, last_shipped_at) ON orders TO svc_maintenance;
