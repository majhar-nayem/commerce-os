-- support invariants (Part 05 §5.14.9). Fixtures run as the superuser with a tenant context; the merchant-scope
-- checks (INV-SUP-5) switch to app_rw with a principal, as the service does.
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
INSERT INTO replica_merchants (tenant_id, id, timezone, reporting_currency, approval_threshold_minor,
                               review_variance_threshold_minor, status, source_version, source_event_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1,
        '00000000-0000-7000-8000-0000000000e1'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2', 'Asia/Dhaka', 'BDT', 0, 0, 'active', 1,
        '00000000-0000-7000-8000-0000000000e2'),
       ('00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000000b1', 'UTC', 'USD', 0, 0, 'active', 1,
        '00000000-0000-7000-8000-0000000000e3');
-- c1: agent for merchant a1 only. c2: tenant-wide lead. c3: agent whose binding was revoked. d1: the SLA timer's API key.
INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, revoked,
                                   source_version, source_event_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01', 'user',
        '00000000-0000-7000-8000-0000000000c1', 'support_agent', '00000000-0000-7000-8000-0000000000a1', false, 1,
        '00000000-0000-7000-8000-0000000000e4'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b02', 'user',
        '00000000-0000-7000-8000-0000000000c2', 'support_lead', NULL, false, 1, '00000000-0000-7000-8000-0000000000e5'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b03', 'user',
        '00000000-0000-7000-8000-0000000000c3', 'support_agent', NULL, true, 2, '00000000-0000-7000-8000-0000000000e6'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b04', 'api_key',
        '00000000-0000-7000-8000-0000000000d1', 'support_agent', NULL, false, 1, '00000000-0000-7000-8000-0000000000e7'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b05', 'user',
        '00000000-0000-7000-8000-0000000000c4', 'viewer', NULL, false, 1, '00000000-0000-7000-8000-0000000000e8');

-- Configuration: shared business hours (Mon–Fri 09:00–17:00) and an SLA policy with targets.
INSERT INTO business_hours (tenant_id, id, name, timezone, week_minutes, holidays)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a51', 'Office', 'Asia/Dhaka',
        int4multirange(int4range(540, 1020), int4range(1980, 2460), int4range(3420, 3900), int4range(4860, 5340),
                       int4range(6300, 6780)),
        datemultirange(daterange('2026-12-16', '2026-12-17')));
INSERT INTO sla_policies (tenant_id, id, name, business_hours_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a61', 'Standard',
        '00000000-0000-7000-8000-000000000a51');
INSERT INTO sla_targets (tenant_id, policy_id, priority, channel, first_response_minutes, next_response_minutes,
                         resolution_minutes)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a61', 'normal', 'email', 240, 480, 2880);

SELECT pg_temp.expect_fail('business hours need an IANA time zone',
  $q$INSERT INTO business_hours (tenant_id, name, timezone, week_minutes)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'Mars', 'Mars/Olympus', int4multirange(int4range(0, 60)))$q$);
SELECT pg_temp.expect_fail('business hours stay inside one week',
  $q$INSERT INTO business_hours (tenant_id, name, timezone, week_minutes)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'Long', 'UTC', int4multirange(int4range(10000, 10200)))$q$);
SELECT pg_temp.expect_eq('overlapping opening hours merge into one range',
  (SELECT count(*) FROM unnest(int4multirange(int4range(540, 720), int4range(600, 1020)))), 1);
SELECT pg_temp.expect_fail('an SLA response target cannot exceed the resolution target',
  $q$INSERT INTO sla_targets (tenant_id, policy_id, priority, channel, first_response_minutes, next_response_minutes,
       resolution_minutes)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a61', 'urgent', 'chat', 120, 30, 60)$q$);

-- Tickets f01 (merchant a1) and f02, f03 (a1), f04 (a2).
INSERT INTO tickets (tenant_id, id, merchant_id, channel, requester_customer_id, pii_key_ref, subject_ciphertext,
                     sla_policy_id, status, merged_into_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
        'email', '00000000-0000-7000-8000-000000000501', 'kms://test/customer/501', '\x01'::bytea,
        '00000000-0000-7000-8000-000000000a61',
        'solved', '00000000-0000-7000-8000-000000000f02');          -- ignored: a new ticket starts new and unmerged
INSERT INTO tickets (tenant_id, id, merchant_id, channel, requester_email_ciphertext, requester_email_hmac, pii_key_ref,
                     subject_ciphertext)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f02', '00000000-0000-7000-8000-0000000000a1',
        'web_form', '\x02'::bytea, sha256('guest@example.test'), 'kms://test/guest/1', '\x02'::bytea),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f03', '00000000-0000-7000-8000-0000000000a1',
        'chat', '\x03'::bytea, sha256('guest2@example.test'), 'kms://test/guest/2', '\x03'::bytea),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f04', '00000000-0000-7000-8000-0000000000a2',
        'email', '\x04'::bytea, sha256('guest3@example.test'), 'kms://test/guest/3', '\x04'::bytea);

SELECT pg_temp.expect_eq('a new ticket starts new and unmerged, whatever the caller sends',
  (SELECT count(*) FROM tickets WHERE id = '00000000-0000-7000-8000-000000000f01' AND status = 'new' AND merged_into_id IS NULL), 1);
