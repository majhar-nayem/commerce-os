SELECT ensure_monthly_partitions('provider_transactions', 'timestamptz', '2026-11-01', 3);
SELECT ensure_monthly_partitions('orders', 'timestamptz', '2026-11-01', 3);
SELECT ensure_monthly_partitions('bank_statement_lines', 'date', '2026-11-01', 3);
SELECT pg_temp.expect_eq('partition helper is idempotent',
  ensure_monthly_partitions('provider_transactions', 'timestamptz', '2026-11-01', 3), 0);

INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());
INSERT INTO replica_provider_accounts VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000d1',
  '00000000-0000-7000-8000-0000000000a1', 'stripe', 'psp', 'BDT', 'UTC', 'active', 1, '00000000-0000-7000-8000-0000000000e2', now());

-- A valid capture: gross 125050, fee -3627, net 121423 (BDT poisha).
INSERT INTO provider_transactions (tenant_id, occurred_at, merchant_id, provider_account_id, external_id, revision,
                                   kind, amount_minor, fee_minor, net_minor, currency, content_hash, import_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 09:00+00', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-0000000000d1', 'txn_1', 1, 'capture', 125050, -3627, 121423, 'BDT',
        sha256('txn_1'), '00000000-0000-7000-8000-0000000000f1');

SELECT pg_temp.expect_fail('M1.5 negative capture',
  $q$INSERT INTO provider_transactions (tenant_id, occurred_at, merchant_id, provider_account_id, external_id, revision,
       kind, amount_minor, net_minor, currency, content_hash, import_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 09:00+00', '00000000-0000-7000-8000-0000000000a1',
       '00000000-0000-7000-8000-0000000000d1', 'txn_2', 1, 'capture', -100, -100, 'BDT', sha256('x'), '00000000-0000-7000-8000-0000000000f1')$q$);

SELECT pg_temp.expect_fail('M1.6 net must equal gross plus fee',
  $q$INSERT INTO provider_transactions (tenant_id, occurred_at, merchant_id, provider_account_id, external_id, revision,
       kind, amount_minor, fee_minor, net_minor, currency, content_hash, import_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 09:00+00', '00000000-0000-7000-8000-0000000000a1',
       '00000000-0000-7000-8000-0000000000d1', 'txn_3', 1, 'capture', 1000, -30, 1000, 'BDT', sha256('y'), '00000000-0000-7000-8000-0000000000f1')$q$);

SELECT pg_temp.expect_fail('M5.1 FX evidence must be complete',
  $q$INSERT INTO provider_transactions (tenant_id, occurred_at, merchant_id, provider_account_id, external_id, revision,
       kind, amount_minor, net_minor, currency, source_amount_minor, content_hash, import_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '2026-12-10 09:00+00', '00000000-0000-7000-8000-0000000000a1',
       '00000000-0000-7000-8000-0000000000d1', 'txn_4', 1, 'capture', 1000, 1000, 'BDT', 900, sha256('z'), '00000000-0000-7000-8000-0000000000f1')$q$);

SELECT pg_temp.expect_fail('canonical records are append-only',
  $q$UPDATE provider_transactions SET amount_minor = 1, net_minor = 1 - 3627 WHERE external_id = 'txn_1'$q$);

SELECT pg_temp.expect_fail('payout amount must be non-positive on the provider account (M1.4)',
  $q$INSERT INTO payouts (tenant_id, merchant_id, provider_account_id, external_id, revision, amount_minor, currency,
       status, initiated_at, content_hash, import_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d1',
       'po_1', 1, 50000, 'BDT', 'paid', now(), sha256('po'), '00000000-0000-7000-8000-0000000000f1')$q$);

SELECT pg_temp.expect_fail('INV-I-3 committed import must account for every row',
  $q$INSERT INTO imports (tenant_id, merchant_id, provider_account_id, source, source_kind, status, rows_total,
       records_created, snapshot_hash, snapshot_uri, commit_seq, committed_at, requested_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d1',
       'api_sync', 'provider_transactions', 'committed', 10, 9, sha256('s'), 's3://x', nextval('import_commit_seq'), now(), 'test')$q$);

-- Order tenders (first-party orders, Part 05 §5.14.12): an order of 10000 paid 7000 by card + 3000 gift card.
INSERT INTO replica_provider_accounts VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000d9',
  '00000000-0000-7000-8000-0000000000a1', 'commerceos', 'order_source', NULL, NULL, 'active', 1, '00000000-0000-7000-8000-0000000000e3', now());
INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision, amount_minor, currency,
  merchant_status, content_hash, import_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000b9', '2026-12-05 10:00+00',
  '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d9', 'COS-1001', 1, 10000, 'BDT',
  'placed', sha256('o'), '00000000-0000-7000-8000-0000000000f1');

SELECT pg_temp.expect_fail('provider tender must name its account and payment intent',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, amount_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000b9', '2026-12-05 10:00+00',
       1, 'provider', 10000, 'BDT')$q$);

SELECT pg_temp.expect_fail('tenders must sum to the order amount (INV-O-1)',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
       payment_intent_ref, amount_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000b9', '2026-12-05 10:00+00',
       1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', 7000, 'BDT')$q$);

INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
  payment_intent_ref, stored_value_ref, amount_minor, captured_minor, currency)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000b9', '2026-12-05 10:00+00',
  1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', NULL, 7000, 0, 'BDT'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000b9', '2026-12-05 10:00+00',
  2, 'gift_card', NULL, NULL, '00000000-0000-7000-8000-0000000000c9', 3000, 3000, 'BDT');
SELECT pg_temp.expect_fail('a gift-card tender is settled in full when the order is placed',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, stored_value_ref, amount_minor,
       captured_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000b9', '2026-12-05 10:00+00', 3, 'gift_card',
       '00000000-0000-7000-8000-0000000000c9', 100, 0, 'BDT')$q$);
SELECT pg_temp.expect_eq('balanced card + gift-card tenders accepted',
  (SELECT count(*) FROM order_tenders), 2);

-- Capture on shipment (S7): revision 2 of COS-1001 carries what has been captured and refunded per tender.
INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision, amount_minor, currency,
  merchant_status, content_hash, import_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000ba', '2026-12-05 10:00+00',
  '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d9', 'COS-1001', 2, 10000, 'BDT',
  'partially_shipped', sha256('o2'), '00000000-0000-7000-8000-0000000000f1');
SELECT pg_temp.expect_fail('a tender cannot have captured more than its amount',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
       payment_intent_ref, amount_minor, captured_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000ba', '2026-12-05 10:00+00',
       1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', 10000, 10001, 'BDT')$q$);
SELECT pg_temp.expect_fail('a tender cannot have refunded more than it captured',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
       payment_intent_ref, amount_minor, captured_minor, refunded_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000ba', '2026-12-05 10:00+00',
       1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', 10000, 4000, 4001, 'BDT')$q$);
INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
  payment_intent_ref, stored_value_ref, amount_minor, captured_minor, refunded_minor, currency)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000ba', '2026-12-05 10:00+00',
  1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', NULL, 7000, 4000, 500, 'BDT'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000ba', '2026-12-05 10:00+00',
  2, 'gift_card', NULL, NULL, '00000000-0000-7000-8000-0000000000c9', 3000, 3000, 0, 'BDT');
SELECT pg_temp.expect_eq('S7 a later revision carries the captured and refunded part of each tender',
  (SELECT count(*) FROM order_tenders WHERE order_id = '00000000-0000-7000-8000-0000000000ba'
      AND ((tender_index = 1 AND captured_minor = 4000 AND refunded_minor = 500)
        OR (tender_index = 2 AND captured_minor = 3000 AND refunded_minor = 0))), 2);
-- Revision 3 arrives stale: it must not take back what revision 2 recorded.
INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision, amount_minor, currency,
  merchant_status, content_hash, import_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bb', '2026-12-05 10:00+00',
  '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d9', 'COS-1001', 3, 10000, 'BDT',
  'partially_shipped', sha256('o3'), '00000000-0000-7000-8000-0000000000f1');
SELECT pg_temp.expect_fail('a later revision never lowers what a tender captured',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
       payment_intent_ref, amount_minor, captured_minor, refunded_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bb', '2026-12-05 10:00+00',
       1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', 7000, 3000, 500, 'BDT')$q$);
SELECT pg_temp.expect_fail('a later revision never lowers what a tender refunded',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
       payment_intent_ref, amount_minor, captured_minor, refunded_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bb', '2026-12-05 10:00+00',
       1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', 7000, 4000, 0, 'BDT')$q$);
SELECT pg_temp.expect_fail('a tender keeps its payment intent across revisions',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
       payment_intent_ref, amount_minor, captured_minor, refunded_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bb', '2026-12-05 10:00+00',
       1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_other', 7000, 7000, 500, 'BDT')$q$);
SELECT pg_temp.expect_eq('a tender keeps one identity across the order''s revisions',
  (SELECT count(DISTINCT id) FROM order_tenders WHERE order_id IN ('00000000-0000-7000-8000-0000000000b9',
                                                                 '00000000-0000-7000-8000-0000000000ba')), 2);
-- Revision 5 arrives before revision 4.
INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision, amount_minor, currency,
  merchant_status, content_hash, import_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bd', '2026-12-05 10:00+00',
  '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d9', 'COS-1001', 5, 10000, 'BDT',
  'shipped', sha256('o5'), '00000000-0000-7000-8000-0000000000f1'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bc', '2026-12-05 10:00+00',
  '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d9', 'COS-1001', 4, 10000, 'BDT',
  'shipped', sha256('o4'), '00000000-0000-7000-8000-0000000000f1');
INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
  payment_intent_ref, stored_value_ref, amount_minor, captured_minor, refunded_minor, currency)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bd', '2026-12-05 10:00+00',
  1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', NULL, 7000, 6000, 500, 'BDT'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bd', '2026-12-05 10:00+00',
  2, 'gift_card', NULL, NULL, '00000000-0000-7000-8000-0000000000c9', 3000, 3000, 0, 'BDT');
