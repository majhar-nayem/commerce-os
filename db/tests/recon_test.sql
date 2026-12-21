SELECT ensure_monthly_partitions(p, 'timestamptz', '2026-12-01', 2)
FROM unnest(ARRAY['reconciliation_items', 'match_groups', 'match_group_members', 'decision_traces',
                  'payout_decompositions', 'payout_components']::regclass[]) AS p;

INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());
INSERT INTO scopes (tenant_id, id, merchant_id, name) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-0000000000a1', 'main');
INSERT INTO scope_versions VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000051', 1,
  ARRAY['00000000-0000-7000-8000-0000000000d1']::uuid[], 'test', now());
INSERT INTO rule_sets (tenant_id, id, scope_id, name) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000061', '00000000-0000-7000-8000-000000000051', 'default');
INSERT INTO rule_set_versions (tenant_id, id, rule_set_id, version, status, definition, version_hash, created_by, activated_by, activated_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000062', '00000000-0000-7000-8000-000000000061', 1,
        'active', '{"rules": []}', sha256('v1'), 'test', 'test', now());

SELECT pg_temp.expect_fail('INV-R-10 rule-set version definition is immutable',
  $q$UPDATE rule_set_versions SET definition = '{"rules": [1]}' WHERE version = 1$q$);

-- One live run in flight per scope.
INSERT INTO reconciliation_runs (tenant_id, id, scope_id, scope_version, mode, rule_set_version_id, rule_set_version_hash,
  directive_set_hash, input_snapshot_hashes, input_commit_watermark, engine_version, as_of, fingerprint, requested_by)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '00000000-0000-7000-8000-000000000051', 1,
        'live', '00000000-0000-7000-8000-000000000062', sha256('v1'), sha256('d0'), ARRAY[sha256('s1')], 1,
        '0.1.0', '2026-12-19 00:00+00', sha256('fp1'), 'test');
SELECT pg_temp.expect_fail('one active live run per scope',
  $q$INSERT INTO reconciliation_runs (tenant_id, scope_id, scope_version, mode, rule_set_version_id, rule_set_version_hash,
       directive_set_hash, input_snapshot_hashes, input_commit_watermark, engine_version, as_of, fingerprint, requested_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000051', 1, 'live',
       '00000000-0000-7000-8000-000000000062', sha256('v1'), sha256('d0'), ARRAY[sha256('s2')], 2, '0.1.0', now(), sha256('fp2'), 'test')$q$);

SELECT pg_temp.expect_fail('completed run must carry its result hashes',
  $q$UPDATE reconciliation_runs SET status = 'completed', completed_at = now()
     WHERE id = '00000000-0000-7000-8000-000000000071'$q$);

-- Head compare-and-set (INV-R-8): succeeds once from the expected base, then fails for a stale base.
WITH moved AS (UPDATE scopes SET head_run_id = '00000000-0000-7000-8000-000000000071'
               WHERE tenant_id = '00000000-0000-7000-8000-00000000000a' AND id = '00000000-0000-7000-8000-000000000051'
                 AND head_run_id IS NOT DISTINCT FROM NULL RETURNING 1)
SELECT pg_temp.expect_eq('CAS from the expected base moves the head', (SELECT count(*) FROM moved), 1);
WITH moved AS (UPDATE scopes SET head_run_id = '00000000-0000-7000-8000-000000000099'
               WHERE tenant_id = '00000000-0000-7000-8000-00000000000a' AND id = '00000000-0000-7000-8000-000000000051'
                 AND head_run_id IS NOT DISTINCT FROM NULL RETURNING 1)
SELECT pg_temp.expect_eq('CAS from a stale base changes nothing (run becomes superseded)', (SELECT count(*) FROM moved), 0);

-- INV-R-1: a record in at most one confirmed group per run.
INSERT INTO match_group_members VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
   '00000000-0000-7000-8000-000000000081', 'confirmed', 'provider_transaction', '00000000-0000-7000-8000-000000000091', 1, 'left', 1000);