SELECT pg_temp.expect_fail('a ticket has a requester',
  $q$INSERT INTO tickets (tenant_id, merchant_id, channel, pii_key_ref, subject_ciphertext)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'email', 'kms://x', '\x00'::bytea)$q$);
SELECT pg_temp.expect_fail('a requester email is stored with its lookup hash',
  $q$INSERT INTO tickets (tenant_id, merchant_id, channel, requester_email_ciphertext, pii_key_ref, subject_ciphertext)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'email', '\x09'::bytea, 'kms://x',
       '\x00'::bytea)$q$);
SELECT pg_temp.expect_fail('a ticket never changes merchant',
  $q$UPDATE tickets SET merchant_id = '00000000-0000-7000-8000-0000000000a2' WHERE id = '00000000-0000-7000-8000-000000000f01'$q$);
SELECT pg_temp.expect_fail('a new ticket cannot jump to solved',
  $q$UPDATE tickets SET status = 'solved' WHERE id = '00000000-0000-7000-8000-000000000f01'$q$);
UPDATE tickets SET status = 'open' WHERE id = '00000000-0000-7000-8000-000000000f01';
UPDATE tickets SET status = 'pending' WHERE id = '00000000-0000-7000-8000-000000000f01';
UPDATE tickets SET status = 'solved' WHERE id = '00000000-0000-7000-8000-000000000f01';
SELECT pg_temp.expect_eq('solving stamps the time',
  (SELECT count(*) FROM tickets WHERE id = '00000000-0000-7000-8000-000000000f01' AND solved_at IS NOT NULL), 1);
UPDATE tickets SET status = 'open' WHERE id = '00000000-0000-7000-8000-000000000f01';
SELECT pg_temp.expect_eq('reopening clears the solved time',
  (SELECT count(*) FROM tickets WHERE id = '00000000-0000-7000-8000-000000000f01' AND status = 'open' AND solved_at IS NULL), 1);
SELECT pg_temp.expect_fail('an open ticket is solved before it is closed',
  $q$UPDATE tickets SET status = 'closed' WHERE id = '00000000-0000-7000-8000-000000000f01'$q$);

-- Merges (INV-SUP-2)
SELECT pg_temp.expect_fail('a ticket is not merged into itself',
  $q$UPDATE tickets SET status = 'merged', merged_into_id = id WHERE id = '00000000-0000-7000-8000-000000000f02'$q$);
SELECT pg_temp.expect_fail('a ticket is merged only within its merchant',
  $q$UPDATE tickets SET status = 'merged', merged_into_id = '00000000-0000-7000-8000-000000000f04'
     WHERE id = '00000000-0000-7000-8000-000000000f02'$q$);
UPDATE tickets SET status = 'merged', merged_into_id = '00000000-0000-7000-8000-000000000f01'
 WHERE id = '00000000-0000-7000-8000-000000000f02';
SELECT pg_temp.expect_eq('a merged ticket points to its target',
  (SELECT count(*) FROM tickets WHERE id = '00000000-0000-7000-8000-000000000f02'
      AND status = 'merged' AND merged_into_id = '00000000-0000-7000-8000-000000000f01'), 1);
SELECT pg_temp.expect_fail('INV-SUP-2 nothing is merged into a merged ticket',
  $q$UPDATE tickets SET status = 'merged', merged_into_id = '00000000-0000-7000-8000-000000000f02'
     WHERE id = '00000000-0000-7000-8000-000000000f03'$q$);
SELECT pg_temp.expect_fail('INV-SUP-2 a merge is never undone silently',
  $q$UPDATE tickets SET status = 'open', merged_into_id = NULL WHERE id = '00000000-0000-7000-8000-000000000f02'$q$);
SELECT pg_temp.expect_fail('INV-SUP-2 a merge target never changes',
  $q$UPDATE tickets SET merged_into_id = '00000000-0000-7000-8000-000000000f03' WHERE id = '00000000-0000-7000-8000-000000000f02'$q$);

-- Messages (INV-SUP-1, INV-SUP-3). The agent c1 is signed in.
SET app.principal_type = 'user';
SET app.principal_id = '00000000-0000-7000-8000-0000000000c1';
INSERT INTO ticket_messages (tenant_id, id, ticket_id, merchant_id, direction, author_type, author_id, body_ciphertext,
                             body_key_ref, body_sha256, redactor_version, redactions)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000e01', '00000000-0000-7000-8000-000000000f01',
        '00000000-0000-7000-8000-0000000000a1', 'inbound', 'customer', '00000000-0000-7000-8000-000000000501', '\x10'::bytea,
        'kms://test/customer/501', sha256('where is my order'), 'redactor-1.0', 1);
SELECT pg_temp.expect_fail('SUP-3 every stored body has passed the redactor',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, body_ciphertext, body_key_ref,
       body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
       'inbound', 'customer', '\x11'::bytea, 'kms://k', sha256('x'), NULL)$q$);
SELECT pg_temp.expect_fail('INV-SUP-3 a reply has a human sender',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, body_ciphertext, body_key_ref,
       body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
       'outbound', 'system', '\x12'::bytea, 'kms://k', sha256('x'), 'redactor-1.0')$q$);
SELECT pg_temp.expect_fail('INV-SUP-3 an AI draft is not a reply until a person sends it',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, drafted_by, body_ciphertext,
       body_key_ref, body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
       'outbound', 'agent', 'ai:00000000-0000-7000-8000-0000000000f9', '\x13'::bytea, 'kms://k', sha256('x'), 'redactor-1.0')$q$);
