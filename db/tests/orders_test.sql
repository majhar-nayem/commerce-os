-- orders invariants (Part 05 §5.14.7, sagas S5 and S6). Fixtures run as svc_owner with a tenant context.
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
-- Refunds above 2,000 need a second person's approval (INV-O-5).
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 2000, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());

-- Order 01, tax exclusive. Line 1: 2 × 3,000 − 500 discount + 550 tax = 6,050. Line 2: 1 × 2,000 + 200 tax = 2,200.
-- Shipping 500 + 50 tax. Total 8,800 = card 5,800 + gift card 3,000.
BEGIN;
INSERT INTO orders (tenant_id, id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
                    subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor,
                    shipping_address_ciphertext, address_key_ref, payment_status)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-000000000c01', 'CO-1001', 'BDT', '00000000-0000-7000-8000-000000000201', sha256('q201'), false,
        8000, -500, 500, 50, 800, 8800, '\x00ff'::bytea, 'kms://test/customer/v1',
        'captured');                                                   -- ignored: a new order always starts pending
INSERT INTO order_lines (tenant_id, order_id, line_no, tax_inclusive, variant_id, sku, title, quantity, unit_price_minor,
                         subtotal_minor, discount_minor, tax_minor, total_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 1, false,
        '00000000-0000-7000-8000-000000000601', 'TEE-M', 'Tee, medium', 2, 3000, 6000, -500, 550, 6050),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 2, false,
        '00000000-0000-7000-8000-000000000602', 'CAP', 'Cap', 1, 2000, 2000, 0, 200, 2200);
INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, payment_intent_id, stored_value_account_id,
                           amount_minor, authorised_minor, captured_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 1, 'provider',
        '00000000-0000-7000-8000-000000000301', NULL, 5800, 5800, 0),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 2, 'stored_value',
        NULL, '00000000-0000-7000-8000-000000000401', 3000, 3000, 3000);
COMMIT;

SELECT pg_temp.expect_eq('a placed order derives payment "authorised" and fulfilment "unfulfilled"',
  (SELECT count(*) FROM orders WHERE id = '00000000-0000-7000-8000-000000000501'
      AND order_status = 'placed' AND payment_status = 'authorised' AND fulfilment_status = 'unfulfilled'), 1);
SELECT pg_temp.expect_fail('INV-O-1 an order needs lines that add up to its header',
  $q$INSERT INTO orders (tenant_id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
       subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       '00000000-0000-7000-8000-000000000c09', 'CO-1009', 'BDT', '00000000-0000-7000-8000-000000000209', sha256('q'), true,
       1000, 0, 0, 0, 0, 1000)$q$);
SELECT pg_temp.expect_fail('INV-O-1 tenders must sum to the order total',
  $q$WITH o AS (
       INSERT INTO orders (tenant_id, id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
         subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000509', '00000000-0000-7000-8000-0000000000a1',
         '00000000-0000-7000-8000-000000000c09', 'CO-1009', 'BDT', '00000000-0000-7000-8000-000000000209', sha256('q'), true,
         1000, 0, 0, 0, 0, 1000) RETURNING id, tax_inclusive),
     l AS (
       INSERT INTO order_lines (tenant_id, order_id, line_no, tax_inclusive, variant_id, sku, title, quantity,
         unit_price_minor, subtotal_minor, discount_minor, tax_minor, total_minor)
       SELECT '00000000-0000-7000-8000-00000000000a', id, 1, tax_inclusive, '00000000-0000-7000-8000-000000000601',
         'TEE-M', 'Tee', 1, 1000, 1000, 0, 0, 1000 FROM o RETURNING order_id)
     INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, payment_intent_id, amount_minor, authorised_minor)
     SELECT '00000000-0000-7000-8000-00000000000a', order_id, 1, 'provider', '00000000-0000-7000-8000-000000000309', 900, 900
       FROM l$q$);
