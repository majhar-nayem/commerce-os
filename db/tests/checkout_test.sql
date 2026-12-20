-- checkout invariants (Part 05 §5.14.5, saga S4). Fixtures run as svc_owner with a tenant context.
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());

-- Checkout c01: total 10,000 of which 3,000 by gift card, so 7,000 goes to the card provider.
INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01', '00000000-0000-7000-8000-0000000000a1',
        'cart#01', 1, 'start:01', 'BDT', now() + interval '30 minutes');

SELECT pg_temp.expect_fail('StartCheckout is idempotent per key',
  $q$INSERT INTO checkouts (tenant_id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'cart#01', 1, 'start:01', 'BDT',
       now() + interval '30 minutes')$q$);
SELECT pg_temp.expect_fail('the cart version a checkout priced never changes',
  $q$UPDATE checkouts SET cart_version = 2 WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);
SELECT pg_temp.expect_fail('a checkout cannot jump from open to completed',
  $q$UPDATE checkouts SET status = 'completed' WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);
SELECT pg_temp.expect_fail('step idempotency keys are derived from checkout and step',
  $q$INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01', 'quote', 'my-own-key')$q$);
SELECT pg_temp.expect_fail('stored value cannot exceed the quote total',
  $q$UPDATE checkouts SET quote_id = '00000000-0000-7000-8000-000000000201', quote_hash = sha256('q'),
       quote_total_minor = 1000, quote_expires_at = now() + interval '15 minutes', stored_value_minor = 1001
     WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);

-- Pre-payment steps (written before each call, CK-2), then freeze the quote and await payment.
BEGIN;
INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key, state, remote_ref)
SELECT '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01', s,
       'checkout:00000000-0000-7000-8000-000000000c01:' || s, 'succeeded', 'ref-' || s
  FROM unnest(ARRAY['quote', 'reserve_stock', 'reserve_stored_value', 'create_payment_intent']) AS s;
UPDATE checkouts SET quote_id = '00000000-0000-7000-8000-000000000201', quote_hash = sha256('q201'),
       quote_total_minor = 10000, quote_expires_at = now() + interval '15 minutes', stored_value_minor = 3000,
       payment_intent_id = '00000000-0000-7000-8000-000000000301'
 WHERE id = '00000000-0000-7000-8000-000000000c01';
INSERT INTO checkout_stored_value (tenant_id, checkout_id, account_id, amount_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01',
        '00000000-0000-7000-8000-000000000401', 3000);
COMMIT;
SELECT pg_temp.expect_eq('provider amount = quote total - stored value',
  (SELECT provider_amount_minor FROM checkouts WHERE id = '00000000-0000-7000-8000-000000000c01'), 7000);
SELECT pg_temp.expect_fail('stored-value tenders must sum to the declared amount (deferred)',
  $q$UPDATE checkout_stored_value SET amount_minor = 2000 WHERE checkout_id = '00000000-0000-7000-8000-000000000c01'$q$);

UPDATE checkouts SET status = 'awaiting_payment' WHERE id = '00000000-0000-7000-8000-000000000c01';
SELECT pg_temp.expect_fail('stored-value tenders are frozen once payment starts, even when the sum is kept',
  $q$UPDATE checkout_stored_value SET account_id = '00000000-0000-7000-8000-000000000402'
     WHERE checkout_id = '00000000-0000-7000-8000-000000000c01'$q$);
SELECT pg_temp.expect_fail('the quote is frozen once payment starts',
  $q$UPDATE checkouts SET quote_total_minor = 9000 WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);
SELECT pg_temp.expect_fail('INV-CK-2 no order placement before the payment is confirmed',
  $q$UPDATE checkouts SET status = 'placing_order' WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);
SELECT pg_temp.expect_fail('INV-CK-2 the confirmed payment must equal the provider amount',
  $q$UPDATE checkouts SET status = 'placing_order', payment_status_seen = 'authorised', payment_amount_seen_minor = 10000
     WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);
SELECT pg_temp.expect_fail('CK-3 the pivot cannot start before payment is confirmed',
  $q$INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01', 'place_order',
       'checkout:00000000-0000-7000-8000-000000000c01:place_order')$q$);
