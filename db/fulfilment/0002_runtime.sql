-- fulfilment 0002: what the running service needs on top of the domain's shape (0001).
-- Spec: docs/spec/08-database-design.md §8.24.8 "Runtime additions", Part 05 §5.14.8, saga S7, WF-31.
--
--   orders_seen      each order at the highest version seen, and whether its work has been planned
--   shipments        the label, the void and the handover as steps a worker can resume
--   pickups          the same handover, and a limit on guessing the collection code
--   carrier inbox    what a verified webhook said, so one that comes before its parcel can wait
--
-- Lock order: orders_seen, then the fulfilment order, then its parcels or pickup (§8.15).

-- ---------------------------------------------------------------------------
-- Orders, from orders.v1. Every event carries the whole order at one version, so applying one is "keep the
-- highest": replays, late and reordered events change nothing. No personal data.
-- ---------------------------------------------------------------------------
CREATE TABLE orders_seen (
  tenant_id        uuid        NOT NULL,
  order_id         uuid        NOT NULL,
  merchant_id      uuid        NOT NULL,          -- no FK: an order may arrive before its merchant's replica
  order_number     text        NOT NULL CHECK (length(order_number) BETWEEN 1 AND 100),
  order_status     text        NOT NULL CHECK (order_status IN ('placed', 'cancellation_pending', 'cancelled', 'completed')),
  reservation_id   uuid        NOT NULL,
  lines            jsonb       NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  version          bigint      NOT NULL CHECK (version >= 1),
  -- Ship or collect, decided once. A pickup is always a member of staff's decision [OPEN: a field on the order].
  method           text        CHECK (method IN ('ship', 'pickup')),
  method_set_by    uuid,
  planned_at       timestamptz,                   -- fulfilment orders exist from here on
  last_error_code  text        CHECK (last_error_code ~ '^[a-z0-9_.]{1,100}$'),
  attempts         int         NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz DEFAULT now(),     -- NULL: nothing to do
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, order_id),
  CONSTRAINT planned_with_method CHECK (planned_at IS NULL OR method IS NOT NULL),
  CONSTRAINT pickup_names_staff CHECK ((method IS NOT DISTINCT FROM 'pickup') = (method_set_by IS NOT NULL))
);
CREATE INDEX orders_seen_due     ON orders_seen (next_attempt_at) WHERE next_attempt_at IS NOT NULL;
CREATE INDEX orders_seen_problem ON orders_seen (tenant_id, merchant_id) WHERE last_error_code IS NOT NULL;
CREATE TRIGGER orders_seen_identity BEFORE UPDATE ON orders_seen
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'reservation_id');

CREATE FUNCTION orders_seen_forward() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'order % cannot go back from version % to %', OLD.order_id, OLD.version, NEW.version
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.planned_at IS NOT NULL AND NEW.planned_at IS DISTINCT FROM OLD.planned_at THEN
    RAISE EXCEPTION 'order % is planned once', OLD.order_id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.method IS NOT NULL AND (NEW.method, NEW.method_set_by) IS DISTINCT FROM (OLD.method, OLD.method_set_by) THEN
    RAISE EXCEPTION 'order %: ship or collect is decided once', OLD.order_id USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER orders_seen_forward BEFORE UPDATE ON orders_seen
  FOR EACH ROW EXECUTE FUNCTION orders_seen_forward();

-- ---------------------------------------------------------------------------
-- Fulfilment orders: a stop that waits for a handover in flight, and what staff need to pick a line.
-- ---------------------------------------------------------------------------
ALTER TABLE fulfilment_orders
  -- The order is being cancelled. Set even while a handover is in flight; inventory decides that race.
  ADD COLUMN stop_requested_at timestamptz;
CREATE INDEX fulfilment_orders_by_merchant ON fulfilment_orders (tenant_id, merchant_id, id);
CREATE INDEX fulfilment_orders_queue ON fulfilment_orders (tenant_id, merchant_id, id) WHERE status IN ('open', 'in_progress');

