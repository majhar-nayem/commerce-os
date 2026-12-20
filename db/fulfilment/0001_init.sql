-- fulfilment service: fulfilment orders, shipments, pickups and the carrier webhook inbox.
-- Spec: docs/spec/08-database-design.md §8.24.8, docs/spec/05-domain-model.md §5.14.8.
-- A fulfilment order is created from OrderPlaced per stock location. Carriers sit behind a CarrierAdapter
-- port (sandbox adapter first); their credentials live in the secret store and are referenced, never stored.

-- ---------------------------------------------------------------------------
-- Carrier accounts
-- ---------------------------------------------------------------------------
CREATE TABLE carrier_accounts (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id          uuid        NOT NULL,
  carrier              text        NOT NULL CHECK (carrier ~ '^[a-z][a-z0-9_]{1,31}$'),   -- adapter key, e.g. 'sandbox'
  mode                 text        NOT NULL CHECK (mode IN ('sandbox', 'live')),
  credentials_ref      text        NOT NULL CHECK (credentials_ref ~ '^(vault|kms|sm)://'),
  webhook_secret_ref   text        CHECK (webhook_secret_ref ~ '^(vault|kms|sm)://'),
  status               text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- Fulfilment orders and their lines
-- ---------------------------------------------------------------------------
CREATE TABLE fulfilment_order_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO fulfilment_order_transitions VALUES
  ('open', 'in_progress'), ('open', 'cancelled'),
  ('in_progress', 'fulfilled'), ('in_progress', 'cancelled');

CREATE TABLE fulfilment_orders (
  tenant_id     uuid        NOT NULL,
  id            uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id   uuid        NOT NULL,
  order_id      uuid        NOT NULL,            -- orders.orders.id (other service: no FK)
  location_id   uuid        NOT NULL,            -- inventory.stock_locations.id
  method        text        NOT NULL CHECK (method IN ('ship', 'pickup')),
  status        text        NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'in_progress', 'fulfilled', 'cancelled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  version       bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, order_id, location_id, method)      -- OrderPlaced is consumed idempotently
);
CREATE INDEX fulfilment_orders_open ON fulfilment_orders (tenant_id, location_id, created_at)
  WHERE status IN ('open', 'in_progress');
CREATE TRIGGER fulfilment_orders_identity BEFORE UPDATE ON fulfilment_orders
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('merchant_id', 'order_id', 'location_id', 'method');

CREATE TABLE fulfilment_order_lines (
  tenant_id              uuid  NOT NULL,
  fulfilment_order_id    uuid  NOT NULL,
  order_line_no          int   NOT NULL CHECK (order_line_no >= 1),
  variant_id             uuid  NOT NULL,
  quantity               int   NOT NULL CHECK (quantity >= 1),
  cancelled_qty          int   NOT NULL DEFAULT 0 CHECK (cancelled_qty >= 0),
  PRIMARY KEY (tenant_id, fulfilment_order_id, order_line_no),
  FOREIGN KEY (tenant_id, fulfilment_order_id) REFERENCES fulfilment_orders (tenant_id, id),
  CONSTRAINT cancelled_within_quantity CHECK (cancelled_qty <= quantity)
);
CREATE TRIGGER fulfilment_order_lines_frozen BEFORE UPDATE ON fulfilment_order_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('order_line_no', 'variant_id', 'quantity');

-- ---------------------------------------------------------------------------
-- Shipments
-- ---------------------------------------------------------------------------
CREATE TABLE shipment_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO shipment_transitions VALUES
  ('label_created', 'shipped'), ('label_created', 'voided'),
  ('shipped', 'in_transit'), ('shipped', 'delivered'), ('shipped', 'exception'),
  ('in_transit', 'delivered'), ('in_transit', 'exception'), ('in_transit', 'returned_to_sender'),
  ('exception', 'in_transit'), ('exception', 'delivered'), ('exception', 'returned_to_sender');

CREATE TABLE shipments (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  fulfilment_order_id  uuid        NOT NULL,
  carrier_account_id   uuid        NOT NULL,
  service              text        NOT NULL,
  tracking_number      text,
  label_object_key     text,                                   -- label PDF in the object store
  status               text        NOT NULL DEFAULT 'label_created'
                       CHECK (status IN ('label_created', 'shipped', 'in_transit', 'delivered', 'exception',
                                         'returned_to_sender', 'voided')),
  -- INV-F-2: the shipment reference inventory_ship confirmed for these lines
  inventory_ship_ref   text,
  shipped_at           timestamptz,
  delivered_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  version              bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, id, fulfilment_order_id),
  FOREIGN KEY (tenant_id, fulfilment_order_id) REFERENCES fulfilment_orders (tenant_id, id),
  FOREIGN KEY (tenant_id, carrier_account_id) REFERENCES carrier_accounts (tenant_id, id),
  UNIQUE (tenant_id, carrier_account_id, tracking_number),
  CONSTRAINT shipped_after_inventory CHECK (status IN ('label_created', 'voided') OR inventory_ship_ref IS NOT NULL),
  CONSTRAINT shipped_has_tracking CHECK (status IN ('label_created', 'voided') OR tracking_number IS NOT NULL),
  CONSTRAINT shipped_has_time CHECK ((status IN ('label_created', 'voided')) = (shipped_at IS NULL)),
  CONSTRAINT delivered_has_time CHECK ((status = 'delivered') = (delivered_at IS NOT NULL))
);
CREATE INDEX shipments_in_flight ON shipments (tenant_id, carrier_account_id, shipped_at)
  WHERE status IN ('shipped', 'in_transit', 'exception');