SELECT pg_temp.expect_fail('post-pivot steps cannot run before the order exists',
  $q$INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01', 'confirm_stock',
       'checkout:00000000-0000-7000-8000-000000000c01:confirm_stock')$q$);
SELECT pg_temp.expect_fail('the quote step is not compensable',
  $q$UPDATE checkout_steps SET state = 'compensating'
     WHERE checkout_id = '00000000-0000-7000-8000-000000000c01' AND step = 'quote'$q$);

-- Payment authorised for 7,000; place the order; the PlaceOrder call times out (unknown).
UPDATE checkouts SET status = 'placing_order', payment_status_seen = 'authorised', payment_amount_seen_minor = 7000
 WHERE id = '00000000-0000-7000-8000-000000000c01';
INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01', 'place_order',
        'checkout:00000000-0000-7000-8000-000000000c01:place_order');
UPDATE checkout_steps SET state = 'unknown', error_code = 'deadline_exceeded'
 WHERE checkout_id = '00000000-0000-7000-8000-000000000c01' AND step = 'place_order';

SELECT pg_temp.expect_fail('CK-3 no compensation while PlaceOrder is ambiguous',
  $q$UPDATE checkouts SET status = 'compensating' WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);

-- Retry with the same key succeeds; the order exists; complete.
UPDATE checkout_steps SET state = 'succeeded', remote_ref = 'ord_01', error_code = NULL
 WHERE checkout_id = '00000000-0000-7000-8000-000000000c01' AND step = 'place_order';
SELECT pg_temp.expect_fail('CK-3 nothing is compensated after the pivot',
  $q$UPDATE checkout_steps SET state = 'compensating'
     WHERE checkout_id = '00000000-0000-7000-8000-000000000c01' AND step = 'reserve_stock'$q$);
SELECT pg_temp.expect_fail('a completed checkout carries its order',
  $q$UPDATE checkouts SET status = 'completed' WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);
UPDATE checkouts SET status = 'completed', order_id = '00000000-0000-7000-8000-000000000501',
       placed_at = '2000-01-01T00:00:00Z'                              -- ignored: the database stamps it
 WHERE id = '00000000-0000-7000-8000-000000000c01';
SELECT pg_temp.expect_eq('the placement time is stamped by the database, not the caller',
  (SELECT count(*) FROM checkouts WHERE id = '00000000-0000-7000-8000-000000000c01' AND placed_at > now() - interval '1 minute'), 1);
SELECT pg_temp.expect_fail('the placement time never changes',
  $q$UPDATE checkouts SET placed_at = now() - interval '1 day' WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);
SELECT pg_temp.expect_fail('a completed checkout takes no new reservations',
  $q$INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key, state)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01', 'reserve_promotions',
       'checkout:00000000-0000-7000-8000-000000000c01:reserve_promotions', 'succeeded')$q$);
INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key, state)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01', 'confirm_stock',
        'checkout:00000000-0000-7000-8000-000000000c01:confirm_stock', 'succeeded');
SELECT pg_temp.expect_eq('post-pivot steps run once the order exists',
  (SELECT count(*) FROM checkout_steps WHERE checkout_id = '00000000-0000-7000-8000-000000000c01'), 6);
SELECT pg_temp.expect_fail('INV-CK-1 the order of a checkout never changes',
  $q$UPDATE checkouts SET order_id = '00000000-0000-7000-8000-000000000502' WHERE id = '00000000-0000-7000-8000-000000000c01'$q$);

-- Checkout c02: tries to claim the same order (INV-CK-1), then is abandoned.
INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c02', '00000000-0000-7000-8000-0000000000a1',
        'cart#02', 1, 'start:02', 'BDT', now() + interval '30 minutes');
SELECT pg_temp.expect_fail('INV-CK-1 at most one checkout per order',
  $q$UPDATE checkouts SET order_id = '00000000-0000-7000-8000-000000000501' WHERE id = '00000000-0000-7000-8000-000000000c02'$q$);
INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key, state, error_code)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c02', 'reserve_stock',
        'checkout:00000000-0000-7000-8000-000000000c02:reserve_stock', 'succeeded', NULL),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c02', 'reserve_promotions',
        'checkout:00000000-0000-7000-8000-000000000c02:reserve_promotions', 'unknown', 'deadline_exceeded');
