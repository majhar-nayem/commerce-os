-- dispatcher invariants: customer message templates and messages (Part 05 §5.14.10). Fixtures run as the
-- superuser with a tenant context; privilege checks switch to the application role.
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT ensure_monthly_partitions('customer_messages', 'timestamptz', '2026-12-01', 1);
SELECT ensure_monthly_partitions('webhook_deliveries', 'timestamptz', '2026-12-01', 1);

-- Templates: t1 shared order confirmation (email), t2 marketing win-back (email), t3 shipment SMS,
-- t4 merchant a2's own confirmation.
BEGIN;
INSERT INTO message_templates (tenant_id, id, key, locale, channel, category, status, active_version, created_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a1', 'order.confirmation', 'en', 'email',
        'transactional', 'active', 1, '00000000-0000-7000-8000-0000000000c2'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a2', 'marketing.winback', 'en', 'email',
        'marketing', 'active', 1, '00000000-0000-7000-8000-0000000000c2'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a3', 'shipment.dispatched', 'en', 'sms',
        'transactional', 'active', 1, '00000000-0000-7000-8000-0000000000c2');
INSERT INTO message_templates (tenant_id, id, merchant_id, key, locale, channel, category, status, active_version, created_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a4', '00000000-0000-7000-8000-0000000000a2',
        'order.confirmation', 'en', 'email', 'transactional', 'active', 1, '00000000-0000-7000-8000-0000000000c2');
INSERT INTO message_template_versions (tenant_id, template_id, version, subject_template, body_template, variables, created_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a1', 1, 'Order {{ order_number }}',
        'Thanks, {{first_name}}. Total: {{order.total}}.', '{order_number,first_name,order.total}',
        '00000000-0000-7000-8000-0000000000c2'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a2', 1, 'We miss you', 'Come back, {{first_name}}.',
        '{first_name}', '00000000-0000-7000-8000-0000000000c2'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a3', 1, NULL, 'Shipped: {{tracking_url}}',
        '{tracking_url}', '00000000-0000-7000-8000-0000000000c2'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a4', 1, 'A2 order {{order_number}}', 'From A2.',
        '{order_number}', '00000000-0000-7000-8000-0000000000c2');
COMMIT;
INSERT INTO message_templates (tenant_id, id, key, locale, channel, category, created_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a5', 'return.approved', 'en', 'email',
        'transactional', '00000000-0000-7000-8000-0000000000c2');

SELECT pg_temp.expect_eq('templates and their first versions activate together (deferred)',
  (SELECT count(*) FROM message_templates WHERE status = 'active'), 4);
