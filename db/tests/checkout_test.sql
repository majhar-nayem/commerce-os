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
       payment_intent_id = '00000000-0000-7000-8000-000000000301', status = 'awaiting_payment'
 WHERE id = '00000000-0000-7000-8000-000000000c01';
INSERT INTO checkout_stored_value (tenant_id, checkout_id, account_id, amount_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c01',
        '00000000-0000-7000-8000-000000000401', 3000);
COMMIT;
SELECT pg_temp.expect_eq('provider amount = quote total - stored value',
  (SELECT provider_amount_minor FROM checkouts WHERE id = '00000000-0000-7000-8000-000000000c01'), 7000);

SELECT pg_temp.expect_fail('stored-value tenders must sum to the declared amount (deferred)',
  $q$UPDATE checkout_stored_value SET amount_minor = 2000 WHERE checkout_id = '00000000-0000-7000-8000-000000000c01'$q$);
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
UPDATE checkouts SET status = 'completed', order_id = '00000000-0000-7000-8000-000000000501', placed_at = now()
 WHERE id = '00000000-0000-7000-8000-000000000c01';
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

-- Application role
SET ROLE app_rw;
SELECT pg_temp.expect_fail('the saga step log is never deleted',
  $q$DELETE FROM checkout_steps WHERE true$q$);
SELECT pg_temp.expect_fail('stored-value tenders are never deleted',
  $q$DELETE FROM checkout_stored_value WHERE true$q$);
SELECT pg_temp.expect_eq('tenant A sees its checkouts', (SELECT count(*) FROM checkouts), 2);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no checkouts or steps',
  (SELECT count(*) FROM checkouts) + (SELECT count(*) FROM checkout_steps), 0);
RESET app.tenant_id;
RESET ROLE;