SELECT pg_temp.expect_fail('PlaceOrder is idempotent per checkout (INV-CK-1)',
  $q$INSERT INTO orders (tenant_id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
       subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       '00000000-0000-7000-8000-000000000c01', 'CO-1002', 'BDT', '00000000-0000-7000-8000-000000000201', sha256('q201'), false,
       8000, -500, 500, 50, 800, 8800)$q$);
SELECT pg_temp.expect_fail('the order total follows the formula',
  $q$INSERT INTO orders (tenant_id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
       subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       '00000000-0000-7000-8000-000000000c08', 'CO-1008', 'BDT', '00000000-0000-7000-8000-000000000208', sha256('q'), false,
       1000, 0, 0, 0, 100, 1000)$q$);
SELECT pg_temp.expect_fail('INV-O-2 the order total is frozen',
  $q$UPDATE orders SET total_minor = 8000 WHERE id = '00000000-0000-7000-8000-000000000501'$q$);
SELECT pg_temp.expect_fail('INV-O-2 order lines are frozen',
  $q$UPDATE order_lines SET quantity = 3 WHERE order_id = '00000000-0000-7000-8000-000000000501' AND line_no = 1$q$);
SELECT pg_temp.expect_fail('a gift-card tender is settled in full at placement',
  $q$INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, stored_value_account_id, amount_minor, authorised_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 3, 'stored_value',
       '00000000-0000-7000-8000-000000000402', 100, 100)$q$);

-- Payment events (INV-O-6): applied once, through the function.
SELECT pg_temp.expect_eq('a payment event is applied',
  (SELECT orders_apply_payment('evt-cap-1', '00000000-0000-7000-8000-000000000501', 1, 'captured', 5800))::int, 1);
SELECT pg_temp.expect_eq('a replayed payment event is ignored',
  (SELECT orders_apply_payment('evt-cap-1', '00000000-0000-7000-8000-000000000501', 1, 'captured', 5800))::int, 0);
SELECT pg_temp.expect_eq('payment status is derived: captured',
  (SELECT count(*) FROM orders WHERE id = '00000000-0000-7000-8000-000000000501' AND payment_status = 'captured'), 1);
SELECT pg_temp.expect_fail('cannot capture more than was authorised',
  $q$SELECT orders_apply_payment('evt-cap-2', '00000000-0000-7000-8000-000000000501', 1, 'captured', 1)$q$);
SELECT orders_apply_payment('evt-auth-late', '00000000-0000-7000-8000-000000000501', 1, 'authorised', 3000);
SELECT pg_temp.expect_eq('a late, lower authorisation never lowers what was authorised',
  (SELECT authorised_minor FROM order_tenders WHERE order_id = '00000000-0000-7000-8000-000000000501' AND tender_index = 1), 5800);

-- Fulfilment progress
UPDATE order_lines SET fulfilled_qty = 1 WHERE order_id = '00000000-0000-7000-8000-000000000501' AND line_no = 1;
SELECT pg_temp.expect_eq('fulfilment status is derived: partially fulfilled',
  (SELECT count(*) FROM orders WHERE id = '00000000-0000-7000-8000-000000000501' AND fulfilment_status = 'partially_fulfilled'), 1);
SELECT pg_temp.expect_fail('fulfilled quantity never decreases',
  $q$UPDATE order_lines SET fulfilled_qty = 0 WHERE order_id = '00000000-0000-7000-8000-000000000501' AND line_no = 1$q$);
SELECT pg_temp.expect_fail('INV-F-1 cannot fulfil more than was ordered',
  $q$UPDATE order_lines SET fulfilled_qty = 3 WHERE order_id = '00000000-0000-7000-8000-000000000501' AND line_no = 1$q$);
SELECT pg_temp.expect_fail('INV-O-4 an order with fulfilled items cannot be cancelled',
  $q$UPDATE orders SET order_status = 'cancellation_pending' WHERE id = '00000000-0000-7000-8000-000000000501'$q$);
SELECT pg_temp.expect_fail('an order completes only once fulfilled',
  $q$UPDATE orders SET order_status = 'completed' WHERE id = '00000000-0000-7000-8000-000000000501'$q$);