ALTER TABLE fulfilment_order_lines
  ADD COLUMN stock_item_id uuid,                  -- inventory's item that holds this line's reservation
  ADD COLUMN sku           text NOT NULL DEFAULT '' CHECK (length(sku) <= 200),
  ADD COLUMN title         text NOT NULL DEFAULT '' CHECK (length(title) <= 1000);
CREATE TRIGGER fulfilment_order_lines_source BEFORE UPDATE ON fulfilment_order_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('stock_item_id', 'sku', 'title');

-- ---------------------------------------------------------------------------
-- Shipments. `status` says where the parcel is; these columns say which outside call is still owed.
-- ---------------------------------------------------------------------------
ALTER TABLE shipments
  ADD COLUMN created_by            uuid,
  ADD COLUMN weight_g              int CHECK (weight_g BETWEEN 1 AND 1000000),
  -- pending until the carrier definitely answered; refused only on a definite no.
  ADD COLUMN label_status          text NOT NULL DEFAULT 'pending' CHECK (label_status IN ('pending', 'ready', 'refused')),
  ADD COLUMN label_attempts        int  NOT NULL DEFAULT 0 CHECK (label_attempts >= 0),  -- 0: the carrier was never asked
  ADD COLUMN label_asked_at        timestamptz,   -- the last time
  ADD COLUMN void_requested_at     timestamptz,
  ADD COLUMN handover_requested_at timestamptz,
  ADD COLUMN handover_requested_by uuid,
  ADD COLUMN orders_recorded_at    timestamptz,   -- orders counted the units
  ADD COLUMN last_error_code       text CHECK (last_error_code ~ '^[a-z0-9_.]{1,100}$'),
  ADD COLUMN attempts              int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_attempt_at       timestamptz,
  ADD CONSTRAINT label_ready_is_complete CHECK (label_status <> 'ready' OR (tracking_number IS NOT NULL AND label_object_key IS NOT NULL)),
  ADD CONSTRAINT handover_needs_label CHECK (handover_requested_at IS NULL OR label_status = 'ready'),
  ADD CONSTRAINT handover_names_staff CHECK ((handover_requested_at IS NULL) = (handover_requested_by IS NULL)),
  ADD CONSTRAINT void_or_handover CHECK (void_requested_at IS NULL OR handover_requested_at IS NULL),
  -- Once inventory has taken the units off the shelf, the label can no longer be voided.
  ADD CONSTRAINT voided_before_inventory CHECK (inventory_ship_ref IS NULL OR (status <> 'voided' AND void_requested_at IS NULL));
CREATE INDEX shipments_by_fulfilment_order ON shipments (tenant_id, fulfilment_order_id);
CREATE INDEX shipments_problem ON shipments (tenant_id, fulfilment_order_id) WHERE last_error_code IS NOT NULL AND status = 'label_created';
CREATE INDEX shipments_due ON shipments (next_attempt_at) WHERE next_attempt_at IS NOT NULL;
CREATE INDEX shipment_lines_by_fulfilment_order ON shipment_lines (tenant_id, fulfilment_order_id, order_line_no);

ALTER TABLE pickups
  ADD COLUMN handover_requested_at timestamptz,
  ADD COLUMN orders_recorded_at    timestamptz,
  ADD COLUMN code_failures         int NOT NULL DEFAULT 0 CHECK (code_failures BETWEEN 0 AND 5),
  ADD COLUMN last_error_code       text CHECK (last_error_code ~ '^[a-z0-9_.]{1,100}$'),
  ADD COLUMN attempts              int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_attempt_at       timestamptz,   -- while ready: its deadline
  ADD CONSTRAINT handover_is_verified CHECK (handover_requested_at IS NULL OR (verified_by IS NOT NULL AND verified_by_staff IS NOT NULL)),
  -- A handover in flight must end first: its units may already have left inventory.
  ADD CONSTRAINT ended_without_handover CHECK (status NOT IN ('expired', 'cancelled')
    OR (handover_requested_at IS NULL AND inventory_ship_ref IS NULL));
