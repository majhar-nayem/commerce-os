-- payments invariants (Part 05 §5.14.6, ADR-003). Fixtures run as superuser.
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());
INSERT INTO replica_provider_accounts VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000d1',
  '00000000-0000-7000-8000-0000000000a1', 'stripe', 'psp', 'BDT', 'UTC', 'active', 1, '00000000-0000-7000-8000-0000000000e2', now());

-- A manual-capture intent for 10000.
INSERT INTO payment_intents (tenant_id, id, merchant_id, provider_account_id, checkout_id, idempotency_key,
  amount_minor, currency, capture_method)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000101', '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-0000000000d1', '00000000-0000-7000-8000-000000000c01', 'checkout:c01:auth', 10000, 'BDT', 'manual');

SELECT pg_temp.expect_fail('idempotency key is unique per tenant (INV-PAY-2)',
  $q$INSERT INTO payment_intents (tenant_id, merchant_id, provider_account_id, idempotency_key, amount_minor, currency, capture_method)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       '00000000-0000-7000-8000-0000000000d1', 'checkout:c01:auth', 500, 'BDT', 'manual')$q$);

SELECT pg_temp.expect_fail('authorised amount cannot exceed the intent amount (INV-PAY-1)',
  $q$UPDATE payment_intents SET status = 'authorised', authorised_minor = 10001, provider_intent_id = 'pi_1'
     WHERE id = '00000000-0000-7000-8000-000000000101'$q$);

SELECT pg_temp.expect_fail('created cannot jump to closed (transition table)',
  $q$UPDATE payment_intents SET status = 'closed' WHERE id = '00000000-0000-7000-8000-000000000101'$q$);

-- The provider authorised only 8000 of 10000 (partial authorisation).
UPDATE payment_intents SET status = 'authorised', authorised_minor = 8000, provider_intent_id = 'pi_1'
  WHERE id = '00000000-0000-7000-8000-000000000101';

SELECT pg_temp.expect_fail('captured cannot exceed authorised for manual capture (INV-PAY-1)',
  $q$UPDATE payment_intents SET status = 'partially_captured', captured_minor = 8001
     WHERE id = '00000000-0000-7000-8000-000000000101'$q$);

SELECT pg_temp.expect_fail('status captured requires the full amount captured',
  $q$UPDATE payment_intents SET status = 'captured', captured_minor = 6000
     WHERE id = '00000000-0000-7000-8000-000000000101'$q$);

UPDATE payment_intents SET status = 'partially_captured', captured_minor = 6000
  WHERE id = '00000000-0000-7000-8000-000000000101';
SELECT pg_temp.expect_eq('legal transitions bump the version',
  (SELECT version FROM payment_intents WHERE id = '00000000-0000-7000-8000-000000000101'), 3);

SELECT pg_temp.expect_fail('partially_captured cannot go back to authorised',
  $q$UPDATE payment_intents SET status = 'authorised' WHERE id = '00000000-0000-7000-8000-000000000101'$q$);

SELECT pg_temp.expect_fail('intent amount is immutable',
  $q$UPDATE payment_intents SET amount_minor = 20000 WHERE id = '00000000-0000-7000-8000-000000000101'$q$);

SELECT pg_temp.expect_fail('provider write call without an idempotency key (INV-PAY-2)',
  $q$INSERT INTO payment_attempts (tenant_id, payment_intent_id, operation, amount_minor, outcome)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000101', 'capture', 6000, 'succeeded')$q$);

-- Refunds: 6000 captured.
INSERT INTO refunds (tenant_id, id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
  amount_minor, currency, reason_code)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-000000000101', 'orders', '00000000-0000-7000-8000-000000000301', 'order-refund:301', 4000, 'BDT', 'return');

SELECT pg_temp.expect_fail('one refund per business decision (requester, source)',
  $q$INSERT INTO refunds (tenant_id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
       amount_minor, currency, reason_code)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
       'orders', '00000000-0000-7000-8000-000000000301', 'order-refund:301-b', 100, 'BDT', 'return')$q$);