SELECT pg_temp.expect_fail('a revision arriving late never has more captured than a later one',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
       payment_intent_ref, amount_minor, captured_minor, refunded_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bc', '2026-12-05 10:00+00',
       1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', 7000, 7000, 500, 'BDT')$q$);
-- COS-1002: revision 3 (card + gift card) arrives before revision 2, which also has store credit.
INSERT INTO orders (tenant_id, id, ordered_at, merchant_id, order_source_id, external_id, revision, amount_minor, currency, merchant_status, content_hash, import_id) VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c1', '2026-12-06 10:00+00', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d9', 'COS-1002', 1, 10000, 'BDT', 'placed', sha256('p1'), '00000000-0000-7000-8000-0000000000f1'), ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c3', '2026-12-06 10:00+00', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d9', 'COS-1002', 3, 10000, 'BDT', 'placed', sha256('p3'), '00000000-0000-7000-8000-0000000000f1'), ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c2', '2026-12-06 10:00+00', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d9', 'COS-1002', 2, 10000, 'BDT', 'placed', sha256('p2'), '00000000-0000-7000-8000-0000000000f1');
INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id, payment_intent_ref, stored_value_ref, amount_minor, captured_minor, currency) VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c1', '2026-12-06 10:00+00', 1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_2', NULL, 10000, 0, 'BDT');
INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id, payment_intent_ref, stored_value_ref, amount_minor, captured_minor, currency) VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c3', '2026-12-06 10:00+00', 1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_2', NULL, 7000, 0, 'BDT'), ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c3', '2026-12-06 10:00+00', 2, 'gift_card', NULL, NULL, '00000000-0000-7000-8000-0000000000c9', 3000, 3000, 'BDT');
SELECT pg_temp.expect_fail('a revision arriving late cannot have a tender a later revision dropped',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id, payment_intent_ref, stored_value_ref, amount_minor, captured_minor, currency) VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c2', '2026-12-06 10:00+00', 1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_2', NULL, 5000, 0, 'BDT'), ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c2', '2026-12-06 10:00+00', 2, 'gift_card', NULL, NULL, '00000000-0000-7000-8000-0000000000c9', 3000, 3000, 'BDT'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c2', '2026-12-06 10:00+00', 3, 'store_credit', NULL, NULL,
        '00000000-0000-7000-8000-0000000000c8', 2000, 2000, 'BDT')$q$);
SELECT pg_temp.expect_fail('a revision cannot drop a tender an earlier revision had',
  $q$INSERT INTO order_tenders (tenant_id, order_id, ordered_at, tender_index, tender_kind, provider_account_id,
       payment_intent_ref, amount_minor, captured_minor, refunded_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000bc', '2026-12-05 10:00+00',
       1, 'provider', '00000000-0000-7000-8000-0000000000d1', 'pi_1', 10000, 5000, 500, 'BDT')$q$);

-- RLS: built-in CSV profiles visible to every tenant, a tenant's own profiles only to it.
INSERT INTO csv_profiles (tenant_id, name, provider, source_kind) VALUES
  (NULL, 'stripe-balance-transactions', 'stripe', 'provider_transactions'),
  ('00000000-0000-7000-8000-00000000000b', 'tenant-b-bank', 'city_bank', 'bank_statement');
GRANT USAGE ON SCHEMA public TO app_rw;
SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_eq('tenant A sees built-in profile but not tenant B''s', (SELECT count(*) FROM csv_profiles), 1);
SELECT pg_temp.expect_eq('tenant A sees its capture through the partitioned parent', (SELECT count(*) FROM provider_transactions), 1);
RESET app.tenant_id;
RESET ROLE;