SELECT pg_temp.expect_fail('INV-SUP-3 nobody sends a reply in another person''s name',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, sent_by_user_id, body_ciphertext,
       body_key_ref, body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
       'outbound', 'agent', '00000000-0000-7000-8000-0000000000c2', '\x14'::bytea, 'kms://k', sha256('x'), 'redactor-1.0')$q$);
INSERT INTO ticket_messages (tenant_id, id, ticket_id, merchant_id, direction, author_type, author_id, drafted_by,
                             sent_by_user_id, body_ciphertext, body_key_ref, body_sha256, redactor_version)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000e02', '00000000-0000-7000-8000-000000000f01',
        '00000000-0000-7000-8000-0000000000a1', 'outbound', 'agent', '00000000-0000-7000-8000-0000000000c1',
        'ai:00000000-0000-7000-8000-0000000000f9', '00000000-0000-7000-8000-0000000000c1', '\x15'::bytea,
        'kms://test/customer/501', sha256('it ships today'), 'redactor-1.0');
SELECT pg_temp.expect_eq('INV-SUP-3 an AI-drafted reply sent by the agent records both; first response stamped',
  (SELECT count(*) FROM ticket_messages m JOIN tickets t ON t.id = m.ticket_id
    WHERE m.id = '00000000-0000-7000-8000-000000000e02' AND m.drafted_by LIKE 'ai:%' AND t.first_responded_at IS NOT NULL), 1);
INSERT INTO ticket_messages (tenant_id, id, ticket_id, merchant_id, direction, author_type, sent_by_user_id, body_ciphertext,
                             body_key_ref, body_sha256, redactor_version)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000e03', '00000000-0000-7000-8000-000000000f01',
        '00000000-0000-7000-8000-0000000000a1', 'internal_note', 'agent', '00000000-0000-7000-8000-0000000000c1', '\x16'::bytea,
        'kms://test/staff', sha256('carrier says tuesday'), 'redactor-1.0');
INSERT INTO ticket_messages (tenant_id, id, ticket_id, merchant_id, direction, author_type, sent_by_user_id, body_ciphertext,
                             body_key_ref, body_sha256, redactor_version, supersedes_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000e04', '00000000-0000-7000-8000-000000000f01',
        '00000000-0000-7000-8000-0000000000a1', 'internal_note', 'agent', '00000000-0000-7000-8000-0000000000c1', '\x17'::bytea,
        'kms://test/staff', sha256('carrier says wednesday'), 'redactor-1.0', '00000000-0000-7000-8000-000000000e03');
SELECT pg_temp.expect_eq('INV-SUP-1 an edit is a new note that supersedes the old one, which is kept',
  (SELECT count(*) FROM ticket_messages WHERE id IN ('00000000-0000-7000-8000-000000000e03', '00000000-0000-7000-8000-000000000e04')), 2);
SELECT pg_temp.expect_fail('INV-SUP-1 a note is superseded once',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, sent_by_user_id, body_ciphertext,
       body_key_ref, body_sha256, redactor_version, supersedes_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
       'internal_note', 'agent', '00000000-0000-7000-8000-0000000000c1', '\x18'::bytea, 'kms://k', sha256('x'), 'redactor-1.0',
       '00000000-0000-7000-8000-000000000e03')$q$);
SELECT pg_temp.expect_fail('INV-SUP-1 a sent reply cannot be edited',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, sent_by_user_id, body_ciphertext,
       body_key_ref, body_sha256, redactor_version, supersedes_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
       'internal_note', 'agent', '00000000-0000-7000-8000-0000000000c1', '\x19'::bytea, 'kms://k', sha256('x'), 'redactor-1.0',
       '00000000-0000-7000-8000-000000000e02')$q$);
SELECT pg_temp.expect_fail('a merged ticket takes no new messages',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, body_ciphertext, body_key_ref,
       body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f02', '00000000-0000-7000-8000-0000000000a1',
       'inbound', 'customer', '\x1a'::bytea, 'kms://k', sha256('x'), 'redactor-1.0')$q$);
SELECT pg_temp.expect_fail('a message belongs to its ticket''s merchant',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, body_ciphertext, body_key_ref,
       body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a2',
       'inbound', 'customer', '\x1b'::bytea, 'kms://k', sha256('x'), 'redactor-1.0')$q$);

-- Links (SUP-1)
INSERT INTO ticket_links (tenant_id, ticket_id, merchant_id, kind, ref_id, linked_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
        'order', '00000000-0000-7000-8000-000000000501', '00000000-0000-7000-8000-0000000000c1');
SELECT pg_temp.expect_fail('links name a known kind of record',
  $q$INSERT INTO ticket_links (tenant_id, ticket_id, merchant_id, kind, ref_id, linked_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
       'bank_statement', '00000000-0000-7000-8000-000000000502', '00000000-0000-7000-8000-0000000000c1')$q$);
UPDATE ticket_links SET unlinked_by = '00000000-0000-7000-8000-0000000000c1', unlinked_at = now()
 WHERE ticket_id = '00000000-0000-7000-8000-000000000f01';
SELECT pg_temp.expect_fail('a removed link stays removed',
  $q$UPDATE ticket_links SET unlinked_by = NULL, unlinked_at = NULL WHERE ticket_id = '00000000-0000-7000-8000-000000000f01'$q$);

