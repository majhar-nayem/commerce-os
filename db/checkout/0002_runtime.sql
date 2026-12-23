-- checkout 0002: what the running service needs on top of the saga's shape (0001).
-- Spec: docs/spec/08-database-design.md §8.24.6.
--
--   checkout_lines     the cart lines the checkout priced, copied once at start (carts are mutable and
--                      not authoritative, §8.24.6), so a resumed saga reserves exactly what was quoted
--   checkout_details   the rest of StartCheckout: codes, destination, the request hash that makes a
--                      replay detectable, and personal data sealed by the service (AES-256-GCM). The
--                      sealed fields are cleared by the database the moment the checkout completes or
--                      ends: orders keeps the address from then on, and checkout keeps nothing.
--   lease              one driver at a time per checkout, fenced: every saga write checks the lease it
--                      holds, so a driver that stalled past its lease cannot write over its successor
--   recovery indexes   for the sweeper, which resumes stalled sagas across tenants as svc_maintenance

-- ---------------------------------------------------------------------------
-- Lines: written once, in the transaction that creates the checkout, and never changed.
-- ---------------------------------------------------------------------------
CREATE TABLE checkout_lines (
  tenant_id    uuid    NOT NULL,
  checkout_id  uuid    NOT NULL,
  variant_id   uuid    NOT NULL,
  quantity     int     NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  PRIMARY KEY (tenant_id, checkout_id, variant_id),
  FOREIGN KEY (tenant_id, checkout_id) REFERENCES checkouts (tenant_id, id)
);

-- A checkout has lines only while it is open and has no quote yet: the quote prices these lines, so
-- adding one afterwards would reserve and charge something nobody priced.
CREATE FUNCTION checkout_lines_before_quote() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st text;
  q  uuid;
BEGIN
  SELECT status, quote_id INTO st, q FROM checkouts
   WHERE tenant_id = NEW.tenant_id AND id = NEW.checkout_id FOR NO KEY UPDATE;
  IF st IS DISTINCT FROM 'open' OR q IS NOT NULL THEN
    RAISE EXCEPTION 'checkout % lines are fixed once it is priced (status %)', NEW.checkout_id, st
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER checkout_lines_before_quote BEFORE INSERT ON checkout_lines
  FOR EACH ROW EXECUTE FUNCTION checkout_lines_before_quote();

-- ---------------------------------------------------------------------------
-- Details
-- ---------------------------------------------------------------------------
CREATE TABLE checkout_details (
  tenant_id          uuid        NOT NULL,
  checkout_id        uuid        NOT NULL,
  -- SHA-256 of the canonical StartCheckout request: the same Idempotency-Key with another request is refused.
  request_hash       bytea       NOT NULL CHECK (octet_length(request_hash) = 32),
  codes              text[]      NOT NULL DEFAULT '{}' CHECK (cardinality(codes) <= 10),
  ship_country       char(2)     CHECK (ship_country ~ '^[A-Z]{2}$'),
  ship_subdivision   text        NOT NULL DEFAULT '' CHECK (length(ship_subdivision) <= 3),
  shipping_rate_id   uuid,
  -- Sealed by the service with the key named by key_ref, the checkout as associated data, so a sealed
  -- value copied to another checkout or tenant does not open. Contact: email, name, phone, address.
  -- Gift cards: the codes and amounts the shopper chose, until pricing holds them.
  key_ref            text        CHECK (key_ref ~ '^[a-z0-9:/._-]{1,100}$'),
  contact_sealed     bytea       CHECK (octet_length(contact_sealed) BETWEEN 29 AND 16384),
  gift_cards_sealed  bytea       CHECK (octet_length(gift_cards_sealed) BETWEEN 29 AND 4096),
  cleared_at         timestamptz,
  PRIMARY KEY (tenant_id, checkout_id),
  FOREIGN KEY (tenant_id, checkout_id) REFERENCES checkouts (tenant_id, id),
  CONSTRAINT sealed_needs_key CHECK ((contact_sealed IS NULL AND gift_cards_sealed IS NULL) OR key_ref IS NOT NULL),
  CONSTRAINT destination_complete CHECK (ship_country IS NOT NULL OR (ship_subdivision = '' AND shipping_rate_id IS NULL)),
  CONSTRAINT cleared_means_empty CHECK (cleared_at IS NULL OR (contact_sealed IS NULL AND gift_cards_sealed IS NULL))
);