UPDATE checkouts SET status = 'compensating' WHERE id = '00000000-0000-7000-8000-000000000c02';
UPDATE checkout_steps SET state = 'compensating' WHERE checkout_id = '00000000-0000-7000-8000-000000000c02' AND step = 'reserve_stock';
UPDATE checkout_steps SET state = 'compensated', compensated_at = now()
 WHERE checkout_id = '00000000-0000-7000-8000-000000000c02' AND step = 'reserve_stock';

SELECT pg_temp.expect_fail('INV-CK-3 cannot end while a reservation (even an unknown one) is outstanding',
  $q$UPDATE checkouts SET status = 'abandoned' WHERE id = '00000000-0000-7000-8000-000000000c02'$q$);

BEGIN;
UPDATE checkout_steps SET state = 'compensating' WHERE checkout_id = '00000000-0000-7000-8000-000000000c02' AND step = 'reserve_promotions';
UPDATE checkout_steps SET state = 'compensated', compensated_at = now()
 WHERE checkout_id = '00000000-0000-7000-8000-000000000c02' AND step = 'reserve_promotions';
UPDATE checkouts SET status = 'abandoned' WHERE id = '00000000-0000-7000-8000-000000000c02';
COMMIT;
SELECT pg_temp.expect_eq('INV-CK-3 ends once every reservation is undone',
  (SELECT count(*) FROM checkouts WHERE status = 'abandoned'), 1);
SELECT pg_temp.expect_fail('an ended checkout stays ended',
  $q$UPDATE checkouts SET status = 'open' WHERE id = '00000000-0000-7000-8000-000000000c02'$q$);
SELECT pg_temp.expect_fail('INV-CK-3 an ended checkout takes no new steps',
  $q$INSERT INTO checkout_steps (tenant_id, checkout_id, step, idempotency_key, state)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c02', 'reserve_stored_value',
       'checkout:00000000-0000-7000-8000-000000000c02:reserve_stored_value', 'succeeded')$q$);

-- Checkout c03: created as if already completed (ignored), then its quote expires before the order is placed.
INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at,
                       status, order_id, placed_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c03', '00000000-0000-7000-8000-0000000000a1',
        'cart#03', 1, 'start:03', 'BDT', now() + interval '30 minutes',
        'completed', '00000000-0000-7000-8000-000000000503', now());
SELECT pg_temp.expect_eq('a new checkout always starts open, with no order',
  (SELECT count(*) FROM checkouts WHERE id = '00000000-0000-7000-8000-000000000c03'
      AND status = 'open' AND order_id IS NULL AND placed_at IS NULL), 1);
-- Checkout c09: created with a quote and 3,000 of gift-card value but no gift card behind it.
INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at,
                       quote_id, quote_hash, quote_total_minor, quote_expires_at, stored_value_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c09', '00000000-0000-7000-8000-0000000000a1',
        'cart#09', 1, 'start:09', 'BDT', now() + interval '30 minutes',
        '00000000-0000-7000-8000-000000000209', sha256('q209'), 10000, now() + interval '15 minutes', 3000);
SELECT pg_temp.expect_eq('a new checkout starts with no quote and no gift-card value, whatever the caller sends',
  (SELECT count(*) FROM checkouts WHERE id = '00000000-0000-7000-8000-000000000c09'
      AND quote_id IS NULL AND quote_total_minor IS NULL AND stored_value_minor = 0), 1);
SELECT pg_temp.expect_fail('gift-card value needs gift cards behind it (deferred)',
  $q$UPDATE checkouts SET quote_id = '00000000-0000-7000-8000-000000000209', quote_hash = sha256('q209'),
       quote_total_minor = 10000, quote_expires_at = now() + interval '15 minutes', stored_value_minor = 3000
     WHERE id = '00000000-0000-7000-8000-000000000c09'$q$);
UPDATE checkouts SET quote_id = '00000000-0000-7000-8000-000000000203', quote_hash = sha256('q203'),
       quote_total_minor = 1000, quote_expires_at = now() - interval '1 minute',
       payment_intent_id = '00000000-0000-7000-8000-000000000303'
 WHERE id = '00000000-0000-7000-8000-000000000c03';