-- SLA clocks (SUP-4). k01: due in 4 hours. k02: started 5 hours ago with a 4-hour target, so already due.
INSERT INTO sla_clocks (tenant_id, id, ticket_id, merchant_id, metric, policy_id, target_minutes, due_at, status)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000d01', '00000000-0000-7000-8000-000000000f03',
        '00000000-0000-7000-8000-0000000000a1', 'first_response', '00000000-0000-7000-8000-000000000a61', 240,
        now() + interval '4 hours', 'met');                                  -- ignored: a clock starts running
INSERT INTO sla_clocks (tenant_id, id, ticket_id, merchant_id, metric, policy_id, target_minutes, started_at, due_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000d02', '00000000-0000-7000-8000-000000000f03',
        '00000000-0000-7000-8000-0000000000a1', 'resolution', '00000000-0000-7000-8000-000000000a61', 240,
        now() - interval '5 hours', now() - interval '1 hour');
SELECT pg_temp.expect_eq('a new clock starts running', (SELECT count(*) FROM sla_clocks WHERE status = 'running'), 2);
SELECT pg_temp.expect_fail('one live clock per ticket and metric',
  $q$INSERT INTO sla_clocks (tenant_id, ticket_id, merchant_id, metric, policy_id, target_minutes, due_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f03', '00000000-0000-7000-8000-0000000000a1',
       'first_response', '00000000-0000-7000-8000-000000000a61', 240, now() + interval '4 hours')$q$);
SELECT pg_temp.expect_fail('SUP-4 a clock is not breached before it is due',
  $q$UPDATE sla_clocks SET status = 'breached' WHERE id = '00000000-0000-7000-8000-000000000d01'$q$);
SELECT pg_temp.expect_fail('SUP-4 a clock past its due time is breached, not met',
  $q$UPDATE sla_clocks SET status = 'met' WHERE id = '00000000-0000-7000-8000-000000000d02'$q$);
SELECT pg_temp.expect_fail('SUP-4 the due time is not moved by hand',
  $q$UPDATE sla_clocks SET due_at = due_at + interval '1 day' WHERE id = '00000000-0000-7000-8000-000000000d02'$q$);
UPDATE sla_clocks SET status = 'breached' WHERE id = '00000000-0000-7000-8000-000000000d02';
SELECT pg_temp.expect_fail('a breach is recorded once',
  $q$UPDATE sla_clocks SET status = 'running' WHERE id = '00000000-0000-7000-8000-000000000d02'$q$);
UPDATE sla_clocks SET status = 'paused' WHERE id = '00000000-0000-7000-8000-000000000d01';
UPDATE sla_clocks SET status = 'running' WHERE id = '00000000-0000-7000-8000-000000000d01';
SELECT pg_temp.expect_eq('SUP-4 a pause pushes the due time back by its length',
  (SELECT count(*) FROM sla_clocks WHERE id = '00000000-0000-7000-8000-000000000d01'
      AND due_at > started_at + interval '4 hours' AND paused_at IS NULL), 1);
UPDATE sla_clocks SET status = 'met' WHERE id = '00000000-0000-7000-8000-000000000d01';
SELECT pg_temp.expect_eq('a clock met in time records when it stopped',
  (SELECT count(*) FROM sla_clocks WHERE id = '00000000-0000-7000-8000-000000000d01' AND stopped_at IS NOT NULL), 1);

-- Routing and macros
INSERT INTO routing_rules (tenant_id, merchant_id, position, name, conditions, strategy, target_team)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 1, 'Chat to live team',
        '{"channel": "chat"}', 'least_loaded', 'live');
SELECT pg_temp.expect_fail('routing rules have one position each per merchant, so routing is deterministic',
  $q$INSERT INTO routing_rules (tenant_id, merchant_id, position, name, conditions, strategy, target_team)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 1, 'Other', '{}', 'round_robin', 'all')$q$);
SELECT pg_temp.expect_fail('routing conditions use known keys only',
  $q$INSERT INTO routing_rules (tenant_id, merchant_id, position, name, conditions, strategy, target_team)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 2, 'Rich', '{"order_total_gt": 100000}',
       'round_robin', 'vip')$q$);
SELECT pg_temp.expect_fail('a direct rule names a person, not a team',
  $q$INSERT INTO routing_rules (tenant_id, merchant_id, position, name, conditions, strategy, target_team)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 3, 'Direct', '{}', 'direct', 'all')$q$);
INSERT INTO macros (tenant_id, id, merchant_id, name, body_template, actions)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a71', NULL, 'Where is my order',
        'Your order {{order_number}} is on its way.', '[{"type": "set_status", "value": "pending"}]'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a72', '00000000-0000-7000-8000-0000000000a2',
        'A2 returns', 'Returns for A2.', '[]');
SELECT pg_temp.expect_fail('SUP-2 a macro cannot move money',
  $q$INSERT INTO macros (tenant_id, name, body_template, actions)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'Refund it', 'Refunded.', '[{"type": "refund", "amount_minor": 5000}]')$q$);
SELECT pg_temp.expect_fail('macro names are unique per scope, ignoring case',
  $q$INSERT INTO macros (tenant_id, name, body_template)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'WHERE IS MY ORDER', 'dup')$q$);