-- Returns (S6). Return r1: 1 of the 1 fulfilled tee.
BEGIN;
INSERT INTO return_requests (tenant_id, id, order_id, method, reason, requested_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000701',
        '00000000-0000-7000-8000-000000000501', 'ship_back', 'too small', 'customer:c1');
INSERT INTO return_lines (tenant_id, return_id, order_id, line_no, quantity)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000701',
        '00000000-0000-7000-8000-000000000501', 1, 1);
COMMIT;
SELECT pg_temp.expect_fail('INV-O-3 cannot ask back more than was fulfilled, across returns',
  $q$WITH r AS (
       INSERT INTO return_requests (tenant_id, order_id, method, reason, requested_by)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'drop_off', 'again', 'customer:c1')
       RETURNING id, order_id)
     INSERT INTO return_lines (tenant_id, return_id, order_id, line_no, quantity)
     SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 1 FROM r$q$);
SELECT pg_temp.expect_fail('INV-O-3 an unshipped line cannot be returned',
  $q$INSERT INTO return_lines (tenant_id, return_id, order_id, line_no, quantity)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000701',
       '00000000-0000-7000-8000-000000000501', 2, 1)$q$);
SELECT pg_temp.expect_fail('a return cannot skip to closed',
  $q$UPDATE return_requests SET status = 'closed', resolution = 'refund' WHERE id = '00000000-0000-7000-8000-000000000701'$q$);
SELECT pg_temp.expect_fail('a rejection needs a reason',
  $q$UPDATE return_requests SET status = 'rejected' WHERE id = '00000000-0000-7000-8000-000000000701'$q$);
UPDATE return_requests SET status = 'approved' WHERE id = '00000000-0000-7000-8000-000000000701';
UPDATE return_requests SET status = 'received' WHERE id = '00000000-0000-7000-8000-000000000701';
UPDATE return_lines SET received_qty = 1, restock = true WHERE return_id = '00000000-0000-7000-8000-000000000701';
UPDATE return_requests SET status = 'inspected' WHERE id = '00000000-0000-7000-8000-000000000701';
SELECT pg_temp.expect_fail('settling needs a chosen resolution',
  $q$UPDATE return_requests SET status = 'settling' WHERE id = '00000000-0000-7000-8000-000000000701'$q$);
UPDATE return_requests SET status = 'settling', resolution = 'refund' WHERE id = '00000000-0000-7000-8000-000000000701';

-- Refunds. R1: 1,500 for the returned tee, from the card; under the 2,000 threshold, so approved by policy.
BEGIN;
INSERT INTO order_refunds (tenant_id, id, order_id, idempotency_key, source, return_id, amount_minor, reason, requested_by,
                           requires_approval)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000801', '00000000-0000-7000-8000-000000000501',
        'return:701', 'return', '00000000-0000-7000-8000-000000000701', 1500, 'returned tee',
        '00000000-0000-7000-8000-0000000000b1', true);
INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000801',
        '00000000-0000-7000-8000-000000000501', 1, 1500);
INSERT INTO order_refund_lines (tenant_id, refund_id, order_id, line_no, amount_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000801',
        '00000000-0000-7000-8000-000000000501', 1, 1500);
COMMIT;
SELECT pg_temp.expect_eq('INV-O-5 a refund under the threshold is approved by policy',
  (SELECT count(*) FROM order_refunds WHERE id = '00000000-0000-7000-8000-000000000801'
      AND NOT requires_approval AND status = 'approved'), 1);
SELECT pg_temp.expect_fail('one refund per business decision',
  $q$INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'return:701', 'support', 100,
       'dup', '00000000-0000-7000-8000-0000000000b1')$q$);
SELECT pg_temp.expect_fail('a refund''s allocations sum to its amount',
  $q$WITH r AS (
       INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'support:s1', 'support', 1000,
         'late delivery', '00000000-0000-7000-8000-0000000000b1') RETURNING id, order_id)
     INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
     SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 900 FROM r$q$);