SELECT pg_temp.expect_fail('refunds in flight cannot exceed what was captured (INV-PAY-1)',
  $q$INSERT INTO refunds (tenant_id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
       amount_minor, currency, reason_code)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
       'exceptions', '00000000-0000-7000-8000-000000000302', 'resolution:302', 2001, 'BDT', 'reconciliation')$q$);

UPDATE refunds SET status = 'failed', last_error_code = 'card_closed' WHERE id = '00000000-0000-7000-8000-000000000201';
INSERT INTO refunds (tenant_id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
  amount_minor, currency, reason_code)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
  'exceptions', '00000000-0000-7000-8000-000000000302', 'resolution:302', 6000, 'BDT', 'reconciliation');
SELECT pg_temp.expect_eq('a failed refund frees its amount for a new request',
  (SELECT count(*) FROM refunds WHERE status = 'requested'), 1);

SELECT pg_temp.expect_fail('a succeeded refund must carry the provider refund ID',
  $q$UPDATE refunds SET status = 'succeeded' WHERE source_id = '00000000-0000-7000-8000-000000000302'$q$);

SELECT pg_temp.expect_fail('refund amount is immutable',
  $q$UPDATE refunds SET amount_minor = 1 WHERE source_id = '00000000-0000-7000-8000-000000000302'$q$);

SELECT pg_temp.expect_fail('unverified webhook cannot be marked processed (PAY-1)',
  $q$INSERT INTO provider_webhook_inbox (tenant_id, provider_account_id, provider_event_id, event_type,
       signature_verified, payload_sha256, payload_object_key, status)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000d1', 'evt_1', 'charge.refunded',
       false, sha256('p'), 'k', 'processed')$q$);

INSERT INTO provider_webhook_inbox (tenant_id, provider_account_id, provider_event_id, event_type,
  signature_verified, payload_sha256, payload_object_key)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000d1', 'evt_2', 'charge.refunded',
  true, sha256('p'), 'k');
SELECT pg_temp.expect_fail('a provider webhook is recorded once',
  $q$INSERT INTO provider_webhook_inbox (tenant_id, provider_account_id, provider_event_id, event_type,
       signature_verified, payload_sha256, payload_object_key)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000d1', 'evt_2', 'charge.refunded',
       true, sha256('p'), 'k')$q$);

-- Application role: attempts are append-only; tenants are isolated.
INSERT INTO payment_attempts (tenant_id, payment_intent_id, operation, provider_idempotency_key, amount_minor, outcome)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000101', 'capture', 'checkout:c01:capture:1', 6000, 'succeeded');
GRANT USAGE ON SCHEMA public TO app_rw;
SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_fail('provider call log is append-only for the app role',
  $q$UPDATE payment_attempts SET outcome = 'declined' WHERE true$q$);
SELECT pg_temp.expect_eq('tenant A sees its intent', (SELECT count(*) FROM payment_intents), 1);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no intents or refunds',
  (SELECT count(*) FROM payment_intents) + (SELECT count(*) FROM refunds), 0);
RESET app.tenant_id;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Runtime additions (0002): attempts, captures, finished requests, cancellation.
-- ---------------------------------------------------------------------------
-- The decision whose first refund failed above may be tried again, once, with the next attempt.
UPDATE refunds SET status = 'failed' WHERE source_id = '00000000-0000-7000-8000-000000000302';
INSERT INTO refunds (tenant_id, merchant_id, payment_intent_id, requester, source_id, attempt, provider_idempotency_key,
  amount_minor, currency, reason_code)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
  'orders', '00000000-0000-7000-8000-000000000301', 2, 'order-refund:301:2', 1000, 'BDT', 'return');
UPDATE refunds SET status = 'outcome_unknown' WHERE provider_idempotency_key = 'order-refund:301:2';
SELECT pg_temp.expect_fail('an unknown refund outcome blocks another attempt (S3)',
  $q$INSERT INTO refunds (tenant_id, merchant_id, payment_intent_id, requester, source_id, attempt, provider_idempotency_key,
       amount_minor, currency, reason_code)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
       'orders', '00000000-0000-7000-8000-000000000301', 3, 'order-refund:301:3', 1000, 'BDT', 'return')$q$);
