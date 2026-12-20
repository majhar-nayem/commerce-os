-- inventory service: locations, stock items, reservations and the stock movement ledger.
-- Spec: docs/spec/08-database-design.md §8.24.5, docs/spec/05-domain-model.md §5.14.4 (STK-1, STK-2).
--
-- No-oversell is enforced here, not in application code (STK-1). Every change to on_hand or reserved is a
-- row in stock_movements; a trigger applies it to stock_items with one UPDATE that takes the row lock, and
-- the CHECK constraints on stock_items reject any movement that would oversell. Reservations with several
-- lines lock their stock items in ascending stock_item_id order, so two reservations cannot deadlock.
--
-- SQLSTATE CO001 = out of stock. Checkout's reservation step maps it to OUT_OF_STOCK.

CREATE TABLE stock_locations (
  tenant_id       uuid        NOT NULL,
  id              uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id     uuid        NOT NULL,
  code            text        NOT NULL CHECK (code ~ '^[A-Z0-9-]{2,20}$'),
  name            text        NOT NULL,
  kind            text        NOT NULL CHECK (kind IN ('warehouse', 'store')),
  country         char(2)     NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  pickup_enabled  boolean     NOT NULL DEFAULT false,
  status          text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, merchant_id, code)
);

-- ---------------------------------------------------------------------------
-- Stock items: the unit of contention. INV-STK-1 lives in these CHECKs.
-- ---------------------------------------------------------------------------
CREATE TABLE stock_items (
  tenant_id            uuid        NOT NULL,
  id                   uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id          uuid        NOT NULL,
  variant_id           uuid        NOT NULL,            -- catalog variant (another service)
  location_id          uuid        NOT NULL,
  on_hand              bigint      NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved             bigint      NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  backorder_limit      bigint      NOT NULL DEFAULT 0 CHECK (backorder_limit >= 0),   -- 0 = policy 'deny'
  low_stock_threshold  bigint      CHECK (low_stock_threshold >= 0),
  version              bigint      NOT NULL DEFAULT 1,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id),
  UNIQUE (tenant_id, variant_id, location_id),
  CONSTRAINT stock_items_no_oversell CHECK (reserved <= on_hand + backorder_limit)  -- INV-STK-1
);
CREATE INDEX stock_items_by_variant ON stock_items (tenant_id, variant_id);

-- Quantities move only through the ledger (INV-STK-2); the app role may change settings only.
CREATE TRIGGER stock_items_quantity_guard BEFORE UPDATE ON stock_items
  FOR EACH ROW WHEN (pg_has_role(current_user, 'app_rw', 'MEMBER'))
  EXECUTE FUNCTION forbid_column_updates('on_hand', 'reserved', 'variant_id', 'location_id', 'merchant_id');

-- ---------------------------------------------------------------------------
-- Reservations: one per owner (INV-STK-3). Checkout reservations expire; order reservations do not.
-- Written only by the functions below.
-- ---------------------------------------------------------------------------
CREATE TABLE reservations (
  tenant_id     uuid        NOT NULL,
  id            uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id   uuid        NOT NULL,
  owner         text        NOT NULL CHECK (owner ~ '^(checkout|order):[0-9a-f-]{36}$'),
  status        text        NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'confirmed', 'released', 'expired', 'fulfilled')),
  expires_at    timestamptz,
  order_id      uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, owner),                                                     -- INV-STK-3
  CONSTRAINT checkout_holds_expire CHECK (owner NOT LIKE 'checkout:%' OR status <> 'held' OR expires_at IS NOT NULL),
  CONSTRAINT confirmed_has_order CHECK (status NOT IN ('confirmed', 'fulfilled') OR order_id IS NOT NULL)
);
CREATE INDEX reservations_expiring ON reservations (expires_at) WHERE status = 'held';

