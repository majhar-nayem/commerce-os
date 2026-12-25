-- The built-in `commerceos` connector (Part 05 §5.14.12): the store's own orders as an order source.
-- It reads orders.v1, payments.v1 and pricing.v1. An order event says which payment intent or which
-- stored-value account paid, but not the provider account behind the intent nor whether the instrument is a
-- gift card or store credit: `payments` and `pricing` say that, on other topics, in no order relative to it.
-- So every order version is kept here first, and imported once everything its tenders name is known.

-- A stream of events is neither an uploaded file nor a sync with a provider.
ALTER TABLE imports DROP CONSTRAINT imports_source_check,
  ADD CONSTRAINT imports_source_check
  CHECK (source IN ('file_upload', 'api_sync', 'webhook_batch', 'event_stream')) NOT VALID;
ALTER TABLE imports VALIDATE CONSTRAINT imports_source_check;   -- reads the table without blocking writers

-- Every version of every order, once: a redelivered event finds its row and changes nothing. A version is
-- imported (as a record, or because its content was already recorded) or refused with an import error.
CREATE TABLE commerceos_order_versions (
  tenant_id         uuid        NOT NULL,
  order_id          uuid        NOT NULL,
  version           int         NOT NULL CHECK (version >= 1),   -- the order's own version: the record's revision
  merchant_id       uuid        NOT NULL,
  event_id          uuid        NOT NULL,
  payload           jsonb       CHECK (jsonb_typeof(payload) = 'object'),  -- until settled; then the import's raw object has it
  payment_intents   uuid[]      NOT NULL,   -- what the tenders name, for the wait below
  stored_values     uuid[]      NOT NULL,
  status            text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'imported', 'refused')),
  import_id         uuid,
  received_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, order_id, version),
  FOREIGN KEY (tenant_id, import_id) REFERENCES imports (tenant_id, id),
  CONSTRAINT order_version_settled CHECK (CASE WHEN status = 'pending'
    THEN payload IS NOT NULL AND import_id IS NULL
    ELSE payload IS NULL AND import_id IS NOT NULL END)
);
CREATE INDEX commerceos_order_versions_pending ON commerceos_order_versions (tenant_id, merchant_id, order_id, version)
  WHERE status = 'pending';

-- Which provider account a payment intent belongs to. It never changes, so the first event that says it is enough.
CREATE TABLE commerceos_payment_intents (
  tenant_id            uuid NOT NULL,
  payment_intent_id    uuid NOT NULL,
  merchant_id          uuid NOT NULL,
  provider_account_id  uuid NOT NULL,
  PRIMARY KEY (tenant_id, payment_intent_id)
);

-- What kind of instrument a stored-value account is.
CREATE TABLE commerceos_stored_values (
  tenant_id     uuid NOT NULL,
  account_id    uuid NOT NULL,
  account_kind  text NOT NULL CHECK (account_kind IN ('gift_card', 'store_credit')),
  PRIMARY KEY (tenant_id, account_id)
);

-- The account a merchant's orders are recorded on, fixed by the first one recorded. An order's identity includes its
-- account, so moving to another one would record every order a second time.
CREATE TABLE commerceos_sources (
  tenant_id            uuid NOT NULL,
  merchant_id          uuid NOT NULL,
  provider_account_id  uuid NOT NULL,
  PRIMARY KEY (tenant_id, merchant_id)
);

CALL enable_tenant_rls('commerceos_order_versions');
CALL enable_tenant_rls('commerceos_sources');
CALL enable_tenant_rls('commerceos_payment_intents');
CALL enable_tenant_rls('commerceos_stored_values');

GRANT SELECT, INSERT ON commerceos_order_versions, commerceos_payment_intents, commerceos_stored_values,
  commerceos_sources TO app_rw;