-- Articles
SELECT pg_temp.expect_fail('a published article has a version that exists (deferred)',
  $q$INSERT INTO articles (tenant_id, locale, slug, category, status, published_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'en', 'shipping-times', 'shipping', 'published', 1)$q$);
BEGIN;
INSERT INTO articles (tenant_id, id, locale, slug, category, status, published_version)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a81', 'en', 'shipping-times', 'shipping',
        'published', 1);
INSERT INTO article_versions (tenant_id, article_id, version, title, body, created_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a81', 1, 'Shipping times', 'Two to five days.',
        '00000000-0000-7000-8000-0000000000c2');
COMMIT;
SELECT pg_temp.expect_eq('an article and its first version publish together',
  (SELECT count(*) FROM articles WHERE status = 'published'), 1);

-- CSAT
SELECT pg_temp.expect_fail('CSAT is asked only once a ticket is solved',
  $q$INSERT INTO csat_responses (tenant_id, ticket_id, merchant_id, score)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1', 5)$q$);
UPDATE tickets SET status = 'solved' WHERE id = '00000000-0000-7000-8000-000000000f01';
INSERT INTO csat_responses (tenant_id, ticket_id, merchant_id, score)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1', 4);
SELECT pg_temp.expect_fail('one CSAT response per ticket',
  $q$INSERT INTO csat_responses (tenant_id, ticket_id, merchant_id, score)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1', 1)$q$);
UPDATE tickets SET status = 'closed' WHERE id = '00000000-0000-7000-8000-000000000f01';
SELECT pg_temp.expect_fail('a closed ticket takes no new messages',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, body_ciphertext, body_key_ref,
       body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
       'inbound', 'customer', '\x1c'::bytea, 'kms://k', sha256('x'), 'redactor-1.0')$q$);

-- A message on merchant a2's ticket, which the a1 agent must not see.
INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, body_ciphertext, body_key_ref,
                             body_sha256, redactor_version)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f04', '00000000-0000-7000-8000-0000000000a2',
        'inbound', 'customer', '\x1e'::bytea, 'kms://test/guest/3', sha256('wrong size'), 'redactor-1.0');

-- Merchant scope (INV-SUP-5), as the application role.
SET ROLE app_rw;
SET app.principal_id = '00000000-0000-7000-8000-0000000000c1';           -- agent for merchant a1
SELECT pg_temp.expect_eq('INV-SUP-5 an agent sees only the tickets of their merchants',
  (SELECT count(*) FROM tickets WHERE merchant_id = '00000000-0000-7000-8000-0000000000a2')
  + (SELECT count(*) FROM tickets WHERE merchant_id = '00000000-0000-7000-8000-0000000000a1') * 10, 30);
SELECT pg_temp.expect_eq('INV-SUP-5 messages follow their ticket''s merchant: 4 on a1 visible, the a2 one hidden',
  (SELECT count(*) FROM ticket_messages), 4);
SELECT pg_temp.expect_fail('INV-SUP-5 an agent cannot open a ticket for another merchant',
  $q$INSERT INTO tickets (tenant_id, merchant_id, channel, requester_customer_id, pii_key_ref, subject_ciphertext)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2', 'phone',
       '00000000-0000-7000-8000-000000000502', 'kms://k', '\x00'::bytea)$q$);
UPDATE tickets SET priority = 'urgent' WHERE id = '00000000-0000-7000-8000-000000000f04';   -- out of scope: matches nothing
SELECT pg_temp.expect_eq('an agent sees shared macros and their merchants'' macros, not others''',
  (SELECT count(*) FROM macros), 1);
SELECT pg_temp.expect_fail('an agent cannot write configuration',
  $q$INSERT INTO macros (tenant_id, merchant_id, name, body_template)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'Mine', 'hi')$q$);
SELECT pg_temp.expect_fail('an agent cannot add SLA targets to a shared policy',
  $q$INSERT INTO sla_targets (tenant_id, policy_id, priority, channel, first_response_minutes, next_response_minutes,
       resolution_minutes)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a61', 'urgent', 'chat', 5, 10, 60)$q$);
DELETE FROM sla_targets WHERE true;                                        -- not a lead: matches nothing
SELECT pg_temp.expect_eq('an agent reads the shared SLA targets and removes none', (SELECT count(*) FROM sla_targets), 1);
SELECT pg_temp.expect_fail('messages are never edited',
  $q$UPDATE ticket_messages SET redactions = 0 WHERE true$q$);
SELECT pg_temp.expect_fail('messages are never deleted',
  $q$DELETE FROM ticket_messages WHERE true$q$);
SELECT pg_temp.expect_fail('article versions are never edited',
  $q$UPDATE article_versions SET body = 'changed' WHERE true$q$);

SET app.principal_id = '00000000-0000-7000-8000-0000000000c2';           -- tenant-wide lead
SELECT pg_temp.expect_eq('a tenant-wide lead sees every merchant''s tickets', (SELECT count(*) FROM tickets), 4);
SELECT pg_temp.expect_eq('INV-SUP-5 the agent''s update of another merchant''s ticket changed nothing',
  (SELECT count(*) FROM tickets WHERE id = '00000000-0000-7000-8000-000000000f04' AND priority = 'normal' AND version = 1), 1);
INSERT INTO macros (tenant_id, merchant_id, name, body_template)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'A1 greeting', 'Hello from A1.');
SELECT pg_temp.expect_eq('a lead writes configuration', (SELECT count(*) FROM macros), 3);
INSERT INTO sla_targets (tenant_id, policy_id, priority, channel, first_response_minutes, next_response_minutes, resolution_minutes)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a61', 'urgent', 'chat', 5, 10, 60);
DELETE FROM sla_targets WHERE priority = 'urgent' AND channel = 'chat';
SELECT pg_temp.expect_eq('a lead removes an SLA target', (SELECT count(*) FROM sla_targets), 1);
INSERT INTO order_refs (tenant_id, order_id, merchant_id, order_number, order_status, placed_at, version)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000fe01', '00000000-0000-7000-8000-0000000000a1',
        'V-1', 'shipped', now(), 5);