SELECT pg_temp.expect_fail('INV-R-1 record in two confirmed groups',
  $q$INSERT INTO match_group_members VALUES
     ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
      '00000000-0000-7000-8000-000000000082', 'confirmed', 'provider_transaction', '00000000-0000-7000-8000-000000000091', 1, 'left', 1000)$q$);

-- A first-party tender's captures and provider refunds form one group, so the tender is in one confirmed group (§5.14.12).
INSERT INTO match_group_members VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
   '00000000-0000-7000-8000-000000000083', 'confirmed', 'order_tender', '00000000-0000-7000-8000-000000000093', 1, 'left', 7000),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
   '00000000-0000-7000-8000-000000000083', 'confirmed', 'provider_transaction', '00000000-0000-7000-8000-000000000094', 1, 'right', 7000),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
   '00000000-0000-7000-8000-000000000083', 'confirmed', 'provider_transaction', '00000000-0000-7000-8000-000000000095', 1, 'right', -500);
SELECT pg_temp.expect_eq('a tender is matched with its captures and refunds in one group',
  (SELECT count(*) FROM match_group_members WHERE group_id = '00000000-0000-7000-8000-000000000083'), 3);
SELECT pg_temp.expect_fail('INV-R-1 a tender in a second confirmed group',
  $q$INSERT INTO match_group_members VALUES
     ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
      '00000000-0000-7000-8000-000000000084', 'confirmed', 'order_tender', '00000000-0000-7000-8000-000000000093', 1, 'left', 500)$q$);
SELECT pg_temp.expect_fail('a group member is one of the record kinds',
  $q$INSERT INTO match_group_members VALUES
     ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
      '00000000-0000-7000-8000-000000000085', 'confirmed', 'refund', gen_random_uuid(), 1, 'left', 500)$q$);

SELECT pg_temp.expect_fail('INV-R-4 matched item cannot carry variance',
  $q$INSERT INTO reconciliation_items (tenant_id, run_id, run_created_at, record_kind, record_id, record_revision, account_id,
       outcome, group_id, amount_minor, currency, variance_minor, trace_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
       'order', gen_random_uuid(), 1, gen_random_uuid(), 'matched', gen_random_uuid(), 1000, 'BDT', 5, gen_random_uuid())$q$);

-- INV-R-2: payout of -100000 explained by captures 103000 + fees -3000 = 100000.
SELECT pg_temp.expect_fail('INV-R-2 decomposition row must balance',
  $q$INSERT INTO payout_decompositions (tenant_id, run_id, run_created_at, payout_id, provider_account_id, payout_amount_minor,
       currency, components_sum_minor, residual_minor, status)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
       gen_random_uuid(), gen_random_uuid(), -100000, 'BDT', 99000, 0, 'awaiting_deposit')$q$);
SELECT pg_temp.expect_fail('INV-R-2 components must sum to the declared total',
  $q$WITH d AS (INSERT INTO payout_decompositions (tenant_id, run_id, run_created_at, payout_id, provider_account_id,
                  payout_amount_minor, currency, components_sum_minor, residual_minor, status)
                VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
                  '00000000-0000-7000-8000-0000000000b9', gen_random_uuid(), -100000, 'BDT', 100000, 0, 'awaiting_deposit')
                RETURNING 1)
     INSERT INTO payout_components VALUES
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
        '00000000-0000-7000-8000-0000000000b9', 'capture', 103000, 2),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
        '00000000-0000-7000-8000-0000000000b9', 'fee', -2000, 2)$q$);

BEGIN;
INSERT INTO payout_decompositions (tenant_id, run_id, run_created_at, payout_id, provider_account_id, payout_amount_minor,
  currency, components_sum_minor, residual_minor, status)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
        '00000000-0000-7000-8000-0000000000ba', gen_random_uuid(), -100000, 'BDT', 100000, 0, 'awaiting_deposit');