SELECT pg_temp.expect_fail('INV-O-3 refunds of a tender cannot exceed what it captured',
  $q$WITH r AS (
       INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'support:s2', 'support', 4500,
         'damaged', '00000000-0000-7000-8000-0000000000b1') RETURNING id, order_id)
     INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
     SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 4500 FROM r$q$);
SELECT pg_temp.expect_fail('INV-O-3 refunds of a line cannot exceed what the line cost',
  $q$WITH r AS (
       INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'support:s3', 'support', 2300,
         'cap faded', '00000000-0000-7000-8000-0000000000b1') RETURNING id, order_id),
     a AS (
       INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
       SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 2300 FROM r)
     INSERT INTO order_refund_lines (tenant_id, refund_id, order_id, line_no, amount_minor)
     SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 2, 2300 FROM r$q$);
SELECT pg_temp.expect_fail('a refund''s line items cannot exceed the refund',
  $q$WITH r AS (
       INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'support:s4', 'support', 1000,
         'cap faded', '00000000-0000-7000-8000-0000000000b1') RETURNING id, order_id),
     a AS (
       INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
       SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 1000 FROM r)
     INSERT INTO order_refund_lines (tenant_id, refund_id, order_id, line_no, amount_minor)
     SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 2, 1100 FROM r$q$);
SELECT pg_temp.expect_fail('a return refund waits until the return has been inspected',
  $q$WITH rr AS (
       INSERT INTO return_requests (tenant_id, order_id, method, reason, requested_by)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'drop_off', 'changed mind',
         'customer:c1') RETURNING id, order_id),
     r AS (
       INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, return_id, amount_minor, reason, requested_by)
       SELECT '00000000-0000-7000-8000-00000000000a', order_id, 'return:early', 'return', id, 100, 'early',
         '00000000-0000-7000-8000-0000000000b1' FROM rr RETURNING id, order_id)
     INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
     SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 100 FROM r$q$);

-- R2: a 500 goodwill refund from the gift card always needs approval, whatever the caller says.
BEGIN;
INSERT INTO order_refunds (tenant_id, id, order_id, idempotency_key, source, amount_minor, reason, requested_by,
                           requires_approval, status, approved_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000802', '00000000-0000-7000-8000-000000000501',
        'goodwill:g1', 'goodwill', 500, 'sorry for the wait', '00000000-0000-7000-8000-0000000000b1',
        false, 'approved', '00000000-0000-7000-8000-0000000000b2');
INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000802',
        '00000000-0000-7000-8000-000000000501', 2, 500);
COMMIT;
SELECT pg_temp.expect_eq('INV-O-5 goodwill always needs approval, and the caller cannot pre-approve it',
  (SELECT count(*) FROM order_refunds WHERE id = '00000000-0000-7000-8000-000000000802'
      AND requires_approval AND status = 'pending_approval' AND approved_by IS NULL), 1);
SELECT pg_temp.expect_fail('INV-O-5 no money moves before approval',
  $q$UPDATE order_refunds SET status = 'processing' WHERE id = '00000000-0000-7000-8000-000000000802'$q$);
SELECT pg_temp.expect_fail('INV-O-5 the requester cannot approve their own refund',
  $q$UPDATE order_refunds SET status = 'approved', approved_by = '00000000-0000-7000-8000-0000000000b1'
     WHERE id = '00000000-0000-7000-8000-000000000802'$q$);
UPDATE order_refunds SET status = 'approved', approved_by = '00000000-0000-7000-8000-0000000000b2'
 WHERE id = '00000000-0000-7000-8000-000000000802';
SELECT pg_temp.expect_fail('an approval cannot be reassigned',
  $q$UPDATE order_refunds SET approved_by = '00000000-0000-7000-8000-0000000000b3' WHERE id = '00000000-0000-7000-8000-000000000802'$q$);