CREATE INDEX pickups_problem ON pickups (tenant_id, fulfilment_order_id) WHERE last_error_code IS NOT NULL AND status IN ('preparing', 'ready');
CREATE INDEX pickups_due ON pickups (next_attempt_at) WHERE next_attempt_at IS NOT NULL;

-- What the carrier or inventory confirmed stays as confirmed.
CREATE FUNCTION handover_stands() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.inventory_ship_ref IS NOT NULL AND OLD.handover_requested_at IS NOT NULL
     AND NEW.handover_requested_at IS DISTINCT FROM OLD.handover_requested_at THEN
    RAISE EXCEPTION '% %: inventory has shipped it, the handover cannot be withdrawn', TG_TABLE_NAME, OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shipments_handover_stands BEFORE UPDATE ON shipments FOR EACH ROW EXECUTE FUNCTION handover_stands();
CREATE TRIGGER pickups_handover_stands   BEFORE UPDATE ON pickups   FOR EACH ROW EXECUTE FUNCTION handover_stands();

CREATE FUNCTION shipments_label_stands() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.tracking_number IS NOT NULL AND NEW.tracking_number IS DISTINCT FROM OLD.tracking_number
     OR OLD.label_status <> 'pending' AND NEW.label_status <> OLD.label_status THEN
    RAISE EXCEPTION 'shipment %: the carrier''s answer is fixed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shipments_label_stands BEFORE UPDATE ON shipments
  FOR EACH ROW EXECUTE FUNCTION shipments_label_stands();

-- New work, and a handover, need a fulfilment order that is still wanted. Taking its lock here means a
-- cancellation and a packer (or a handover) can never both win.
CREATE FUNCTION fulfilment_work_allowed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  f fulfilment_orders%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.handover_requested_at IS NULL OR OLD.handover_requested_at IS NOT NULL THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT * INTO f FROM fulfilment_orders
   WHERE tenant_id = NEW.tenant_id AND id = NEW.fulfilment_order_id FOR NO KEY UPDATE;
  IF f.status NOT IN ('open', 'in_progress') OR f.stop_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'fulfilment order % is % or being stopped: no more work', f.id, f.status USING ERRCODE = 'check_violation';
  END IF;
  IF f.method <> TG_ARGV[0] THEN
    RAISE EXCEPTION 'fulfilment order % is for %, not %', f.id, f.method, TG_ARGV[0] USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shipments_work_allowed BEFORE INSERT OR UPDATE OF handover_requested_at ON shipments
  FOR EACH ROW EXECUTE FUNCTION fulfilment_work_allowed('ship');
CREATE TRIGGER pickups_work_allowed BEFORE INSERT OR UPDATE OF handover_requested_at ON pickups
  FOR EACH ROW EXECUTE FUNCTION fulfilment_work_allowed('pickup');