SELECT pg_temp.expect_fail('a failed refund cannot come back to life',
  $q$UPDATE refunds SET status = 'requested' WHERE id = '00000000-0000-7000-8000-000000000201'$q$);

-- 8000 authorised, 6000 captured (at the provider: no capture row).
INSERT INTO captures (tenant_id, id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
  amount_minor, currency, final)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-000000000101', 'orders', '00000000-0000-7000-8000-000000000501', 'capture:501:1', 1500, 'BDT', false);
SELECT pg_temp.expect_fail('one capture per shipment (S7)',
  $q$INSERT INTO captures (tenant_id, merchant_id, payment_intent_id, requester, source_id, attempt, provider_idempotency_key,
       amount_minor, currency, final)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
       'orders', '00000000-0000-7000-8000-000000000501', 2, 'capture:501:2', 100, 'BDT', false)$q$);
SELECT pg_temp.expect_fail('an absurd capture is refused, not an overflow',
  $q$INSERT INTO captures (tenant_id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
       amount_minor, currency, final)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
       'orders', '00000000-0000-7000-8000-000000000502', 'capture:502:1', 9223372036854775807, 'BDT', false)$q$);
SELECT pg_temp.expect_fail('captures in flight and money already captured stay within the authorisation (INV-PAY-1)',
  $q$INSERT INTO captures (tenant_id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
       amount_minor, currency, final)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
       'orders', '00000000-0000-7000-8000-000000000502', 'capture:502:1', 501, 'BDT', false)$q$);
INSERT INTO captures (tenant_id, id, merchant_id, payment_intent_id, requester, source_id, provider_idempotency_key,
  amount_minor, currency, final)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000402', '00000000-0000-7000-8000-0000000000a1',
  '00000000-0000-7000-8000-000000000101', 'orders', '00000000-0000-7000-8000-000000000502', 'capture:502:1', 500, 'BDT', true);
UPDATE captures SET status = 'outcome_unknown' WHERE id = '00000000-0000-7000-8000-000000000401';
SELECT pg_temp.expect_fail('one capture of an intent at the provider at a time (PAY-2)',
  $q$UPDATE captures SET status = 'executing' WHERE id = '00000000-0000-7000-8000-000000000402'$q$);
SELECT pg_temp.expect_fail('a capture''s amount is immutable',
  $q$UPDATE captures SET amount_minor = 1 WHERE id = '00000000-0000-7000-8000-000000000402'$q$);

UPDATE payment_intents SET cancel_requested_at = now(), cancel_reason = 'orphaned_payment'
  WHERE id = '00000000-0000-7000-8000-000000000101';
SELECT pg_temp.expect_fail('a cancel request cannot be withdrawn (S9)',
  $q$UPDATE payment_intents SET cancel_requested_at = NULL, cancel_reason = NULL
     WHERE id = '00000000-0000-7000-8000-000000000101'$q$);
UPDATE captures SET status = 'failed' WHERE id = '00000000-0000-7000-8000-000000000402';
SELECT pg_temp.expect_fail('nothing is captured once a cancel was requested',
  $q$INSERT INTO captures (tenant_id, merchant_id, payment_intent_id, requester, source_id, attempt, provider_idempotency_key,
       amount_minor, currency, final)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000101',
       'orders', '00000000-0000-7000-8000-000000000502', 2, 'capture:502:2', 100, 'BDT', false)$q$);

SET ROLE svc_maintenance;
SELECT pg_temp.expect_eq('the workers find due captures across tenants',
  (SELECT count(*) FROM captures WHERE status IN ('requested', 'executing', 'outcome_unknown') AND next_attempt_at <= now()), 1);
SELECT pg_temp.expect_fail('the workers'' lookup role cannot read amounts',
  $q$SELECT amount_minor FROM captures$q$);
RESET ROLE;
