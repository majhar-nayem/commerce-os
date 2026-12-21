INSERT INTO exceptions (tenant_id, id, merchant_id, scope_id, fingerprint, type, severity, amount_minor, currency, subject_refs,
                        first_run_id, last_run_id, first_seen_at, last_seen_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000e1', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-000000000051', sha256('fp-1'), 'unsettled_capture', 'high', 125050, 'BDT',
        '[{"kind":"provider_transaction","id":"x"}]', gen_random_uuid(), gen_random_uuid(), now(), now());

SELECT pg_temp.expect_fail('INV-E-1 second open exception for the same fingerprint',
  $q$INSERT INTO exceptions (tenant_id, merchant_id, scope_id, fingerprint, type, severity, amount_minor, currency, subject_refs,
       first_run_id, last_run_id, first_seen_at, last_seen_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000051',
       sha256('fp-1'), 'unsettled_capture', 'high', 125050, 'BDT', '[{"kind":"provider_transaction","id":"x"}]',
       gen_random_uuid(), gen_random_uuid(), now(), now())$q$);

SELECT pg_temp.expect_fail('resolved exception must record why and when',
  $q$UPDATE exceptions SET status = 'resolved' WHERE id = '00000000-0000-7000-8000-0000000000e1'$q$);

UPDATE exceptions SET status = 'resolved', closed_reason = 'resolved_by_reconciliation', closed_at = now()
WHERE id = '00000000-0000-7000-8000-0000000000e1';
INSERT INTO exceptions (tenant_id, merchant_id, scope_id, fingerprint, type, severity, amount_minor, currency, subject_refs,
                        first_run_id, last_run_id, first_seen_at, last_seen_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000051',
        sha256('fp-1'), 'unsettled_capture', 'high', 125050, 'BDT', '[{"kind":"provider_transaction","id":"x"}]',
        gen_random_uuid(), gen_random_uuid(), now(), now());
SELECT pg_temp.expect_eq('fingerprint may reopen after the previous exception closed',
  (SELECT count(*) FROM exceptions WHERE fingerprint = sha256('fp-1')), 2);

INSERT INTO exceptions (tenant_id, merchant_id, scope_id, fingerprint, type, severity, amount_minor, currency, subject_refs,
                        first_run_id, last_run_id, first_seen_at, last_seen_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000051',
        sha256('fp-refund'), 'unsettled_refund', 'high', 2000, 'BDT', '[{"kind":"order_tender","id":"t"}]',
        gen_random_uuid(), gen_random_uuid(), now(), now());
SELECT pg_temp.expect_eq('unsettled_refund is an exception type, raised on the order tender',
  (SELECT count(*) FROM exceptions WHERE type = 'unsettled_refund'), 1);

SELECT pg_temp.expect_fail('INV-E-3 proposer cannot approve their own resolution',
  $q$INSERT INTO exception_resolutions (tenant_id, exception_id, kind, status, reason_code, evidence, proposed_by,
       requires_approval, approved_by, approved_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000e1', 'manual_match', 'applying',
       'matched_manually', '[{"kind":"run","id":"r"}]', '00000000-0000-7000-8000-0000000000c1', true,
       '00000000-0000-7000-8000-0000000000c1', now())$q$);

SELECT pg_temp.expect_fail('INV-E-4 accepting a variance requires a note',
  $q$INSERT INTO exception_resolutions (tenant_id, exception_id, kind, status, reason_code, evidence, proposed_by, requires_approval)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000e1', 'accept_variance', 'applying',
       'rounding', '[{"kind":"run","id":"r"}]', '00000000-0000-7000-8000-0000000000c1', false)$q$);

SELECT pg_temp.expect_fail('refunds always require approval',
  $q$INSERT INTO exception_resolutions (tenant_id, exception_id, kind, status, reason_code, note, evidence, proposed_by, requires_approval)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000e1', 'refund_customer', 'applying',
       'duplicate_capture', 'customer was charged twice for one order', '[{"kind":"run","id":"r"}]',
       '00000000-0000-7000-8000-0000000000c1', false)$q$);