SELECT pg_temp.expect_fail('an older version of an order never replaces a newer one',
  $q$UPDATE order_refs SET order_status = 'placed', version = 4 WHERE order_id = '00000000-0000-7000-8000-00000000fe01'$q$);

SET app.principal_id = '00000000-0000-7000-8000-0000000000c3';           -- revoked agent
SELECT pg_temp.expect_eq('a revoked binding sees nothing', (SELECT count(*) FROM tickets) + (SELECT count(*) FROM macros), 0);
SET app.principal_id = '00000000-0000-7000-8000-0000000000c4';           -- a viewer, not a support role
SELECT pg_temp.expect_eq('a role without support access sees no tickets', (SELECT count(*) FROM tickets), 0);
SET app.principal_type = 'api_key';
SET app.principal_id = '00000000-0000-7000-8000-0000000000d1';           -- the SLA timer
SELECT pg_temp.expect_eq('the SLA timer''s key is scoped by its own binding', (SELECT count(*) FROM sla_clocks), 2);
SELECT pg_temp.expect_fail('INV-SUP-3 a worker key cannot send a reply',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, sent_by_user_id, body_ciphertext,
       body_key_ref, body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f03', '00000000-0000-7000-8000-0000000000a1',
       'outbound', 'agent', '00000000-0000-7000-8000-0000000000c1', '\x1d'::bytea, 'kms://k', sha256('x'), 'redactor-1.0')$q$);
RESET app.principal_type;
RESET app.principal_id;
SELECT pg_temp.expect_eq('no principal sees nothing (fail closed)', (SELECT count(*) FROM tickets), 0);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SET app.principal_type = 'user';
SET app.principal_id = '00000000-0000-7000-8000-0000000000c2';
SELECT pg_temp.expect_eq('tenant B sees no tenant A tickets, even with a tenant A principal', (SELECT count(*) FROM tickets), 0);
RESET app.principal_type;
RESET app.principal_id;
RESET app.tenant_id;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- 0002: the running service. Tickets f05 (a1) and f06 (a2) are new; f03 (a1) is still new from above.
-- ---------------------------------------------------------------------------
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
INSERT INTO replica_role_bindings (tenant_id, id, principal_type, principal_id, role, merchant_id, revoked, source_version, source_event_id)
SELECT '00000000-0000-7000-8000-00000000000a', uuidv7(), 'user', u::uuid, 'support_agent', '00000000-0000-7000-8000-0000000000a1', r, 1, uuidv7()
  FROM (VALUES ('00000000-0000-7000-8000-0000000000c5', false), ('00000000-0000-7000-8000-0000000000c6', false),
               ('00000000-0000-7000-8000-0000000000c7', true)) AS x (u, r);
SET ROLE app_rw;
SET app.principal_type = 'service';
SELECT pg_temp.expect_eq('the service principal without a scope sees nothing (fail closed)', (SELECT count(*) FROM tickets), 0);
SET app.service_merchant = '00000000-0000-7000-8000-0000000000a2';
SELECT pg_temp.expect_eq('the service principal sees the merchant it names, and no other',
  (SELECT count(*) FROM tickets) * 10 + (SELECT count(*) FROM tickets WHERE merchant_id = '00000000-0000-7000-8000-0000000000a1'), 10);
SELECT pg_temp.expect_fail('the service principal writes no configuration',
  $q$INSERT INTO macros (tenant_id, merchant_id, name, body_template)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2', 'Svc', 'hi')$q$);
SET app.service_merchant = 'all';
SELECT pg_temp.expect_eq('the service principal covers its whole tenant when it says so', (SELECT count(*) FROM tickets), 4);
INSERT INTO tickets (tenant_id, id, merchant_id, channel, requester_customer_id, pii_key_ref, subject_ciphertext, follow_up_of_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f05', '00000000-0000-7000-8000-0000000000a1', 'email',
        '00000000-0000-7000-8000-000000000501', 'k', '\x01'::bytea, '00000000-0000-7000-8000-000000000f01'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f06', '00000000-0000-7000-8000-0000000000a2', 'email',
        '00000000-0000-7000-8000-000000000501', 'k', '\x01'::bytea, NULL);
SELECT pg_temp.expect_fail('INV-SUP-3 the service principal cannot send a reply',
  $q$INSERT INTO ticket_messages (tenant_id, ticket_id, merchant_id, direction, author_type, sent_by_user_id, body_ciphertext, body_key_ref,
       body_sha256, redactor_version)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f05', '00000000-0000-7000-8000-0000000000a1',
       'outbound', 'agent', '00000000-0000-7000-8000-0000000000c1', '\x1d'::bytea, 'k', sha256('x'), 'redactor-1.0')$q$);