CREATE TRIGGER shipments_identity BEFORE UPDATE ON shipments
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('fulfilment_order_id', 'carrier_account_id');

CREATE FUNCTION shipments_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM shipment_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      -- carriers report out of order; the consumer records every tracking event but only advances along the graph
      RAISE EXCEPTION 'shipment % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'shipped' THEN
      NEW.shipped_at := now();
    ELSIF NEW.status = 'delivered' THEN
      NEW.delivered_at := now();
    END IF;
  END IF;
  IF OLD.inventory_ship_ref IS NOT NULL AND NEW.inventory_ship_ref IS DISTINCT FROM OLD.inventory_ship_ref THEN
    RAISE EXCEPTION 'shipment % inventory reference is fixed once confirmed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER shipments_transition BEFORE UPDATE ON shipments
  FOR EACH ROW EXECUTE FUNCTION shipments_transition();

CREATE TABLE shipment_lines (
  tenant_id            uuid NOT NULL,
  shipment_id          uuid NOT NULL,
  fulfilment_order_id  uuid NOT NULL,
  order_line_no        int  NOT NULL,
  quantity             int  NOT NULL CHECK (quantity >= 1),
  PRIMARY KEY (tenant_id, shipment_id, order_line_no),
  FOREIGN KEY (tenant_id, shipment_id, fulfilment_order_id) REFERENCES shipments (tenant_id, id, fulfilment_order_id),
  FOREIGN KEY (tenant_id, fulfilment_order_id, order_line_no)
    REFERENCES fulfilment_order_lines (tenant_id, fulfilment_order_id, order_line_no)
);
CREATE TRIGGER shipment_lines_frozen BEFORE UPDATE ON shipment_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('fulfilment_order_id', 'order_line_no', 'quantity');