SELECT pg_temp.expect_fail('refund amounts are frozen',
  $q$UPDATE order_refunds SET amount_minor = 400 WHERE id = '00000000-0000-7000-8000-000000000802'$q$);

-- Order 02 (tax inclusive, card only, nothing shipped): cancellation (S5).
BEGIN;
INSERT INTO orders (tenant_id, id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
                    subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000502', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-000000000c02', 'CO-1002', 'BDT', '00000000-0000-7000-8000-000000000202', sha256('q202'), true,
        1000, 0, 0, 0, 91, 1000);
INSERT INTO order_lines (tenant_id, order_id, line_no, tax_inclusive, variant_id, sku, title, quantity, unit_price_minor,
                         subtotal_minor, discount_minor, tax_minor, total_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000502', 1, true,
        '00000000-0000-7000-8000-000000000602', 'CAP', 'Cap', 1, 1000, 1000, 0, 91, 1000);
INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, payment_intent_id, amount_minor, authorised_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000502', 1, 'provider',
        '00000000-0000-7000-8000-000000000302', 1000, 1000);
COMMIT;
SELECT pg_temp.expect_fail('a return line belongs to its return''s order',
  $q$WITH r AS (
       INSERT INTO return_requests (tenant_id, order_id, method, reason, requested_by)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000502', 'drop_off', 'mixup', 'customer:c1')
       RETURNING id)
     INSERT INTO return_lines (tenant_id, return_id, order_id, line_no, quantity)
     SELECT '00000000-0000-7000-8000-00000000000a', id, '00000000-0000-7000-8000-000000000501', 2, 1 FROM r$q$);
UPDATE orders SET order_status = 'cancellation_pending' WHERE id = '00000000-0000-7000-8000-000000000502';
SELECT pg_temp.expect_fail('INV-O-4 nothing ships once cancellation has started',
  $q$UPDATE order_lines SET fulfilled_qty = 1 WHERE order_id = '00000000-0000-7000-8000-000000000502'$q$);
SELECT pg_temp.expect_fail('S5 an order is not cancelled while it still holds the shopper''s money',
  $q$UPDATE orders SET order_status = 'cancelled' WHERE id = '00000000-0000-7000-8000-000000000502'$q$);
SELECT orders_apply_payment('evt-void-2', '00000000-0000-7000-8000-000000000502', 1, 'voided', 0);
UPDATE orders SET order_status = 'cancelled' WHERE id = '00000000-0000-7000-8000-000000000502';
SELECT pg_temp.expect_eq('S5 cancelled once the authorisation is voided; payment status derived: voided',
  (SELECT count(*) FROM orders WHERE id = '00000000-0000-7000-8000-000000000502'
      AND order_status = 'cancelled' AND payment_status = 'voided' AND cancelled_at IS NOT NULL), 1);
SELECT pg_temp.expect_fail('a cancelled order stays cancelled',
  $q$UPDATE orders SET order_status = 'placed' WHERE id = '00000000-0000-7000-8000-000000000502'$q$);

-- Order 03 (tax inclusive, nothing shipped): 1,000 = card 600 + gift card 400, then cancelled (S5).
BEGIN;
INSERT INTO orders (tenant_id, id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
                    subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000503', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-000000000c03', 'CO-1003', 'BDT', '00000000-0000-7000-8000-000000000203', sha256('q203'), true,
        1000, 0, 0, 0, 91, 1000);
INSERT INTO order_lines (tenant_id, order_id, line_no, tax_inclusive, variant_id, sku, title, quantity, unit_price_minor,
                         subtotal_minor, discount_minor, tax_minor, total_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000503', 1, true,
        '00000000-0000-7000-8000-000000000602', 'CAP', 'Cap', 1, 1000, 1000, 0, 91, 1000);
INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, payment_intent_id, stored_value_account_id,
                           amount_minor, authorised_minor, captured_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000503', 1, 'provider',
        '00000000-0000-7000-8000-000000000303', NULL, 600, 600, 0),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000503', 2, 'stored_value',
        NULL, '00000000-0000-7000-8000-000000000403', 400, 400, 400);