SELECT pg_temp.expect_fail('a follow-up continues a ticket of the same merchant',
  $q$INSERT INTO tickets (tenant_id, merchant_id, channel, requester_customer_id, pii_key_ref, subject_ciphertext, follow_up_of_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2', 'email', '00000000-0000-7000-8000-000000000501',
       'k', '\x01'::bytea, '00000000-0000-7000-8000-000000000f01')$q$);
SELECT pg_temp.expect_fail('only a waiting ticket has a timer',
  $q$UPDATE tickets SET timer_at = now() WHERE id = '00000000-0000-7000-8000-000000000f05'$q$);

-- SLA: a pause in business time
INSERT INTO sla_clocks (tenant_id, id, ticket_id, merchant_id, metric, policy_id, target_minutes, started_at, due_at)
SELECT '00000000-0000-7000-8000-00000000000a', i::uuid, '00000000-0000-7000-8000-000000000f05', '00000000-0000-7000-8000-0000000000a1', m,
       '00000000-0000-7000-8000-000000000a61', 240, now() - interval '5 hours', d
  FROM (VALUES ('00000000-0000-7000-8000-000000000d11', 'first_response', now() + interval '60 hours'),
               ('00000000-0000-7000-8000-000000000d12', 'resolution', now() - interval '1 hour')) AS x (i, m, d);
SELECT pg_temp.expect_fail('SUP-4 a clock past its due time cannot be paused out of its breach',
  $q$UPDATE sla_clocks SET status = 'paused' WHERE id = '00000000-0000-7000-8000-000000000d12'$q$);
SELECT pg_temp.expect_fail('SUP-4 a clock past its due time cannot be cancelled out of its breach',
  $q$UPDATE sla_clocks SET status = 'cancelled' WHERE id = '00000000-0000-7000-8000-000000000d12'$q$);
SELECT pg_temp.expect_fail('SUP-4 a pause cannot claim more time than was left',
  $q$UPDATE sla_clocks SET status = 'paused', remaining_ms = 61 * 3600000 WHERE id = '00000000-0000-7000-8000-000000000d11'$q$);
UPDATE sla_clocks SET status = 'paused', remaining_ms = 3 * 3600000 WHERE id = '00000000-0000-7000-8000-000000000d11';
SELECT pg_temp.expect_fail('a paused clock keeps the time it had left',
  $q$UPDATE sla_clocks SET remaining_ms = 1 WHERE id = '00000000-0000-7000-8000-000000000d11'$q$);
SELECT pg_temp.expect_fail('SUP-4 a resumed clock is never due sooner than what was left',
  $q$UPDATE sla_clocks SET status = 'running', due_at = now() + interval '2 hours' WHERE id = '00000000-0000-7000-8000-000000000d11'$q$);
UPDATE sla_clocks SET status = 'running', due_at = now() + interval '20 hours', warned_at = now() WHERE id = '00000000-0000-7000-8000-000000000d11';
SELECT pg_temp.expect_eq('SUP-4 a resumed clock takes the due time computed in business hours',
  (SELECT count(*) FROM sla_clocks WHERE id = '00000000-0000-7000-8000-000000000d11' AND status = 'running' AND remaining_ms IS NULL
      AND due_at BETWEEN now() + interval '19 hours' AND now() + interval '21 hours'), 1);
SELECT pg_temp.expect_fail('SUP-4 a clock warns once',
  $q$UPDATE sla_clocks SET warned_at = now() + interval '1 second' WHERE id = '00000000-0000-7000-8000-000000000d11'$q$);
UPDATE sla_clocks SET status = 'paused', remaining_ms = 1000 WHERE id = '00000000-0000-7000-8000-000000000d11';
UPDATE sla_clocks SET status = 'cancelled' WHERE id = '00000000-0000-7000-8000-000000000d11';
SELECT pg_temp.expect_eq('a paused clock can be cancelled',
  (SELECT count(*) FROM sla_clocks WHERE id = '00000000-0000-7000-8000-000000000d11' AND status = 'cancelled' AND paused_at IS NULL), 1);

-- Teams and mailboxes, configured by the lead c2
SET app.principal_type = 'user';
SET app.principal_id = '00000000-0000-7000-8000-0000000000c2';
INSERT INTO team_members (tenant_id, merchant_id, team, user_id)
SELECT '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'care', u::uuid
  FROM unnest(ARRAY['00000000-0000-7000-8000-0000000000c5', '00000000-0000-7000-8000-0000000000c6', '00000000-0000-7000-8000-0000000000c7']) u;