-- INV-F-1: across shipments that are not voided, quantity per line ≤ assigned − cancelled. The fulfilment
-- order row is locked first (§8.15), so parallel packers cannot over-ship one line.
CREATE FUNCTION shipments_within_assigned() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad record;
BEGIN
  PERFORM 1 FROM fulfilment_orders WHERE tenant_id = NEW.tenant_id AND id = NEW.fulfilment_order_id FOR NO KEY UPDATE;
  SELECT fl.order_line_no, fl.quantity - fl.cancelled_qty AS allowed, coalesce(sum(sl.quantity), 0) AS packed INTO bad
    FROM fulfilment_order_lines fl
    LEFT JOIN shipment_lines sl ON sl.tenant_id = fl.tenant_id AND sl.fulfilment_order_id = fl.fulfilment_order_id
                               AND sl.order_line_no = fl.order_line_no
                               AND EXISTS (SELECT 1 FROM shipments s WHERE s.tenant_id = sl.tenant_id
                                             AND s.id = sl.shipment_id AND s.status <> 'voided')
   WHERE fl.tenant_id = NEW.tenant_id AND fl.fulfilment_order_id = NEW.fulfilment_order_id
   GROUP BY fl.order_line_no, fl.quantity, fl.cancelled_qty
  HAVING coalesce(sum(sl.quantity), 0) > fl.quantity - fl.cancelled_qty
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'fulfilment order % line % : % packed but only % to fulfil (INV-F-1)',
      NEW.fulfilment_order_id, bad.order_line_no, bad.packed, bad.allowed USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER shipment_lines_within_assigned AFTER INSERT ON shipment_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipments_within_assigned();
CREATE CONSTRAINT TRIGGER fulfilment_order_lines_within_assigned AFTER UPDATE OF cancelled_qty ON fulfilment_order_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shipments_within_assigned();

-- A fulfilment order is fulfilled only when every line has shipped in full, and cancelled only while
-- nothing has left the building.
CREATE FUNCTION fulfilment_orders_transition() RETURNS trigger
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
    IF NEW.status = 'fulfilled' THEN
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
    ELSIF NEW.status = 'cancelled' AND EXISTS (
            SELECT 1 FROM shipments s WHERE s.tenant_id = NEW.tenant_id AND s.fulfilment_order_id = NEW.id
               AND s.status NOT IN ('label_created', 'voided')) THEN
      RAISE EXCEPTION 'fulfilment order % has shipped parcels: it cannot be cancelled', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER fulfilment_orders_transition BEFORE UPDATE ON fulfilment_orders
  FOR EACH ROW EXECUTE FUNCTION fulfilment_orders_transition();

-- Tracking history: every carrier event is kept, de-duplicated, even when it does not advance the status.
CREATE TABLE tracking_events (
  tenant_id         uuid        NOT NULL,
  shipment_id       uuid        NOT NULL,
  carrier_event_id  text        NOT NULL,
  carrier_status    text        NOT NULL,
  mapped_status     text        CHECK (mapped_status IN ('in_transit', 'delivered', 'exception', 'returned_to_sender')),
  description       text,
  occurred_at       timestamptz NOT NULL,       -- carrier's time; may be earlier than events already seen
  recorded_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, shipment_id, carrier_event_id),
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id)
);
CREATE INDEX tracking_events_timeline ON tracking_events (tenant_id, shipment_id, occurred_at);

