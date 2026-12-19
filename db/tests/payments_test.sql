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