INSERT INTO support_mailboxes (tenant_id, id, merchant_id, local_part, name)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b81', '00000000-0000-7000-8000-0000000000a1', 'help-1a2b3c4d', 'Help');
SELECT pg_temp.expect_fail('a mail address belongs to one mailbox in the whole installation',
  $q$INSERT INTO support_mailboxes (tenant_id, merchant_id, local_part, name)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2', 'help-1a2b3c4d', 'Other')$q$);
SELECT pg_temp.expect_eq('round robin takes turns and passes over a revoked member',
  (SELECT (support_next_in_team('00000000-0000-7000-8000-0000000000a1', 'care', 'round_robin') = '00000000-0000-7000-8000-0000000000c5')::int), 1);
SELECT pg_temp.expect_eq('round robin: the second',
  (SELECT (support_next_in_team('00000000-0000-7000-8000-0000000000a1', 'care', 'round_robin') = '00000000-0000-7000-8000-0000000000c6')::int), 1);
SELECT pg_temp.expect_eq('round robin: round again, not to the revoked member',
  (SELECT (support_next_in_team('00000000-0000-7000-8000-0000000000a1', 'care', 'round_robin') = '00000000-0000-7000-8000-0000000000c5')::int), 1);
UPDATE tickets SET assignee_user_id = '00000000-0000-7000-8000-0000000000c5' WHERE id = '00000000-0000-7000-8000-000000000f05';
SELECT pg_temp.expect_eq('least loaded takes the member with the fewest live tickets',
  (SELECT (support_next_in_team('00000000-0000-7000-8000-0000000000a1', 'care', 'least_loaded') = '00000000-0000-7000-8000-0000000000c6')::int), 1);
SELECT pg_temp.expect_eq('a team without members takes nothing',
  (SELECT (support_next_in_team('00000000-0000-7000-8000-0000000000a2', 'care', 'round_robin') IS NULL)::int), 1);

-- Actions (SUP-2) and deliveries (SUP-5)
SET app.principal_id = '00000000-0000-7000-8000-0000000000c1';           -- agent for merchant a1
SELECT pg_temp.expect_fail('an agent cannot add a team member',
  $q$INSERT INTO team_members (tenant_id, merchant_id, team, user_id) VALUES ('00000000-0000-7000-8000-00000000000a',
       '00000000-0000-7000-8000-0000000000a1', 'care', '00000000-0000-7000-8000-0000000000c1')$q$);
SELECT pg_temp.expect_fail('SUP-2 an action needs its order linked to the ticket',
  $q$INSERT INTO ticket_actions (tenant_id, ticket_id, merchant_id, kind, order_id, command_id, requested_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f05', '00000000-0000-7000-8000-0000000000a1', 'refund',
       '00000000-0000-7000-8000-000000000502', uuidv7(), '00000000-0000-7000-8000-0000000000c1')$q$);
INSERT INTO ticket_links (tenant_id, ticket_id, merchant_id, kind, ref_id, linked_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f05', '00000000-0000-7000-8000-0000000000a1', 'order',
        '00000000-0000-7000-8000-000000000502', '00000000-0000-7000-8000-0000000000c1');
SELECT pg_temp.expect_fail('SUP-2 nobody asks for a refund in another person''s name',
  $q$INSERT INTO ticket_actions (tenant_id, ticket_id, merchant_id, kind, order_id, command_id, requested_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f05', '00000000-0000-7000-8000-0000000000a1', 'refund',
       '00000000-0000-7000-8000-000000000502', uuidv7(), '00000000-0000-7000-8000-0000000000c2')$q$);
INSERT INTO ticket_actions (tenant_id, id, ticket_id, merchant_id, kind, order_id, command_id, requested_by, status)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b91', '00000000-0000-7000-8000-000000000f05',
        '00000000-0000-7000-8000-0000000000a1', 'refund', '00000000-0000-7000-8000-000000000502', uuidv7(),
        '00000000-0000-7000-8000-0000000000c1', 'done');                 -- ignored: an action starts requested
SELECT pg_temp.expect_eq('an action starts requested', (SELECT count(*) FROM ticket_actions WHERE status = 'requested'), 1);
UPDATE ticket_actions SET status = 'processing' WHERE id = '00000000-0000-7000-8000-000000000b91';
UPDATE ticket_actions SET status = 'refused', reason_code = 'already_shipped' WHERE id = '00000000-0000-7000-8000-000000000b91';
SELECT pg_temp.expect_fail('a refused action stays refused',
  $q$UPDATE ticket_actions SET status = 'done' WHERE id = '00000000-0000-7000-8000-000000000b91'$q$);
SELECT pg_temp.expect_fail('INV-SUP-3 only a reply a person wrote is delivered',
  $q$INSERT INTO message_deliveries (tenant_id, message_id, ticket_id, merchant_id) VALUES ('00000000-0000-7000-8000-00000000000a',
       '00000000-0000-7000-8000-000000000e03', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1')$q$);
INSERT INTO message_deliveries (tenant_id, message_id, ticket_id, merchant_id) VALUES ('00000000-0000-7000-8000-00000000000a',
  '00000000-0000-7000-8000-000000000e02', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1');
UPDATE message_deliveries SET status = 'simulated', provider = 'sandbox', finished_at = now() WHERE message_id = '00000000-0000-7000-8000-000000000e02';
SELECT pg_temp.expect_fail('a finished delivery is not sent again',
  $q$UPDATE message_deliveries SET status = 'queued', finished_at = NULL WHERE message_id = '00000000-0000-7000-8000-000000000e02'$q$);
SELECT pg_temp.expect_fail('the timeline is never edited', $q$UPDATE ticket_events SET actor = 'x' WHERE true$q$);
RESET ROLE;
SET ROLE svc_maintenance;
SELECT pg_temp.expect_fail('the worker''s listing role cannot read a subject', $q$SELECT subject_ciphertext FROM tickets$q$);
RESET ROLE;
RESET app.service_merchant;
RESET app.principal_type;
RESET app.principal_id;
RESET app.tenant_id;
