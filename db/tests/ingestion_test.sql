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

SELECT pg_temp.expect_fail('provider action executes at most once per resolution (INV-I-7)',
  $q$INSERT INTO provider_actions (tenant_id, merchant_id, provider_account_id, kind, resolution_id, provider_idempotency_key,
       target_external_id, amount_minor, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d1',
       'refund', '00000000-0000-7000-8000-0000000000aa', 'k1', 'txn_1', 100, 'BDT'),
            ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000d1',
       'refund', '00000000-0000-7000-8000-0000000000aa', 'k2', 'txn_1', 100, 'BDT')$q$);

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