CREATE TABLE reservation_lines (
  tenant_id        uuid    NOT NULL,
  reservation_id   uuid    NOT NULL,
  stock_item_id    uuid    NOT NULL,
  quantity         bigint  NOT NULL CHECK (quantity > 0),
  shipped_quantity bigint  NOT NULL DEFAULT 0 CHECK (shipped_quantity >= 0),
  PRIMARY KEY (tenant_id, reservation_id, stock_item_id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservations (tenant_id, id),
  FOREIGN KEY (tenant_id, stock_item_id)  REFERENCES stock_items (tenant_id, id),
  CONSTRAINT shipped_within_reserved CHECK (shipped_quantity <= quantity)
);

-- ---------------------------------------------------------------------------
-- Stock movements: the append-only ledger, partitioned by month. Σ delta_on_hand = on_hand (INV-STK-2).
-- ---------------------------------------------------------------------------
CREATE TABLE stock_movements (
  tenant_id        uuid        NOT NULL,
  id               uuid        NOT NULL DEFAULT uuidv7(),
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  stock_item_id    uuid        NOT NULL,
  kind             text        NOT NULL CHECK (kind IN ('receive', 'adjust', 'reserve', 'release', 'expire',
                                                        'ship', 'return_restock', 'transfer_out', 'transfer_in')),
  quantity         bigint      NOT NULL CHECK (quantity <> 0),
  delta_on_hand    bigint      NOT NULL DEFAULT 0,   -- derived by the trigger from kind and quantity
  delta_reserved   bigint      NOT NULL DEFAULT 0,
  on_hand_after    bigint      NOT NULL DEFAULT 0,   -- set by the trigger
  reserved_after   bigint      NOT NULL DEFAULT 0,
  reservation_id   uuid,
  reference        text,                             -- purchase order, transfer, return, count sheet ...
  reason           text,
  actor            text        NOT NULL,
  PRIMARY KEY (tenant_id, id, recorded_at),
  FOREIGN KEY (tenant_id, stock_item_id) REFERENCES stock_items (tenant_id, id),
  CONSTRAINT movement_sign CHECK (kind = 'adjust' OR quantity > 0),
  CONSTRAINT adjust_has_reason CHECK (kind <> 'adjust' OR (reason IS NOT NULL AND length(reason) >= 5)),
  CONSTRAINT reservation_kinds_reference_one CHECK (
    (kind IN ('reserve', 'release', 'expire', 'ship')) = (reservation_id IS NOT NULL))
) PARTITION BY RANGE (recorded_at);
CREATE INDEX stock_movements_by_item ON stock_movements (tenant_id, stock_item_id, recorded_at);
-- inventory_ship's repeat-shipment check and reservation audits look movements up by reservation.
CREATE INDEX stock_movements_by_reservation ON stock_movements (tenant_id, reservation_id) WHERE reservation_id IS NOT NULL;

-- Reservation movements come only from the reservation functions (which run as the owner); an app-written
-- 'release' could otherwise free stock that a live reservation still holds. A trigger's WHEN clause sees the
-- statement's user, so this fires for direct app inserts only. Named to fire before stock_movement_apply.
CREATE FUNCTION refuse_reservation_movement() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% movements are written by the reservation functions only', NEW.kind
    USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER stock_movement_00_guard BEFORE INSERT ON stock_movements
  FOR EACH ROW WHEN (pg_has_role(current_user, 'app_rw', 'MEMBER') AND NEW.kind IN ('reserve', 'release', 'expire', 'ship'))
  EXECUTE FUNCTION refuse_reservation_movement();

-- Derive the deltas from kind and quantity, then apply them under the stock item's row lock.
CREATE FUNCTION stock_movement_apply() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  NEW.delta_on_hand := CASE WHEN NEW.kind IN ('receive', 'return_restock', 'transfer_in', 'adjust') THEN NEW.quantity
                            WHEN NEW.kind IN ('transfer_out', 'ship') THEN -NEW.quantity ELSE 0 END;
  NEW.delta_reserved := CASE WHEN NEW.kind = 'reserve' THEN NEW.quantity
                             WHEN NEW.kind IN ('release', 'expire', 'ship') THEN -NEW.quantity ELSE 0 END;
  BEGIN
    UPDATE stock_items
       SET on_hand = on_hand + NEW.delta_on_hand, reserved = reserved + NEW.delta_reserved,
           version = version + 1, updated_at = now()
     WHERE tenant_id = NEW.tenant_id AND id = NEW.stock_item_id
    RETURNING on_hand, reserved INTO NEW.on_hand_after, NEW.reserved_after;
  EXCEPTION WHEN check_violation THEN
    IF NEW.kind = 'reserve' THEN
      RAISE EXCEPTION 'out of stock: stock item % cannot reserve % more', NEW.stock_item_id, NEW.quantity
        USING ERRCODE = 'CO001', DETAIL = 'INV-STK-1 no oversell';
    END IF;
    RAISE;
  END;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock item % not found', NEW.stock_item_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_movement_apply BEFORE INSERT ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION stock_movement_apply();

-- ---------------------------------------------------------------------------
-- Reservation operations (the inventory gRPC API calls these). All are idempotent and run as the owner,
-- so the app role never writes reservations or reservation movements directly. RLS is forced on every
-- table, so the caller's app.tenant_id still scopes every statement inside them.
-- ---------------------------------------------------------------------------

-- Reserve all lines or none. lines = [{"stock_item_id": uuid, "quantity": n}, ...].
-- Re-calling with the same owner returns the existing reservation without reserving again (INV-STK-3).
CREATE FUNCTION inventory_reserve(p_tenant uuid, p_merchant uuid, p_owner text, p_lines jsonb,
                                  p_expires_at timestamptz, p_actor text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  rid  uuid;
  l    record;
  n    int := 0;
BEGIN
  INSERT INTO reservations (tenant_id, merchant_id, owner, expires_at)
  VALUES (p_tenant, p_merchant, p_owner, p_expires_at)
  ON CONFLICT (tenant_id, owner) DO NOTHING
  RETURNING id INTO rid;
  IF rid IS NULL THEN                                   -- a retry: already applied
    SELECT id INTO rid FROM reservations WHERE tenant_id = p_tenant AND owner = p_owner;
    RETURN rid;
  END IF;
  -- Fixed lock order (STK-1): ascending stock_item_id, duplicate lines merged.
  FOR l IN SELECT (e ->> 'stock_item_id')::uuid AS stock_item_id, sum((e ->> 'quantity')::bigint) AS quantity
             FROM jsonb_array_elements(p_lines) AS e
            GROUP BY 1 ORDER BY 1 LOOP
    INSERT INTO reservation_lines (tenant_id, reservation_id, stock_item_id, quantity)
    VALUES (p_tenant, rid, l.stock_item_id, l.quantity);
    INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reservation_id, actor)
    VALUES (p_tenant, l.stock_item_id, 'reserve', l.quantity, rid, p_actor);
    n := n + 1;
  END LOOP;
  IF n = 0 THEN
    RAISE EXCEPTION 'reservation % has no lines', p_owner USING ERRCODE = 'check_violation';
  END IF;
  RETURN rid;
END $$;

-- held -> released | expired: returns exactly the reserved quantities (INV-STK-4). Idempotent.
CREATE FUNCTION inventory_release(p_tenant uuid, p_reservation uuid, p_to text, p_actor text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  l record;
BEGIN
  IF p_to NOT IN ('released', 'expired') THEN
    RAISE EXCEPTION 'release target must be released or expired' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE reservations SET status = p_to, updated_at = now()
   WHERE tenant_id = p_tenant AND id = p_reservation AND status = 'held';
  IF NOT FOUND THEN
    RETURN false;                                       -- already released, expired or confirmed
  END IF;
  FOR l IN SELECT stock_item_id, quantity FROM reservation_lines
            WHERE tenant_id = p_tenant AND reservation_id = p_reservation ORDER BY stock_item_id LOOP
    INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reservation_id, actor)
    VALUES (p_tenant, l.stock_item_id, CASE p_to WHEN 'released' THEN 'release' ELSE 'expire' END,
            l.quantity, p_reservation, p_actor);
  END LOOP;
  RETURN true;
END $$;

-- held -> confirmed at order placement (the checkout pivot). Stock stays reserved until shipped.
CREATE FUNCTION inventory_confirm(p_tenant uuid, p_reservation uuid, p_order uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE reservations SET status = 'confirmed', order_id = p_order, expires_at = NULL, updated_at = now()
   WHERE tenant_id = p_tenant AND id = p_reservation AND status = 'held';
  IF FOUND THEN
    RETURN true;
  END IF;
  PERFORM 1 FROM reservations WHERE tenant_id = p_tenant AND id = p_reservation
                                AND status IN ('confirmed', 'fulfilled') AND order_id = p_order;
  IF FOUND THEN
    RETURN false;                                       -- retry of the same confirmation
  END IF;
  RAISE EXCEPTION 'reservation % cannot be confirmed for order %', p_reservation, p_order
    USING ERRCODE = 'check_violation';
END $$;

-- Ship part of a confirmed reservation line: on_hand and reserved both fall by the quantity.
-- Idempotent per shipment reference.
CREATE FUNCTION inventory_ship(p_tenant uuid, p_reservation uuid, p_stock_item uuid, p_quantity bigint,
                               p_shipment_ref text, p_actor text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM reservations WHERE tenant_id = p_tenant AND id = p_reservation AND status = 'confirmed' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation % is not confirmed', p_reservation USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM stock_movements WHERE tenant_id = p_tenant AND reservation_id = p_reservation
                                   AND stock_item_id = p_stock_item AND kind = 'ship' AND reference = p_shipment_ref;
  IF FOUND THEN
    RETURN false;                                       -- this shipment was already applied
  END IF;
  UPDATE reservation_lines SET shipped_quantity = shipped_quantity + p_quantity
   WHERE tenant_id = p_tenant AND reservation_id = p_reservation AND stock_item_id = p_stock_item;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock item % is not in reservation %', p_stock_item, p_reservation USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reservation_id, reference, actor)
  VALUES (p_tenant, p_stock_item, 'ship', p_quantity, p_reservation, p_shipment_ref, p_actor);
  UPDATE reservations r SET status = 'fulfilled', updated_at = now()
   WHERE r.tenant_id = p_tenant AND r.id = p_reservation
     AND NOT EXISTS (SELECT 1 FROM reservation_lines l WHERE l.tenant_id = p_tenant
                        AND l.reservation_id = p_reservation AND l.shipped_quantity < l.quantity);
  RETURN true;
END $$;

-- confirmed -> released when the order is cancelled (saga S5): gives back exactly the reserved quantities.
-- Only while nothing has shipped (INV-O-4). It takes the reservation row lock that inventory_ship takes, so a
-- cancellation and a shipment of the same reservation serialise and cannot both succeed. Idempotent.
CREATE FUNCTION inventory_cancel(p_tenant uuid, p_reservation uuid, p_order uuid, p_actor text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r record;
  l record;
BEGIN
  SELECT status, order_id INTO r FROM reservations WHERE tenant_id = p_tenant AND id = p_reservation FOR UPDATE;
  IF p_order IS NULL OR NOT FOUND OR r.order_id IS DISTINCT FROM p_order THEN
    RAISE EXCEPTION 'reservation % is not confirmed for order %', p_reservation, p_order
      USING ERRCODE = 'check_violation', DETAIL = 'wrong order: nothing was released';
  END IF;
  IF r.status = 'released' THEN
    RETURN false;                                       -- retry of the same cancellation
  END IF;
  IF r.status <> 'confirmed' OR EXISTS (SELECT 1 FROM reservation_lines WHERE tenant_id = p_tenant
                                          AND reservation_id = p_reservation AND shipped_quantity > 0) THEN
    RAISE EXCEPTION 'reservation % has shipped stock: the order can no longer be cancelled', p_reservation
      USING ERRCODE = 'check_violation', DETAIL = 'INV-O-4';
  END IF;
  UPDATE reservations SET status = 'released', updated_at = now() WHERE tenant_id = p_tenant AND id = p_reservation;
  FOR l IN SELECT stock_item_id, quantity FROM reservation_lines
            WHERE tenant_id = p_tenant AND reservation_id = p_reservation ORDER BY stock_item_id LOOP
    INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reservation_id, reference, actor)
    VALUES (p_tenant, l.stock_item_id, 'release', l.quantity, p_reservation, 'order:' || p_order, p_actor);
  END LOOP;
  RETURN true;
END $$;

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('stock_locations');
CALL enable_tenant_rls('stock_items');
CALL enable_tenant_rls('reservations');
CALL enable_tenant_rls('reservation_lines');
CALL enable_tenant_rls('stock_movements');

GRANT SELECT, INSERT, UPDATE ON stock_locations, stock_items TO app_rw;
GRANT SELECT ON reservations, reservation_lines TO app_rw;            -- written only by the functions
GRANT SELECT, INSERT ON stock_movements TO app_rw;                    -- append-only; reservation kinds refused
REVOKE EXECUTE ON FUNCTION inventory_reserve(uuid, uuid, text, jsonb, timestamptz, text),
                           inventory_release(uuid, uuid, text, text),
                           inventory_confirm(uuid, uuid, uuid),
                           inventory_ship(uuid, uuid, uuid, bigint, text, text),
                           inventory_cancel(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION inventory_reserve(uuid, uuid, text, jsonb, timestamptz, text),
                          inventory_release(uuid, uuid, text, text),
                          inventory_confirm(uuid, uuid, uuid),
                          inventory_ship(uuid, uuid, uuid, bigint, text, text),
                          inventory_cancel(uuid, uuid, uuid, text) TO app_rw;