INSERT INTO payout_components VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
   '00000000-0000-7000-8000-0000000000ba', 'capture', 103000, 2),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000071', '2026-12-19 00:00+00',
   '00000000-0000-7000-8000-0000000000ba', 'fee', -3000, 2);
COMMIT;
SELECT pg_temp.expect_eq('balanced decomposition commits', (SELECT count(*) FROM payout_decompositions WHERE residual_minor = 0), 1);

SELECT pg_temp.expect_fail('directives are idempotent per resolution',
  $q$INSERT INTO manual_directives (tenant_id, scope_id, kind, subjects, justification, author, resolution_id) VALUES
     ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000051', 'force_match', '[{"id":"a"},{"id":"b"}]',
      'confirmed by finance lead', 'u1', '00000000-0000-7000-8000-0000000000cc'),
     ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000051', 'force_match', '[{"id":"a"},{"id":"b"}]',
      'confirmed by finance lead', 'u1', '00000000-0000-7000-8000-0000000000cc')$q$);

-- Migration 0002: input snapshots, result partitions on demand, the worker's queue access.
INSERT INTO input_snapshots (tenant_id, import_id, merchant_id, account_id, source_kind, commit_seq, snapshot_hash,
                             snapshot_uri, committed_at) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000001a1', '00000000-0000-7000-8000-0000000000a1',
   '00000000-0000-7000-8000-0000000000d1', 'orders', 41, decode(repeat('ab', 32), 'hex'), 'snapshots/a/ab', now());
SELECT pg_temp.expect_fail('a commit sequence number is used once (ingestion''s order is global)',
  $q$INSERT INTO input_snapshots (tenant_id, import_id, merchant_id, account_id, source_kind, commit_seq, snapshot_hash,
                                  snapshot_uri, committed_at) VALUES
     ('00000000-0000-7000-8000-00000000000b', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'orders', 41,
      decode(repeat('cd', 32), 'hex'), 'snapshots/b/cd', now())$q$);

SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('another tenant cannot see an input snapshot', (SELECT count(*) FROM input_snapshots), 0);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_eq('the owner tenant sees its input snapshot', (SELECT count(*) FROM input_snapshots), 1);
SELECT pg_temp.expect_fail('the runtime role cannot rewrite an input snapshot',
  $q$UPDATE input_snapshots SET commit_seq = 42$q$);
SELECT pg_temp.expect_eq('result partitions for the current month are created on demand',
  (ensure_result_partitions(current_date) >= 0)::int, 1);
SELECT pg_temp.expect_eq('creating them twice creates nothing', ensure_result_partitions(current_date), 0);
SELECT pg_temp.expect_eq('a run that waited months in the queue still gets its partitions',
  (ensure_result_partitions((current_date - interval '3 months')::date) >= 0)::int, 1);
SELECT pg_temp.expect_fail('result partitions are not created beyond the retention horizon',
  $q$SELECT ensure_result_partitions((current_date - interval '25 months')::date)$q$);
SELECT pg_temp.expect_fail('result partitions are not created far ahead',
  $q$SELECT ensure_result_partitions((current_date + interval '3 months')::date)$q$);
SELECT pg_temp.expect_fail('the runtime role cannot run DDL itself', $q$CREATE TABLE forged_result (id int)$q$);
RESET app.tenant_id;
RESET ROLE;

SET ROLE svc_maintenance;
SELECT pg_temp.expect_eq('the worker role sees runs of every tenant to claim them',
  (SELECT (count(*) >= 1)::int FROM reconciliation_runs), 1);
SELECT pg_temp.expect_fail('the worker role cannot write results',
  $q$INSERT INTO run_diffs VALUES ('00000000-0000-7000-8000-00000000000a', gen_random_uuid(), gen_random_uuid(), 0, 0, 0, '[]', 'x', now())$q$);
RESET ROLE;