INSERT INTO exception_resolutions (tenant_id, id, exception_id, kind, status, reason_code, evidence, proposed_by, requires_approval)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', '00000000-0000-7000-8000-0000000000e1',
        'manual_match', 'pending_approval', 'matched_manually', '[{"kind":"run","id":"r"}]', '00000000-0000-7000-8000-0000000000c1', true);
SELECT pg_temp.expect_fail('resolution decision fields are immutable',
  $q$UPDATE exception_resolutions SET kind = 'unmatch' WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);
SELECT pg_temp.expect_fail('approval cannot be skipped when required',
  $q$UPDATE exception_resolutions SET status = 'applying' WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);
UPDATE exception_resolutions SET status = 'applying', approved_by = '00000000-0000-7000-8000-0000000000c2', approved_at = now()
WHERE id = '00000000-0000-7000-8000-0000000000f1';
SELECT pg_temp.expect_eq('approval by a second person advances the saga',
  (SELECT count(*) FROM exception_resolutions WHERE status = 'applying'), 1);

-- 0002: saga S2 bookkeeping.
SELECT pg_temp.expect_fail('a directive is recorded with the time recon created it',
  $q$UPDATE exception_resolutions SET directive_id = gen_random_uuid() WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);
UPDATE exception_resolutions SET directive_id = '00000000-0000-7000-8000-0000000000d1', directive_recorded_at = now()
WHERE id = '00000000-0000-7000-8000-0000000000f1';
SELECT pg_temp.expect_fail('a recorded directive cannot be swapped for another',
  $q$UPDATE exception_resolutions SET directive_id = gen_random_uuid() WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);
SELECT pg_temp.expect_fail('a failed saga names its failure',
  $q$UPDATE exception_resolutions SET status = 'failed' WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);
UPDATE exception_resolutions SET status = 'failed', failure_code = 'deadline_passed',
       revoke_directive_id = '00000000-0000-7000-8000-0000000000d2', compensated_at = now()
WHERE id = '00000000-0000-7000-8000-0000000000f1';
SELECT pg_temp.expect_fail('a compensation records one revocation, once',
  $q$UPDATE exception_resolutions SET revoke_directive_id = gen_random_uuid() WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);
SELECT pg_temp.expect_fail('a revocation needs a directive to revoke',
  $q$INSERT INTO exception_resolutions (tenant_id, exception_id, kind, status, reason_code, evidence, proposed_by,
       requires_approval, revoke_directive_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000e1', 'manual_match', 'pending_approval',
       'matched_manually', '[{"kind":"run","id":"r"}]', '00000000-0000-7000-8000-0000000000c1', true, gen_random_uuid())$q$);

INSERT INTO scope_syncs (tenant_id, scope_id, merchant_id, last_run_id, last_completed_at, last_as_of, findings_hash, findings_count)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-0000000000a1',
        gen_random_uuid(), now(), now(), sha256('findings'), 0);
SELECT pg_temp.expect_fail('one sync watermark per scope',
  $q$INSERT INTO scope_syncs (tenant_id, scope_id, merchant_id, last_run_id, last_completed_at, last_as_of, findings_hash, findings_count)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-0000000000a1',
       gen_random_uuid(), now(), now(), sha256('findings'), 0)$q$);
SELECT pg_temp.expect_fail('the engine finding kind is a code, not free text',
  $q$UPDATE exceptions SET finding_kind = 'Unmatched Order!' WHERE fingerprint = sha256('fp-refund')$q$);
INSERT INTO exception_resolutions (tenant_id, id, exception_id, kind, status, reason_code, evidence, proposed_by, requires_approval)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f2', '00000000-0000-7000-8000-0000000000e1',
        'manual_match', 'pending_approval', 'matched_manually', '[{"kind":"run","id":"r"}]', '00000000-0000-7000-8000-0000000000c1', true);
UPDATE exception_resolutions SET status = 'revoked' WHERE id = '00000000-0000-7000-8000-0000000000f2';
SELECT pg_temp.expect_eq('an unapproved proposal is revoked when its problem goes away',
  (SELECT count(*) FROM exception_resolutions WHERE id = '00000000-0000-7000-8000-0000000000f2' AND status = 'revoked'), 1);