CREATE TRIGGER checkout_details_immutable BEFORE UPDATE ON checkout_details
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('request_hash', 'codes', 'ship_country', 'ship_subdivision',
                                                      'shipping_rate_id', 'key_ref');

-- Sealed data may only go away: it is never replaced, and once cleared it never comes back.
CREATE FUNCTION checkout_details_only_clear() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.contact_sealed IS NOT NULL AND NEW.contact_sealed IS DISTINCT FROM OLD.contact_sealed)
     OR (NEW.gift_cards_sealed IS NOT NULL AND NEW.gift_cards_sealed IS DISTINCT FROM OLD.gift_cards_sealed) THEN
    RAISE EXCEPTION 'checkout % sealed details can be cleared, never rewritten', OLD.checkout_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cleared_at IS NOT NULL AND NEW.cleared_at IS DISTINCT FROM OLD.cleared_at THEN
    RAISE EXCEPTION 'checkout % details were already cleared', OLD.checkout_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER checkout_details_only_clear BEFORE UPDATE ON checkout_details
  FOR EACH ROW EXECUTE FUNCTION checkout_details_only_clear();

-- The moment a checkout completes or ends, its personal data goes: orders holds the address of a placed
-- order (encrypted under the customer's key, CU-1), and an ended checkout needs none. Done here, in the
-- transaction that changes the status, so no code path can forget it.
CREATE FUNCTION checkout_clear_on_end() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE checkout_details SET contact_sealed = NULL, gift_cards_sealed = NULL, cleared_at = now()
   WHERE tenant_id = NEW.tenant_id AND checkout_id = NEW.id AND cleared_at IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER checkout_clear_on_end AFTER UPDATE OF status ON checkouts
  FOR EACH ROW WHEN (NEW.status IN ('completed', 'abandoned', 'failed', 'expired') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION checkout_clear_on_end();

-- ---------------------------------------------------------------------------
-- Driver lease. Remote calls are made outside any transaction, so a row lock cannot serialise drivers:
-- a lease can. A driver takes it with a conditional UPDATE, and every write it makes afterwards locks
-- the row WHERE lease_owner is itself and the lease is live (by the database's clock), so a driver whose
-- lease lapsed finds nothing to write and stops.
-- ---------------------------------------------------------------------------
ALTER TABLE checkouts
  ADD COLUMN lease_owner uuid,
  ADD COLUMN lease_until timestamptz,
  ADD CONSTRAINT lease_complete CHECK ((lease_owner IS NULL) = (lease_until IS NULL));

-- ---------------------------------------------------------------------------
-- Recovery. The sweeper (svc_maintenance, BYPASSRLS) lists work across tenants by these indexes, then
-- does each piece in that tenant's transaction as app_rw, so it reads only what it needs to find work.
--   checkouts_to_sweep (0001)        open / awaiting_payment / compensating, by expiry
--   checkouts_waiting                awaiting_payment (poll the payment), placing_order (resume the pivot) and
--                                    compensating (finish an undo whose outcome was unknown), by last change
--   checkout_steps_post_pivot_open   post-pivot steps not yet succeeded, by last outcome (forward recovery, CK-3)
-- ---------------------------------------------------------------------------
CREATE INDEX checkouts_waiting ON checkouts (updated_at) WHERE status IN ('awaiting_payment', 'placing_order', 'compensating');
-- redeem_stored_value (allowed by 0001) is not a separate step: pricing.redeem settles promotions and
-- gift cards together, so the service never writes it.
CREATE INDEX checkout_steps_post_pivot_open ON checkout_steps ((coalesce(finished_at, started_at)))
  WHERE step IN ('confirm_stock', 'redeem_promotions') AND state <> 'succeeded';

GRANT SELECT (tenant_id, id, status, expires_at, updated_at, lease_until) ON checkouts TO svc_maintenance;
GRANT SELECT (tenant_id, checkout_id, step, state, attempts, started_at, finished_at) ON checkout_steps TO svc_maintenance;

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('checkout_lines');
CALL enable_tenant_rls('checkout_details');

GRANT SELECT, INSERT ON checkout_lines TO app_rw;
GRANT SELECT, INSERT ON checkout_details TO app_rw;
GRANT UPDATE (contact_sealed, gift_cards_sealed, cleared_at) ON checkout_details TO app_rw;