COMMIT;
UPDATE orders SET order_status = 'cancellation_pending' WHERE id = '00000000-0000-7000-8000-000000000503';
SELECT orders_apply_payment('evt-void-3', '00000000-0000-7000-8000-000000000503', 1, 'voided', 0);
SELECT pg_temp.expect_fail('S5 a voided card is not enough while the gift card still holds 400',
  $q$UPDATE orders SET order_status = 'cancelled' WHERE id = '00000000-0000-7000-8000-000000000503'$q$);
SELECT pg_temp.expect_fail('a gift-card tender takes refunds only: it was settled at placement',
  $q$SELECT orders_apply_payment('sv-void-3', '00000000-0000-7000-8000-000000000503', 2, 'voided', 0)$q$);
SELECT pg_temp.expect_eq('a gift-card refund is recorded on its tender',
  (SELECT orders_apply_payment('sv-ref-3', '00000000-0000-7000-8000-000000000503', 2, 'refunded', 400))::int, 1);
UPDATE orders SET order_status = 'cancelled' WHERE id = '00000000-0000-7000-8000-000000000503';
SELECT pg_temp.expect_eq('S5 an order paid partly by gift card can be cancelled once both are returned',
  (SELECT count(*) FROM orders WHERE id = '00000000-0000-7000-8000-000000000503' AND order_status = 'cancelled'), 1);

-- R3: a 2,000 support refund split across the card (1,000) and the gift card (1,000); only the gift-card part fails.
-- Order 501 has 5,800 captured on the card, of which R1 already claims 1,500.
BEGIN;
INSERT INTO order_refunds (tenant_id, id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000803', '00000000-0000-7000-8000-000000000501', 'support:split', 'support', 2000, 'late delivery', '00000000-0000-7000-8000-0000000000b1');
INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000803', '00000000-0000-7000-8000-000000000501', 1, 1000), ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000803', '00000000-0000-7000-8000-000000000501', 2, 1000);
COMMIT;
UPDATE order_refunds SET status = 'approved', approved_by = '00000000-0000-7000-8000-0000000000b2' WHERE id = '00000000-0000-7000-8000-000000000803' AND status = 'pending_approval';
SELECT pg_temp.expect_fail('no tender is requested before its refund is processing',
  $q$UPDATE order_refund_allocations SET status = 'requested' WHERE refund_id = '00000000-0000-7000-8000-000000000803'$q$);
UPDATE order_refunds SET status = 'processing' WHERE id = '00000000-0000-7000-8000-000000000803';
UPDATE order_refund_allocations SET status = 'requested' WHERE refund_id = '00000000-0000-7000-8000-000000000803';
UPDATE order_refund_allocations SET status = 'succeeded' WHERE refund_id = '00000000-0000-7000-8000-000000000803' AND tender_index = 1;
SELECT pg_temp.expect_fail('a refund cannot fail while a tender is still in flight',
  $q$UPDATE order_refunds SET status = 'failed' WHERE id = '00000000-0000-7000-8000-000000000803'$q$);
UPDATE order_refund_allocations SET status = 'failed' WHERE refund_id = '00000000-0000-7000-8000-000000000803' AND tender_index = 2;
SELECT pg_temp.expect_fail('a refund cannot succeed while one of its tenders failed',
  $q$UPDATE order_refunds SET status = 'succeeded' WHERE id = '00000000-0000-7000-8000-000000000803'$q$);
UPDATE order_refunds SET status = 'failed' WHERE id = '00000000-0000-7000-8000-000000000803';
SELECT pg_temp.expect_fail('INV-O-3 a partly failed refund still counts the tender it refunded',
  $q$WITH r AS (
       INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'support:again', 'support', 3301, 'second decision', '00000000-0000-7000-8000-0000000000b1') RETURNING id, order_id)
     INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
     SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 3301 FROM r$q$);