-- ---------------------------------------------------------------------------
-- Click and collect
-- ---------------------------------------------------------------------------
CREATE TABLE pickup_transitions (
  from_status  text NOT NULL,
  to_status    text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO pickup_transitions VALUES
  ('preparing', 'ready'), ('preparing', 'cancelled'),
  ('ready', 'collected'), ('ready', 'expired'), ('ready', 'cancelled');   -- collected, expired, cancelled are final

CREATE TABLE pickups (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  fulfilment_order_id  uuid        NOT NULL,
  status               text        NOT NULL DEFAULT 'preparing'
                       CHECK (status IN ('preparing', 'ready', 'collected', 'expired', 'cancelled')),
  code_hash            bytea       CHECK (octet_length(code_hash) = 32),      -- collection code, hashed
  ready_at             timestamptz,
  collect_by           timestamptz,
  collected_at         timestamptz,
  verified_by          text        CHECK (verified_by IN ('code', 'id_check')),
  verified_by_staff    uuid,
  inventory_ship_ref   text,                      -- the inventory ship movement for the handed-over stock (INV-F-2)
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, fulfilment_order_id),
  FOREIGN KEY (tenant_id, fulfilment_order_id) REFERENCES fulfilment_orders (tenant_id, id),
  CONSTRAINT ready_has_code_and_deadline CHECK (status IN ('preparing', 'cancelled')
    OR coalesce(code_hash IS NOT NULL AND ready_at IS NOT NULL AND collect_by > ready_at, false)),
  CONSTRAINT collected_is_verified CHECK ((status = 'collected')
    = (collected_at IS NOT NULL AND verified_by IS NOT NULL AND verified_by_staff IS NOT NULL)),
  -- As for shipments: goods leave only after inventory has shipped them, so stock falls and a cancellation
  -- racing the handover is refused by inventory (INV-O-4).
  CONSTRAINT collected_after_inventory CHECK (status <> 'collected' OR inventory_ship_ref IS NOT NULL)
);
CREATE INDEX pickups_ready ON pickups (tenant_id, collect_by) WHERE status = 'ready';

CREATE TRIGGER pickups_identity BEFORE UPDATE ON pickups
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('fulfilment_order_id');

CREATE FUNCTION pickups_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status THEN
    PERFORM 1 FROM pickup_transitions WHERE from_status = OLD.status AND to_status = NEW.status;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'pickup % cannot move from % to %', OLD.id, OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD.inventory_ship_ref IS NOT NULL AND NEW.inventory_ship_ref IS DISTINCT FROM OLD.inventory_ship_ref THEN
    RAISE EXCEPTION 'pickup % inventory reference cannot change', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pickups_transition BEFORE UPDATE ON pickups
  FOR EACH ROW EXECUTE FUNCTION pickups_transition();

-- ---------------------------------------------------------------------------
-- Carrier webhook inbox (INV-F-3), as for payment providers. Raw payloads live in the object store.
-- ---------------------------------------------------------------------------
CREATE TABLE carrier_webhook_inbox (
  tenant_id           uuid        NOT NULL,
  carrier_account_id  uuid        NOT NULL,
  carrier_event_id    text        NOT NULL,
  event_type          text        NOT NULL,
  signature_verified  boolean     NOT NULL,
  payload_sha256      bytea       NOT NULL CHECK (octet_length(payload_sha256) = 32),
  payload_object_key  text        NOT NULL,
  status              text        NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'ignored')),
  received_at         timestamptz NOT NULL DEFAULT now(),
  processed_at        timestamptz,
  PRIMARY KEY (tenant_id, carrier_account_id, carrier_event_id),
  FOREIGN KEY (tenant_id, carrier_account_id) REFERENCES carrier_accounts (tenant_id, id),
  CONSTRAINT carrier_webhook_processed_only_if_verified CHECK (status <> 'processed' OR signature_verified)
);
CREATE INDEX carrier_webhook_inbox_pending ON carrier_webhook_inbox (received_at) WHERE status = 'received';

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('carrier_accounts');
CALL enable_tenant_rls('fulfilment_orders');
CALL enable_tenant_rls('fulfilment_order_lines');
CALL enable_tenant_rls('shipments');
CALL enable_tenant_rls('shipment_lines');
CALL enable_tenant_rls('tracking_events');
CALL enable_tenant_rls('pickups');
CALL enable_tenant_rls('carrier_webhook_inbox');

GRANT SELECT ON fulfilment_order_transitions, shipment_transitions, pickup_transitions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON carrier_accounts, fulfilment_orders, fulfilment_order_lines, shipments, pickups,
  carrier_webhook_inbox TO app_rw;
GRANT SELECT, INSERT ON shipment_lines, tracking_events TO app_rw;
GRANT SELECT, DELETE ON carrier_webhook_inbox TO svc_maintenance;   -- retention