SELECT pg_temp.expect_fail('an active template points at a version that exists (deferred)',
  $q$INSERT INTO message_templates (tenant_id, key, locale, channel, category, status, active_version, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'refund.issued', 'en', 'email', 'transactional', 'active', 1,
       '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('one shared template per key, locale and channel',
  $q$INSERT INTO message_templates (tenant_id, key, locale, channel, category, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'order.confirmation', 'en', 'email', 'transactional',
       '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('a template cannot declare a card-data variable',
  $q$INSERT INTO message_template_versions (tenant_id, template_id, version, subject_template, body_template, variables, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a5', 1, 'Card', 'Card {{card_number}}',
       '{card_number}', '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('a template cannot declare a secret',
  $q$INSERT INTO message_template_versions (tenant_id, template_id, version, subject_template, body_template, variables, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a5', 1, 'Reset', 'Use {{reset.token}}',
       '{reset.token}', '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('a template uses only the variables it declares',
  $q$INSERT INTO message_template_versions (tenant_id, template_id, version, subject_template, body_template, variables, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a5', 1, 'Return', 'Hi {{customer.email}}',
       '{first_name}', '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('an email template has a subject',
  $q$INSERT INTO message_template_versions (tenant_id, template_id, version, body_template, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a5', 1, 'Approved.',
       '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('an SMS template has no subject',
  $q$INSERT INTO message_template_versions (tenant_id, template_id, version, subject_template, body_template, variables, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a3', 2, 'Hi', 'Shipped: {{tracking_url}}',
       '{tracking_url}', '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('versions are numbered without gaps',
  $q$INSERT INTO message_template_versions (tenant_id, template_id, version, body_template, variables, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000007a3', 3, 'Shipped: {{tracking_url}}',
       '{tracking_url}', '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('a template''s channel and category never change',
  $q$UPDATE message_templates SET category = 'marketing' WHERE id = '00000000-0000-7000-8000-0000000007a1'$q$);

-- Consent and erasure replicas: cu2 granted marketing email, cu3 erased. cu1 has no consent entry.
INSERT INTO replica_consent (tenant_id, customer_id, channel, granted, source_version, source_event_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000005c2', 'email', true, 1,
        '00000000-0000-7000-8000-0000000005e1');
INSERT INTO replica_erasures (tenant_id, customer_id, requested_at, source_event_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000005c3', now(), '00000000-0000-7000-8000-0000000005e2');
SELECT pg_temp.expect_fail('a replica never goes back to an older version',
  $q$UPDATE replica_consent SET granted = false, source_version = 1 WHERE customer_id = '00000000-0000-7000-8000-0000000005c2'$q$);

-- Messages. m1: order confirmation for cu1, with fields the caller must not set.
INSERT INTO customer_messages (tenant_id, id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id,
                               template_version, channel, category, status, attempt_count, provider_message_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000006a1', '2026-12-10 10:00+00',
        '00000000-0000-7000-8000-0000000006e1', 'OrderPlaced', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-0000000005c1', '00000000-0000-7000-8000-0000000007a1', 99, 'sms', 'marketing', 'sent', 7, 'x');
SELECT pg_temp.expect_eq('a message starts pending on the template''s active version, channel and category',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a1' AND status = 'pending'
      AND template_version = 1 AND channel = 'email' AND category = 'transactional' AND attempt_count = 0
      AND provider_message_id IS NULL), 1);
SELECT pg_temp.expect_fail('INV-N-4 a replayed event does not create a second message for the same template',
  $q$INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 10:00+00', '00000000-0000-7000-8000-0000000006e1', 'OrderPlaced',
       '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000005c1', '00000000-0000-7000-8000-0000000007a1')$q$);
INSERT INTO customer_messages (tenant_id, id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000006a2', '2026-12-10 10:00+00',
        '00000000-0000-7000-8000-0000000006e1', 'OrderPlaced', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-0000000005c1', '00000000-0000-7000-8000-0000000007a3');
SELECT pg_temp.expect_eq('one event may drive several templates (email and SMS)',
  (SELECT count(*) FROM customer_messages WHERE event_id = '00000000-0000-7000-8000-0000000006e1'), 2);
SELECT pg_temp.expect_fail('a merchant''s template is not used for another merchant',
  $q$INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 10:00+00', '00000000-0000-7000-8000-0000000006e9', 'OrderPlaced',
       '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000005c1', '00000000-0000-7000-8000-0000000007a4')$q$);
SELECT pg_temp.expect_fail('a draft template sends nothing',
  $q$INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 10:00+00', '00000000-0000-7000-8000-0000000006e9', 'ReturnApproved',
       '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000005c1', '00000000-0000-7000-8000-0000000007a5')$q$);

-- Consent and erasure decide at enqueue: m3 marketing to cu1 (no consent), m4 marketing to cu2 (granted),
-- m5 order confirmation to the erased cu3.
INSERT INTO customer_messages (tenant_id, id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000006a3', '2026-12-11 09:00+00',
        '00000000-0000-7000-8000-0000000006e3', 'WinbackDue', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-0000000005c1', '00000000-0000-7000-8000-0000000007a2'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000006a4', '2026-12-11 09:00+00',
        '00000000-0000-7000-8000-0000000006e4', 'WinbackDue', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-0000000005c2', '00000000-0000-7000-8000-0000000007a2'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000006a5', '2026-12-11 09:00+00',
        '00000000-0000-7000-8000-0000000006e5', 'OrderPlaced', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-0000000005c3', '00000000-0000-7000-8000-0000000007a1');
SELECT pg_temp.expect_eq('marketing without consent is recorded as suppressed, not sent',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a3'
      AND status = 'suppressed' AND suppression_reason = 'no_consent'), 1);
SELECT pg_temp.expect_eq('marketing with consent is queued',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a4' AND status = 'pending'), 1);
SELECT pg_temp.expect_eq('an erased customer gets no messages, not even transactional ones',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a5'
      AND status = 'suppressed' AND suppression_reason = 'erased'), 1);
SELECT pg_temp.expect_fail('a suppressed message is never sent',
  $q$UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('a@example.test')
     WHERE id = '00000000-0000-7000-8000-0000000006a3'$q$);

-- Sending m1.
SELECT pg_temp.expect_fail('a send is claimed with the recipient''s HMAC',
  $q$UPDATE customer_messages SET status = 'sending' WHERE id = '00000000-0000-7000-8000-0000000006a1'$q$);
UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('cu1@example.test')
 WHERE id = '00000000-0000-7000-8000-0000000006a1';
SELECT pg_temp.expect_fail('a send is claimed once: a second claim fails instead of quietly succeeding',
  $q$UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('cu1@example.test')
     WHERE id = '00000000-0000-7000-8000-0000000006a1'$q$);
SELECT pg_temp.expect_eq('claiming a send counts the attempt',
  (SELECT attempt_count FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a1'), 1);
SELECT pg_temp.expect_fail('attempts are counted only by claiming a send',
  $q$UPDATE customer_messages SET attempt_count = 0 WHERE id = '00000000-0000-7000-8000-0000000006a1'$q$);
SELECT pg_temp.expect_fail('a sent message carries the provider''s ID and the rendered hash',
  $q$UPDATE customer_messages SET status = 'sent' WHERE id = '00000000-0000-7000-8000-0000000006a1'$q$);
UPDATE customer_messages SET status = 'failed', last_error = 'smtp 451' WHERE id = '00000000-0000-7000-8000-0000000006a1';
UPDATE customer_messages SET status = 'sending' WHERE id = '00000000-0000-7000-8000-0000000006a1';
UPDATE customer_messages SET status = 'sent', provider = 'smtp', provider_message_id = 'smtp-1',
       rendered_sha256 = sha256('rendered m1')
 WHERE id = '00000000-0000-7000-8000-0000000006a1';
SELECT pg_temp.expect_eq('a retry is a second attempt; sending stamps the time',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a1'
      AND attempt_count = 2 AND sent_at IS NOT NULL), 1);
SELECT pg_temp.expect_fail('a sent message is not queued again',
  $q$UPDATE customer_messages SET status = 'pending' WHERE id = '00000000-0000-7000-8000-0000000006a1'$q$);
SELECT pg_temp.expect_fail('the record of what was sent is final',
  $q$UPDATE customer_messages SET provider_message_id = 'smtp-2' WHERE id = '00000000-0000-7000-8000-0000000006a1'$q$);
SELECT pg_temp.expect_fail('a message never changes customer',
  $q$UPDATE customer_messages SET customer_id = '00000000-0000-7000-8000-0000000005c2'
     WHERE id = '00000000-0000-7000-8000-0000000006a1'$q$);
UPDATE customer_messages SET status = 'bounced' WHERE id = '00000000-0000-7000-8000-0000000006a1';
SELECT pg_temp.expect_eq('a hard bounce puts the address on the suppression list',
  (SELECT count(*) FROM suppressions WHERE address_hmac = sha256('cu1@example.test') AND reason = 'hard_bounce'), 1);

-- m6: a later message to the bounced address cannot be sent.
INSERT INTO customer_messages (tenant_id, id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000006a6', '2026-12-12 09:00+00',
        '00000000-0000-7000-8000-0000000006e6', 'OrderPlaced', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-0000000005c1', '00000000-0000-7000-8000-0000000007a1');
SELECT pg_temp.expect_fail('nothing is sent to a suppressed address',
  $q$UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('cu1@example.test')
     WHERE id = '00000000-0000-7000-8000-0000000006a6'$q$);

-- Consent withdrawn after m4 was queued: the send is refused and the message is suppressed.
UPDATE replica_consent SET granted = false, source_version = 2 WHERE customer_id = '00000000-0000-7000-8000-0000000005c2';
SELECT pg_temp.expect_fail('consent is checked again when the send is claimed',
  $q$UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('cu2@example.test')
     WHERE id = '00000000-0000-7000-8000-0000000006a4'$q$);
UPDATE customer_messages SET status = 'suppressed', suppression_reason = 'no_consent'
 WHERE id = '00000000-0000-7000-8000-0000000006a4';
SELECT pg_temp.expect_eq('a withdrawn consent ends the queued message as suppressed',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a4' AND finished_at IS NOT NULL), 1);

-- Retirement
UPDATE message_templates SET status = 'retired' WHERE id = '00000000-0000-7000-8000-0000000007a3';
SELECT pg_temp.expect_fail('a retired template stays retired',
  $q$UPDATE message_templates SET status = 'active' WHERE id = '00000000-0000-7000-8000-0000000007a3'$q$);
SELECT pg_temp.expect_fail('a retired template sends nothing new',
  $q$INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-12 09:00+00', '00000000-0000-7000-8000-0000000006e7', 'ShipmentShipped',
       '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000005c1', '00000000-0000-7000-8000-0000000007a3')$q$);

-- As the application role
SET ROLE app_rw;
SELECT pg_temp.expect_fail('template versions are never edited',
  $q$UPDATE message_template_versions SET body_template = 'changed' WHERE true$q$);
SELECT pg_temp.expect_fail('the app cannot lift a suppression',
  $q$DELETE FROM suppressions WHERE true$q$);
SELECT pg_temp.expect_fail('the app cannot write the consent replica',
  $q$UPDATE replica_consent SET granted = true, source_version = 3 WHERE true$q$);
SELECT pg_temp.expect_fail('the app cannot delete a message',
  $q$DELETE FROM customer_messages WHERE true$q$);
-- m7 as the app: consent check runs through the SECURITY DEFINER path under the tenant context.
INSERT INTO customer_messages (tenant_id, id, event_occurred_at, event_id, event_type, merchant_id, customer_id, template_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000006a7', '2026-12-12 09:00+00',
        '00000000-0000-7000-8000-0000000006e8', 'WinbackDue', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-0000000005c2', '00000000-0000-7000-8000-0000000007a2');
SELECT pg_temp.expect_eq('as the app role, withdrawn consent still suppresses at enqueue',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a7' AND status = 'suppressed'), 1);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no tenant A messages, templates or suppressions',
  (SELECT count(*) FROM customer_messages) + (SELECT count(*) FROM message_templates) + (SELECT count(*) FROM suppressions), 0);
RESET app.tenant_id;
RESET ROLE;

-- ===========================================================================
-- Runtime additions (0003): webhook deliveries, secret rotation, guests, unknown outcomes.
-- ===========================================================================
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
-- w1: merchant a1's endpoint; w2: tenant-wide.
INSERT INTO webhook_endpoints (tenant_id, id, merchant_id, url, event_types, secret_ciphertext, secret_key_id, created_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000801', '00000000-0000-7000-8000-0000000000a1',
        'https://hooks.example.test/a1', '{commerceos.orders.order.placed.v1}', '\x01', 'k1', '00000000-0000-7000-8000-0000000000c2'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000802', NULL,
        'https://hooks.example.test/all', '{commerceos.orders.order.placed.v1}', '\x01', 'k1', '00000000-0000-7000-8000-0000000000c2');
SELECT pg_temp.expect_fail('an endpoint is https only',
  $q$INSERT INTO webhook_endpoints (tenant_id, url, event_types, secret_ciphertext, secret_key_id, created_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'http://hooks.example.test/', '{x}', '\x01', 'k1',
       '00000000-0000-7000-8000-0000000000c2')$q$);
SELECT pg_temp.expect_fail('an endpoint never changes merchant',
  $q$UPDATE webhook_endpoints SET merchant_id = '00000000-0000-7000-8000-0000000000a2' WHERE id = '00000000-0000-7000-8000-000000000801'$q$);
SELECT pg_temp.expect_fail('a rotated secret keeps its key and its end together',
  $q$UPDATE webhook_endpoints SET previous_secret_ciphertext = '\x02' WHERE id = '00000000-0000-7000-8000-000000000801'$q$);
SELECT pg_temp.expect_fail('a failure streak has a beginning',
  $q$UPDATE webhook_endpoints SET failure_streak = 1 WHERE id = '00000000-0000-7000-8000-000000000801'$q$);

INSERT INTO webhook_deliveries (tenant_id, id, event_occurred_at, endpoint_id, event_id, event_type, payload, merchant_id, status, attempt_count)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000811', '2026-12-10 10:00+00',
        '00000000-0000-7000-8000-000000000801', '00000000-0000-7000-8000-0000000008e1', 'commerceos.orders.order.placed.v1', '{}',
        '00000000-0000-7000-8000-0000000000a1', 'succeeded', 5);
SELECT pg_temp.expect_eq('a delivery starts pending, whatever the caller sends',
  (SELECT count(*) FROM webhook_deliveries WHERE id = '00000000-0000-7000-8000-000000000811' AND status = 'pending' AND attempt_count = 0), 1);
SELECT pg_temp.expect_fail('INV-N-1 one delivery per endpoint and event',
  $q$INSERT INTO webhook_deliveries (tenant_id, event_occurred_at, endpoint_id, event_id, event_type, payload, merchant_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 10:00+00', '00000000-0000-7000-8000-000000000801',
       '00000000-0000-7000-8000-0000000008e1', 'x', '{}', '00000000-0000-7000-8000-0000000000a1')$q$);
SELECT pg_temp.expect_fail('an endpoint never receives another merchant''s event',
  $q$INSERT INTO webhook_deliveries (tenant_id, event_occurred_at, endpoint_id, event_id, event_type, payload, merchant_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 10:00+00', '00000000-0000-7000-8000-000000000801',
       '00000000-0000-7000-8000-0000000008e2', 'x', '{}', '00000000-0000-7000-8000-0000000000a2')$q$);
SELECT pg_temp.expect_fail('an event of no merchant goes to tenant-wide endpoints only',
  $q$INSERT INTO webhook_deliveries (tenant_id, event_occurred_at, endpoint_id, event_id, event_type, payload)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 10:00+00', '00000000-0000-7000-8000-000000000801',
       '00000000-0000-7000-8000-0000000008e2', 'x', '{}')$q$);
INSERT INTO webhook_deliveries (tenant_id, id, event_occurred_at, endpoint_id, event_id, event_type, payload)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000812', '2026-12-10 10:00+00', '00000000-0000-7000-8000-000000000802',
        '00000000-0000-7000-8000-0000000008e2', 'x', '{}');

SELECT pg_temp.expect_fail('a delivery is not done before it was claimed',
  $q$UPDATE webhook_deliveries SET status = 'succeeded' WHERE id = '00000000-0000-7000-8000-000000000811'$q$);
UPDATE webhook_deliveries SET status = 'delivering', next_attempt_at = now() + interval '1 minute'
 WHERE id = '00000000-0000-7000-8000-000000000811';
SELECT pg_temp.expect_fail('a delivery in progress is not claimed again',
  $q$UPDATE webhook_deliveries SET status = 'delivering' WHERE id = '00000000-0000-7000-8000-000000000811'$q$);
SELECT pg_temp.expect_fail('delivery attempts are counted only by claims',
  $q$UPDATE webhook_deliveries SET status = 'failed', attempt_count = 0 WHERE id = '00000000-0000-7000-8000-000000000811'$q$);
UPDATE webhook_deliveries SET status = 'delivering', next_attempt_at = now() - interval '1 second'
 WHERE id = '00000000-0000-7000-8000-000000000812';
UPDATE webhook_deliveries SET status = 'delivering', next_attempt_at = now() + interval '1 minute'
 WHERE id = '00000000-0000-7000-8000-000000000812';
SELECT pg_temp.expect_eq('a delivery whose worker died is taken over once its lease ends, and counted',
  (SELECT attempt_count FROM webhook_deliveries WHERE id = '00000000-0000-7000-8000-000000000812'), 2);
UPDATE webhook_deliveries SET status = 'dead', attempt_limit = 1 WHERE id = '00000000-0000-7000-8000-000000000811';
SELECT pg_temp.expect_fail('a dead delivery is not retried by itself',
  $q$UPDATE webhook_deliveries SET status = 'delivering' WHERE id = '00000000-0000-7000-8000-000000000811'$q$);
UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = now() WHERE id = '00000000-0000-7000-8000-000000000811';
SELECT pg_temp.expect_fail('attempts stay within the limit',
  $q$UPDATE webhook_deliveries SET status = 'delivering' WHERE id = '00000000-0000-7000-8000-000000000811'$q$);
SELECT pg_temp.expect_fail('what is delivered never changes',
  $q$UPDATE webhook_deliveries SET payload = '{"a":1}' WHERE id = '00000000-0000-7000-8000-000000000811'$q$);

-- Messages about an order: m8 for a guest, customer learned at the send.
INSERT INTO customer_messages (tenant_id, id, event_occurred_at, event_id, event_type, merchant_id, order_id, template_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000006a8', '2026-12-12 09:00+00',
        '00000000-0000-7000-8000-0000000006ea', 'OrderPlaced', '00000000-0000-7000-8000-0000000000a2',
        '00000000-0000-7000-8000-0000000006f1', '00000000-0000-7000-8000-0000000007a1');
SELECT pg_temp.expect_fail('a message has an order or a customer to read the recipient from',
  $q$INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, template_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-12 09:00+00', '00000000-0000-7000-8000-0000000006eb', 'OrderPlaced',
       '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000007a1')$q$);
SELECT pg_temp.expect_fail('INV-N-4 a replay after the merchant replaced the template sends nothing more',
  $q$INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, order_id, template_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-12 09:00+00', '00000000-0000-7000-8000-0000000006ea', 'OrderPlaced',
       '00000000-0000-7000-8000-0000000000a2', '00000000-0000-7000-8000-0000000006f1', '00000000-0000-7000-8000-0000000007a4')$q$);
SELECT pg_temp.expect_fail('a guest who turns out to be the erased customer gets nothing',
  $q$UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('g@example.test'),
       customer_id = '00000000-0000-7000-8000-0000000005c3' WHERE id = '00000000-0000-7000-8000-0000000006a8'$q$);
UPDATE customer_messages SET status = 'sending', recipient_hmac = sha256('g@example.test'), customer_id = '00000000-0000-7000-8000-0000000005c1'
 WHERE id = '00000000-0000-7000-8000-0000000006a8';
SELECT pg_temp.expect_fail('a message''s customer is written once',
  $q$UPDATE customer_messages SET customer_id = NULL WHERE id = '00000000-0000-7000-8000-0000000006a8'$q$);
UPDATE customer_messages SET status = 'outcome_unknown' WHERE id = '00000000-0000-7000-8000-0000000006a8';
SELECT pg_temp.expect_fail('a send nobody knows the outcome of is not simply repeated',
  $q$UPDATE customer_messages SET status = 'sending' WHERE id = '00000000-0000-7000-8000-0000000006a8'$q$);
UPDATE customer_messages SET status = 'sent', provider = 'smtp', provider_message_id = 'late-1', rendered_sha256 = sha256('m8')
 WHERE id = '00000000-0000-7000-8000-0000000006a8';
SELECT pg_temp.expect_eq('a late answer settles an unknown outcome',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a8' AND status = 'sent' AND sent_at IS NOT NULL), 1);
SELECT pg_temp.expect_fail('marketing without a known customer has no consent to rely on',
  $q$DO $d$ BEGIN
       INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, order_id, template_id)
       VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-12 09:00+00', '00000000-0000-7000-8000-0000000006ec', 'WinbackDue',
         '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000006f1', '00000000-0000-7000-8000-0000000007a2');
       IF (SELECT status FROM customer_messages WHERE event_id = '00000000-0000-7000-8000-0000000006ec') = 'suppressed' THEN
         RAISE EXCEPTION 'suppressed: no_consent';
       END IF;
     END $d$$q$);

-- Letters about an account (0004): no order, no customer yet.
INSERT INTO customer_messages (tenant_id, id, event_occurred_at, event_id, event_type, merchant_id, link_id, template_id)
  SELECT tenant_id, '00000000-0000-7000-8000-0000000006b1', event_occurred_at, uuidv7(), 'LinkRequested', merchant_id, uuidv7(), template_id
    FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006a1';
SELECT pg_temp.expect_eq('a message about an account needs no order and no customer',
  (SELECT count(*) FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006b1' AND status = 'pending'), 1);
SELECT pg_temp.expect_fail('a message''s link is written once',
  $q$UPDATE customer_messages SET link_id = uuidv7() WHERE id = '00000000-0000-7000-8000-0000000006b1'$q$);
SELECT pg_temp.expect_fail('a message is about an order or an account, not both',
  $q$INSERT INTO customer_messages (tenant_id, event_occurred_at, event_id, event_type, merchant_id, link_id, order_id, template_id)
     SELECT tenant_id, event_occurred_at, uuidv7(), event_type, merchant_id, uuidv7(), uuidv7(), template_id
       FROM customer_messages WHERE id = '00000000-0000-7000-8000-0000000006b1'$q$);

SET ROLE app_rw;
SELECT pg_temp.expect_fail('the app cannot delete a delivery', $q$DELETE FROM webhook_deliveries WHERE true$q$);
SELECT pg_temp.expect_fail('the attempt log is append-only', $q$UPDATE webhook_attempts SET status_code = 200 WHERE true$q$);
SELECT pg_temp.expect_eq('the app keeps its own partitions', (SELECT ensure_dispatcher_partitions()), 0);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no tenant A endpoints or deliveries',
  (SELECT count(*) FROM webhook_endpoints) + (SELECT count(*) FROM webhook_deliveries), 0);
RESET app.tenant_id;
RESET ROLE;
SET ROLE svc_maintenance;
SELECT pg_temp.expect_eq('the worker finds due deliveries across tenants',
  (SELECT count(*) FROM webhook_deliveries WHERE status IN ('pending', 'failed', 'delivering')), 2);
SELECT pg_temp.expect_fail('the worker''s lookup cannot read a payload', $q$SELECT payload FROM webhook_deliveries$q$);
SELECT pg_temp.expect_fail('the worker''s lookup cannot read a secret', $q$SELECT secret_ciphertext FROM webhook_endpoints$q$);
SELECT pg_temp.expect_fail('the worker''s lookup cannot read who a message is for', $q$SELECT customer_id FROM customer_messages$q$);
RESET ROLE;