GRANT UPDATE (status, import_id, payload) ON commerceos_order_versions TO app_rw;
-- The worker finds merchants with waiting orders across tenants, and nothing else about them.
GRANT SELECT (tenant_id, merchant_id, status, received_at) ON commerceos_order_versions TO svc_maintenance;
GRANT SELECT ON commerceos_sources TO svc_maintenance;

-- The same rules as in 0001, for a table that now fills by itself: the order's natural key is read first, so
-- its other revisions are always found by the unique index on it. Joined in one query, a planner without
-- statistics compared every order of the tenant with the new one, for each order written.
CREATE OR REPLACE FUNCTION order_tenders_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o           record;
  other_id    uuid;
  tender_sum  bigint;
  mixed       boolean;
BEGIN
  -- Serialise tender writers per order (write skew: two sessions each adding a full-amount tender to an
  -- order with none would each see only their own). A transaction-scoped advisory lock needs no UPDATE
  -- privilege on orders; the SUM below runs after it is granted and sees every committed tender.
  PERFORM pg_advisory_xact_lock(hashtextextended('order_tenders:' || NEW.tenant_id || ':' || NEW.order_id, 0));
  SELECT order_source_id, external_id, revision, amount_minor, currency INTO o
    FROM orders WHERE tenant_id = NEW.tenant_id AND id = NEW.order_id AND ordered_at = NEW.ordered_at;
  SELECT sum(amount_minor), bool_or(currency <> o.currency) INTO tender_sum, mixed
    FROM order_tenders WHERE tenant_id = NEW.tenant_id AND order_id = NEW.order_id AND ordered_at = NEW.ordered_at;
  IF mixed OR tender_sum <> o.amount_minor THEN
    RAISE EXCEPTION 'tenders of order % sum to % %, order amount is % %', NEW.order_id, tender_sum, NEW.currency,
      o.amount_minor, o.currency USING ERRCODE = 'check_violation';
  END IF;
  -- A revision keeps every tender the order had: a dropped tender would hide its captures and refunds.
  SELECT po.id INTO other_id FROM orders po
   WHERE po.tenant_id = NEW.tenant_id AND po.order_source_id = o.order_source_id AND po.external_id = o.external_id
     AND po.revision < o.revision
     AND EXISTS (SELECT 1 FROM order_tenders t WHERE t.tenant_id = po.tenant_id AND t.order_id = po.id AND t.ordered_at = po.ordered_at)
   ORDER BY po.revision DESC LIMIT 1;
  IF FOUND AND EXISTS (
       SELECT 1 FROM order_tenders prev WHERE prev.tenant_id = NEW.tenant_id AND prev.order_id = other_id
          AND NOT EXISTS (SELECT 1 FROM order_tenders cur WHERE cur.tenant_id = NEW.tenant_id AND cur.order_id = NEW.order_id
                             AND cur.ordered_at = NEW.ordered_at AND cur.tender_index = prev.tender_index)) THEN
    RAISE EXCEPTION 'a revision of order % drops a tender an earlier revision had', NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  -- ... and a revision arriving late has no tender that the next later revision lacks.
  SELECT po.id INTO other_id FROM orders po
   WHERE po.tenant_id = NEW.tenant_id AND po.order_source_id = o.order_source_id AND po.external_id = o.external_id
     AND po.revision > o.revision
     AND EXISTS (SELECT 1 FROM order_tenders t WHERE t.tenant_id = po.tenant_id AND t.order_id = po.id AND t.ordered_at = po.ordered_at)
   ORDER BY po.revision LIMIT 1;
  IF FOUND AND EXISTS (
       SELECT 1 FROM order_tenders cur WHERE cur.tenant_id = NEW.tenant_id AND cur.order_id = NEW.order_id
          AND cur.ordered_at = NEW.ordered_at
          AND NOT EXISTS (SELECT 1 FROM order_tenders nxt WHERE nxt.tenant_id = NEW.tenant_id AND nxt.order_id = other_id
                             AND nxt.tender_index = cur.tender_index)) THEN
    RAISE EXCEPTION 'a late revision of order % has a tender that a later revision dropped', NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
