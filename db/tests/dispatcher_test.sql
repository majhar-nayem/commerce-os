-- dispatcher invariants: customer message templates and messages (Part 05 §5.14.10). Fixtures run as the
-- superuser with a tenant context; privilege checks switch to the application role.
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT ensure_monthly_partitions('customer_messages', 'timestamptz', '2026-12-01', 1);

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