UPDATE checkouts SET status = 'awaiting_payment' WHERE id = '00000000-0000-7000-8000-000000000c03';
SELECT pg_temp.expect_fail('INV-CK-2 the pivot does not start on an expired quote',
  $q$UPDATE checkouts SET status = 'placing_order', payment_status_seen = 'authorised', payment_amount_seen_minor = 1000
     WHERE id = '00000000-0000-7000-8000-000000000c03'$q$);
UPDATE checkouts SET status = 'compensating' WHERE id = '00000000-0000-7000-8000-000000000c03';
SELECT pg_temp.expect_eq('a checkout whose quote expired before the pivot compensates',
  (SELECT count(*) FROM checkouts WHERE id = '00000000-0000-7000-8000-000000000c03' AND status = 'compensating'), 1);

-- Checkout c10: the quote expires while PlaceOrder is running. CK-3: after the pivot only forward recovery,
-- so the order must still be recorded.
INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c10', '00000000-0000-7000-8000-0000000000a1',
        'cart#10', 1, 'start:10', 'BDT', now() + interval '30 minutes');
UPDATE checkouts SET quote_id = '00000000-0000-7000-8000-000000000210', quote_hash = sha256('q210'),
       quote_total_minor = 1000, quote_expires_at = clock_timestamp() + interval '1 second',
       payment_intent_id = '00000000-0000-7000-8000-000000000310'
 WHERE id = '00000000-0000-7000-8000-000000000c10';
UPDATE checkouts SET status = 'awaiting_payment' WHERE id = '00000000-0000-7000-8000-000000000c10';
UPDATE checkouts SET status = 'placing_order', payment_status_seen = 'authorised', payment_amount_seen_minor = 1000
 WHERE id = '00000000-0000-7000-8000-000000000c10';
SELECT pg_sleep(1.2);
UPDATE checkouts SET status = 'completed', order_id = '00000000-0000-7000-8000-000000000510'
 WHERE id = '00000000-0000-7000-8000-000000000c10';
SELECT pg_temp.expect_eq('CK-3 a quote that expires during PlaceOrder does not strand the order',
  (SELECT count(*) FROM checkouts WHERE id = '00000000-0000-7000-8000-000000000c10'
      AND status = 'completed' AND order_id = '00000000-0000-7000-8000-000000000510'), 1);

-- Checkout c11: the quote expires while a transaction that began before the expiry is still open.
INSERT INTO checkouts (tenant_id, id, merchant_id, cart_ref, cart_version, idempotency_key, currency, expires_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c11', '00000000-0000-7000-8000-0000000000a1', 'cart#11', 1, 'start:11', 'BDT', now() + interval '30 minutes');
UPDATE checkouts SET quote_id = '00000000-0000-7000-8000-000000000211', quote_hash = sha256('q211'),
       quote_total_minor = 1000, quote_expires_at = clock_timestamp() + interval '1 second',
       payment_intent_id = '00000000-0000-7000-8000-000000000311'
 WHERE id = '00000000-0000-7000-8000-000000000c11';
UPDATE checkouts SET status = 'awaiting_payment' WHERE id = '00000000-0000-7000-8000-000000000c11';
BEGIN;
SELECT pg_sleep(1.2);
SELECT pg_temp.expect_fail('INV-CK-2 a transaction that began before the expiry cannot start the pivot after it',
  $q$UPDATE checkouts SET status = 'placing_order', payment_status_seen = 'authorised', payment_amount_seen_minor = 1000
     WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);
COMMIT;

-- Application role
SET ROLE app_rw;
SELECT pg_temp.expect_fail('the saga step log is never deleted',
  $q$DELETE FROM checkout_steps WHERE true$q$);
SELECT pg_temp.expect_fail('stored-value tenders are never deleted',
  $q$DELETE FROM checkout_stored_value WHERE true$q$);
SELECT pg_temp.expect_eq('tenant A sees its checkouts', (SELECT count(*) FROM checkouts), 6);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no checkouts or steps',
  (SELECT count(*) FROM checkouts) + (SELECT count(*) FROM checkout_steps), 0);
RESET app.tenant_id;
RESET ROLE;