-- As 0001, and: a pickup order is fulfilled by its collection (0001 counted parcels only, so it never could
-- be), and nothing is cancelled while a handover is in flight or inventory has already shipped the units.
CREATE OR REPLACE FUNCTION fulfilment_orders_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  short int;
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM fulfilment_order_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'fulfilment order % cannot move from % to %', OLD.id, OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'fulfilled' AND NEW.method = 'pickup' THEN
      PERFORM 1 FROM pickups p WHERE p.tenant_id = NEW.tenant_id AND p.fulfilment_order_id = NEW.id AND p.status = 'collected';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'fulfilment order % has not been collected', NEW.id USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.status = 'fulfilled' THEN
      SELECT count(*) INTO short FROM fulfilment_order_lines fl
       WHERE fl.tenant_id = NEW.tenant_id AND fl.fulfilment_order_id = NEW.id
         AND fl.quantity - fl.cancelled_qty > (
               SELECT coalesce(sum(sl.quantity), 0) FROM shipment_lines sl
                 JOIN shipments s ON s.tenant_id = sl.tenant_id AND s.id = sl.shipment_id
                WHERE sl.tenant_id = fl.tenant_id AND sl.fulfilment_order_id = fl.fulfilment_order_id
                  AND sl.order_line_no = fl.order_line_no AND s.status NOT IN ('label_created', 'voided'));
      IF short > 0 THEN
        RAISE EXCEPTION 'fulfilment order % has % line(s) not fully shipped', NEW.id, short USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.status = 'cancelled' AND (EXISTS (
            SELECT 1 FROM shipments s WHERE s.tenant_id = NEW.tenant_id AND s.fulfilment_order_id = NEW.id
               AND (s.status NOT IN ('label_created', 'voided') OR s.handover_requested_at IS NOT NULL OR s.inventory_ship_ref IS NOT NULL))
         OR EXISTS (
            SELECT 1 FROM pickups p WHERE p.tenant_id = NEW.tenant_id AND p.fulfilment_order_id = NEW.id
               AND (p.status = 'collected' OR p.handover_requested_at IS NOT NULL OR p.inventory_ship_ref IS NOT NULL))) THEN
      RAISE EXCEPTION 'fulfilment order % has shipped parcels, or goods being handed over: it cannot be cancelled', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD.stop_requested_at IS NOT NULL AND NEW.stop_requested_at IS DISTINCT FROM OLD.stop_requested_at THEN
    RAISE EXCEPTION 'fulfilment order %: a stop is not withdrawn', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Tracking and the carrier inbox. A webhook can come before the service knows the parcel (the label's
-- answer was lost, or is still on its way), so what it said is kept and tried again. No free text: a
-- carrier's description can name the person who took the parcel.
-- ---------------------------------------------------------------------------
ALTER TABLE tracking_events
  ADD COLUMN reason_code text CHECK (reason_code ~ '^[a-z0-9_]{1,64}$');

ALTER TABLE carrier_webhook_inbox
  ADD COLUMN tracking_number text,
  ADD COLUMN carrier_status  text,
  ADD COLUMN mapped_status   text CHECK (mapped_status IN ('in_transit', 'delivered', 'exception', 'returned_to_sender')),
  ADD COLUMN reason_code     text CHECK (reason_code ~ '^[a-z0-9_]{1,64}$'),
  ADD COLUMN occurred_at     timestamptz,
  ADD COLUMN attempts        int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_attempt_at timestamptz,
  ADD CONSTRAINT carrier_webhook_waits_only_if_verified CHECK (next_attempt_at IS NULL OR signature_verified);
CREATE INDEX carrier_webhook_inbox_due ON carrier_webhook_inbox (next_attempt_at) WHERE next_attempt_at IS NOT NULL;
-- The service keeps a bounded number of unverified deliveries per account and hour.
CREATE INDEX carrier_webhook_inbox_unverified ON carrier_webhook_inbox (tenant_id, carrier_account_id, received_at)
  WHERE NOT signature_verified;
CREATE TRIGGER carrier_webhook_inbox_fixed BEFORE UPDATE ON carrier_webhook_inbox
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('signature_verified', 'payload_sha256', 'payload_object_key', 'event_type',
    'tracking_number', 'carrier_status', 'mapped_status', 'reason_code', 'occurred_at');

-- The webhook's lookup knows the account only, not the tenant.
CREATE UNIQUE INDEX carrier_accounts_by_id ON carrier_accounts (id);
CREATE TRIGGER carrier_accounts_identity BEFORE UPDATE ON carrier_accounts
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'carrier', 'mode');

-- ---------------------------------------------------------------------------
-- RLS and privileges. Workers list due work across tenants as svc_maintenance, reading only what locates
-- it, then do each piece inside its tenant as app_rw.
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('orders_seen');
GRANT SELECT, INSERT, UPDATE ON orders_seen TO app_rw;
GRANT SELECT (tenant_id, order_id, next_attempt_at) ON orders_seen TO svc_maintenance;
GRANT SELECT (tenant_id, id, next_attempt_at) ON shipments, pickups TO svc_maintenance;
-- A webhook names only the account: its tenant is looked up by that one key.
GRANT SELECT (tenant_id, id) ON carrier_accounts TO svc_maintenance;