SELECT pg_temp.expect_fail('a refunded tender is never requested again',
  $q$UPDATE order_refund_allocations SET status = 'requested' WHERE refund_id = '00000000-0000-7000-8000-000000000803' AND tender_index = 1$q$);
-- The retry keeps the refund and its keys, and re-requests only the tender that failed.
UPDATE order_refunds SET status = 'processing' WHERE id = '00000000-0000-7000-8000-000000000803';
UPDATE order_refund_allocations SET status = 'requested' WHERE refund_id = '00000000-0000-7000-8000-000000000803' AND tender_index = 2;
UPDATE order_refund_allocations SET status = 'succeeded' WHERE refund_id = '00000000-0000-7000-8000-000000000803' AND tender_index = 2;
UPDATE order_refunds SET status = 'succeeded' WHERE id = '00000000-0000-7000-8000-000000000803';
SELECT pg_temp.expect_eq('a retried refund succeeds once every tender has',
  (SELECT count(*) FROM order_refunds WHERE id = '00000000-0000-7000-8000-000000000803' AND status = 'succeeded'), 1);
SELECT pg_temp.expect_fail('a refund from a reconciliation exception names its resolution in its key',
  $q$INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'support:x', 'exception', 100, 'missing refund', '00000000-0000-7000-8000-0000000000b1')$q$);
SELECT pg_temp.expect_fail('INV-O-3 a tender part cannot move to another refund',
  $q$UPDATE order_refund_allocations SET refund_id = '00000000-0000-7000-8000-000000000802'
     WHERE refund_id = '00000000-0000-7000-8000-000000000803' AND tender_index = 1$q$);
BEGIN;
INSERT INTO order_refunds (tenant_id, id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000804', '00000000-0000-7000-8000-000000000501', 'support:claims-done', 'support', 100, 'claims it is done', '00000000-0000-7000-8000-0000000000b1');
INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor, status)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000804', '00000000-0000-7000-8000-000000000501', 2, 100, 'succeeded');
COMMIT;
SELECT pg_temp.expect_eq('a new tender part starts pending, whatever the caller sends',
  (SELECT count(*) FROM order_refund_allocations WHERE refund_id = '00000000-0000-7000-8000-000000000804' AND status = 'pending'), 1);
SELECT pg_temp.expect_fail('a tender part cannot skip from pending to succeeded',
  $q$UPDATE order_refund_allocations SET status = 'succeeded' WHERE refund_id = '00000000-0000-7000-8000-000000000804'$q$);

-- INV-O-5 above the threshold: a 2,500 support refund on order 501 (threshold 2,000 BDT) waits for a second person.
BEGIN;
WITH r AS (
  INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
  VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', 'support:big', 'support', 2500, 'damaged', '00000000-0000-7000-8000-0000000000b1')
  RETURNING id, order_id)
INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 2500 FROM r;
SELECT pg_temp.expect_eq('INV-O-5 a support refund above the merchant''s threshold waits for a second person',
  (SELECT count(*) FROM order_refunds WHERE idempotency_key = 'support:big' AND requires_approval AND status = 'pending_approval'), 1);
ROLLBACK;
-- Order 591 is in USD while the merchant's threshold is in BDT: a 100 refund is not "below 2,000".
BEGIN;
INSERT INTO orders (tenant_id, id, merchant_id, checkout_id, order_number, currency, quote_id, quote_hash, tax_inclusive,
                    subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor,
                    shipping_address_ciphertext, address_key_ref)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000591', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000c91', 'CO-1091', 'USD',
        '00000000-0000-7000-8000-000000000291', sha256('q291'), false, 1000, 0, 0, 0, 0, 1000, '\x00ff'::bytea,
        'kms://test/customer/v1');
INSERT INTO order_lines (tenant_id, order_id, line_no, tax_inclusive, variant_id, sku, title, quantity, unit_price_minor,
                         subtotal_minor, discount_minor, tax_minor, total_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000591', 1, false, '00000000-0000-7000-8000-000000000601', 'TEE-M', 'Tee, medium', 1, 1000, 1000, 0, 0, 1000);
INSERT INTO order_tenders (tenant_id, order_id, tender_index, kind, payment_intent_id, amount_minor, authorised_minor, captured_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000591', 1, 'provider', '00000000-0000-7000-8000-000000000391', 1000, 1000, 1000);
COMMIT;
BEGIN;
WITH r AS (
  INSERT INTO order_refunds (tenant_id, order_id, idempotency_key, source, amount_minor, reason, requested_by)
  VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000591', 'support:usd', 'support', 100, 'late delivery', '00000000-0000-7000-8000-0000000000b1') RETURNING id, order_id)
INSERT INTO order_refund_allocations (tenant_id, refund_id, order_id, tender_index, amount_minor)
SELECT '00000000-0000-7000-8000-00000000000a', id, order_id, 1, 100 FROM r;
SELECT pg_temp.expect_eq('INV-O-5 a refund in another currency than the threshold''s always waits for a second person',
  (SELECT count(*) FROM order_refunds WHERE idempotency_key = 'support:usd' AND requires_approval), 1);
ROLLBACK;

-- Application role
SET ROLE app_rw;
SELECT pg_temp.expect_fail('INV-O-6 the app role cannot write the derived payment status',
  $q$UPDATE orders SET payment_status = 'refunded' WHERE id = '00000000-0000-7000-8000-000000000501'$q$);
SELECT pg_temp.expect_fail('INV-O-6 the app role cannot write tender money facts directly',
  $q$UPDATE order_tenders SET refunded_minor = 5800 WHERE order_id = '00000000-0000-7000-8000-000000000501'$q$);
SELECT pg_temp.expect_eq('the app role applies payment events through the function',
  (SELECT orders_apply_payment('evt-ref-1', '00000000-0000-7000-8000-000000000501', 1, 'refunded', 1500))::int, 1);
SELECT pg_temp.expect_eq('the app role records a gift-card refund through the function',
  (SELECT orders_apply_payment('sv-ref-1', '00000000-0000-7000-8000-000000000501', 2, 'refunded', 500))::int, 1);
SELECT pg_temp.expect_fail('a capture event cannot carry a negative amount',
  $q$SELECT orders_apply_payment('evt-neg-cap', '00000000-0000-7000-8000-000000000501', 1, 'captured', -100)$q$);
SELECT pg_temp.expect_fail('a refund event cannot carry a negative amount, which would undo a refund',
  $q$SELECT orders_apply_payment('sv-neg-ref', '00000000-0000-7000-8000-000000000501', 2, 'refunded', -500)$q$);
SELECT pg_temp.expect_fail('a refund event of zero is not a refund',
  $q$SELECT orders_apply_payment('evt-zero-ref', '00000000-0000-7000-8000-000000000501', 1, 'refunded', 0)$q$);
SELECT pg_temp.expect_fail('a void carries no amount',
  $q$SELECT orders_apply_payment('evt-void-amt', '00000000-0000-7000-8000-000000000501', 1, 'voided', 100)$q$);
SELECT pg_temp.expect_eq('payment status is derived: partially refunded',
  (SELECT count(*) FROM orders WHERE id = '00000000-0000-7000-8000-000000000501' AND payment_status = 'partially_refunded'), 1);
SELECT pg_temp.expect_fail('the order timeline is append-only',
  $q$DELETE FROM order_events WHERE true$q$);
SELECT pg_temp.expect_fail('orders are never deleted',
  $q$DELETE FROM orders WHERE true$q$);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no orders, tenders or refunds',
  (SELECT count(*) FROM orders) + (SELECT count(*) FROM order_tenders) + (SELECT count(*) FROM order_refunds), 0);
SELECT pg_temp.expect_fail('a payment event cannot reach another tenant''s tender',
  $q$SELECT orders_apply_payment('evt-x', '00000000-0000-7000-8000-000000000501', 1, 'captured', 1)$q$);
RESET app.tenant_id;
RESET ROLE;
