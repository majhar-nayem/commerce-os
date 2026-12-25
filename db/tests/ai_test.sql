SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';

-- Fixtures: one running investigation (f1) with a tool call that returned something and one that failed.
CREATE FUNCTION pg_temp.new_investigation(id text, exception text, st text DEFAULT 'running', idem text DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO investigations (tenant_id, id, merchant_id, exception_id, requested_by, model, prompt_version, status,
      started_at, lease_until, cost_limit_micro_usd, idempotency_key)
  VALUES ('00000000-0000-7000-8000-00000000000a', ('00000000-0000-7000-8000-0000000000' || id)::uuid,
      '00000000-0000-7000-8000-0000000000a1', ('00000000-0000-7000-8000-0000000000' || exception)::uuid,
      '00000000-0000-7000-8000-0000000000c1', 'fake', 'v', st,
      CASE WHEN st = 'running' THEN now() END, CASE WHEN st = 'running' THEN now() + interval '1 minute' END, 1000, idem)
$$;
SELECT pg_temp.new_investigation('f1', 'e1');
INSERT INTO investigation_tool_calls (tenant_id, investigation_id, seq, tool, arguments, authorized, result_ref, result_hash, duration_ms, error_code) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 1, 'get_exception', '{}', true, 'x', sha256('r'), 1, NULL),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 2, 'get_order', '{}', true, NULL, NULL, 1, 'not_found');

-- ---------------------------------------------------------------- the evidence chain (INV-AI-1, INV-AI-2)
SELECT pg_temp.expect_fail('a tool call without a result says why',
  $q$INSERT INTO investigation_tool_calls (tenant_id, investigation_id, seq, tool, arguments, authorized, duration_ms)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 3, 'get_order', '{}', true, 1)$q$);
SELECT pg_temp.expect_fail('INV-AI-2 an unauthorised call reads nothing',
  $q$INSERT INTO investigation_tool_calls (tenant_id, investigation_id, seq, tool, arguments, authorized, result_hash, duration_ms)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 3, 'get_order', '{}', false, sha256('r'), 1)$q$);
SELECT pg_temp.expect_fail('INV-AI-1 a citation names a recorded tool call',
  $q$INSERT INTO investigation_citations (tenant_id, investigation_id, claim_id, tool_seq, evidence_kind, evidence_id, field, cited_value, verified)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 'c1', 9, 'order', 'o', 'total', '1 BDT', true)$q$);
SELECT pg_temp.expect_fail('INV-AI-1 a call that returned nothing proves nothing',
  $q$INSERT INTO investigation_citations (tenant_id, investigation_id, claim_id, tool_seq, evidence_kind, evidence_id, field, cited_value, verified)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 'c1', 2, 'order', 'o', 'total', '1 BDT', true)$q$);
SELECT pg_temp.expect_fail('INV-AI-1 an answer without citations cannot claim they verified',
  $q$UPDATE investigations SET status = 'completed', completed_at = now(), answer = '{}', verification = 'all_citations_verified'
      WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);
SELECT pg_temp.expect_fail('a completed investigation says how it was verified',
  $q$UPDATE investigations SET status = 'completed', completed_at = now(), answer = '{}' WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);

INSERT INTO investigation_citations (tenant_id, investigation_id, claim_id, tool_seq, evidence_kind, evidence_id, field, cited_value, verified)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 'c1', 1, 'exception', 'e', 'amount', '1 BDT', true);
SELECT pg_temp.expect_fail('an answer with citations cannot say it has none',
  $q$UPDATE investigations SET status = 'completed', completed_at = now(), answer = '{}', verification = 'no_claims'
      WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);

SELECT pg_temp.new_investigation('f2', 'e2');
INSERT INTO investigation_tool_calls (tenant_id, investigation_id, seq, tool, arguments, authorized, result_hash, duration_ms)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f2', 1, 'get_exception', '{}', true, sha256('r'), 1);
INSERT INTO investigation_citations (tenant_id, investigation_id, claim_id, tool_seq, evidence_kind, evidence_id, field, cited_value, verified)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f2', 'c1', 1, 'exception', 'e', 'amount', 'withheld', false);
SELECT pg_temp.expect_fail('INV-AI-1 one unverified citation keeps the answer from completing',
  $q$UPDATE investigations SET status = 'completed', completed_at = now(), answer = '{}', verification = 'all_citations_verified'
      WHERE id = '00000000-0000-7000-8000-0000000000f2'$q$);
SELECT pg_temp.expect_fail('INV-AI-1 a withheld answer is not stored',
  $q$UPDATE investigations SET status = 'refused', completed_at = now(), answer = '{}', verification = 'citations_failed', failure_code = 'x'
      WHERE id = '00000000-0000-7000-8000-0000000000f2'$q$);
SELECT pg_temp.expect_fail('a refusal says why',
  $q$UPDATE investigations SET status = 'refused', completed_at = now(), verification = 'citations_failed'
      WHERE id = '00000000-0000-7000-8000-0000000000f2'$q$);
UPDATE investigations SET status = 'refused', completed_at = now(), verification = 'citations_failed', failure_code = 'claim_not_in_evidence'
 WHERE id = '00000000-0000-7000-8000-0000000000f2';
SELECT pg_temp.expect_fail('nothing is added to finished work',
  $q$INSERT INTO investigation_tool_calls (tenant_id, investigation_id, seq, tool, arguments, authorized, result_hash, duration_ms)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f2', 2, 'get_order', '{}', true, sha256('r'), 1)$q$);

-- ---------------------------------------------------------------------- suggestions (INV-AI-3)
SELECT pg_temp.expect_fail('INV-AI-3 no suggestion moves money',
  $q$INSERT INTO suggested_actions (tenant_id, investigation_id, resolution_kind, parameters, rationale)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 'refund_customer', '{}', 'r')$q$);
SELECT pg_temp.expect_fail('INV-AI-3 a suggestion starts inert',
  $q$INSERT INTO suggested_actions (tenant_id, investigation_id, resolution_kind, parameters, rationale, status, accepted_by, resolution_id, decided_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f1', 'manual_match', '{}', 'r', 'accepted',
       gen_random_uuid(), gen_random_uuid(), now())$q$);
INSERT INTO suggested_actions (tenant_id, id, investigation_id, position, resolution_kind, parameters, rationale) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000501', '00000000-0000-7000-8000-0000000000f1', 1, 'manual_match', '{}', 'r'),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000502', '00000000-0000-7000-8000-0000000000f1', 2, 'manual_match', '{}', 'r');
SELECT pg_temp.expect_fail('INV-AI-1 suggestions do not outlive a withheld answer',
  $q$UPDATE investigations SET status = 'refused', completed_at = now(), verification = 'citations_failed', failure_code = 'x'
      WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);
SELECT pg_temp.expect_fail('INV-AI-1 no suggestion joins finished work',
  $q$INSERT INTO suggested_actions (tenant_id, investigation_id, resolution_kind, parameters, rationale)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f2', 'manual_match', '{}', 'withheld text')$q$);
SELECT pg_temp.expect_fail('INV-AI-3 accepting needs a person and a resolution',
  $q$UPDATE suggested_actions SET status = 'accepted', decided_at = now() WHERE id = '00000000-0000-7000-8000-000000000501'$q$);
SELECT pg_temp.expect_fail('a suggestion does not change after it was made',
  $q$UPDATE suggested_actions SET rationale = 'other', status = 'discarded', discarded_by = gen_random_uuid(), decided_at = now()
      WHERE id = '00000000-0000-7000-8000-000000000501'$q$);
UPDATE suggested_actions SET status = 'discarded', discarded_by = '00000000-0000-7000-8000-0000000000c1', decided_at = now()
 WHERE id = '00000000-0000-7000-8000-000000000501';
SELECT pg_temp.expect_fail('who discarded a suggestion does not change',
  $q$UPDATE suggested_actions SET discarded_by = gen_random_uuid() WHERE id = '00000000-0000-7000-8000-000000000501'$q$);
UPDATE suggested_actions SET status = 'accepted', accepted_by = '00000000-0000-7000-8000-0000000000c2',
       resolution_id = '00000000-0000-7000-8000-000000000601', decided_at = now() WHERE id = '00000000-0000-7000-8000-000000000501';
SELECT pg_temp.expect_fail('an accepted suggestion stays accepted',
  $q$UPDATE suggested_actions SET status = 'discarded', discarded_by = gen_random_uuid(), accepted_by = NULL, resolution_id = NULL
      WHERE id = '00000000-0000-7000-8000-000000000501'$q$);
SELECT pg_temp.expect_fail('one resolution accepts one suggestion',
  $q$UPDATE suggested_actions SET status = 'accepted', accepted_by = '00000000-0000-7000-8000-0000000000c2',
       resolution_id = '00000000-0000-7000-8000-000000000601', decided_at = now() WHERE id = '00000000-0000-7000-8000-000000000502'$q$);

UPDATE investigations SET status = 'completed', completed_at = now(), answer = '{}', verification = 'all_citations_verified', cost_micro_usd = 5
 WHERE id = '00000000-0000-7000-8000-0000000000f1';
SELECT pg_temp.expect_fail('a finished investigation does not change',
  $q$UPDATE investigations SET answer = '{"summary": "other"}' WHERE id = '00000000-0000-7000-8000-0000000000f1'$q$);

-- ------------------------------------------------------------------------------- the life of the work
SELECT pg_temp.new_investigation('f3', 'e3', 'queued', 'key-0001');
SELECT pg_temp.expect_fail('an exception has one investigation under way', $q$SELECT pg_temp.new_investigation('f4', 'e3')$q$);
SELECT pg_temp.expect_fail('an idempotency key is used once', $q$SELECT pg_temp.new_investigation('f4', 'e4', 'queued', 'key-0001')$q$);
SELECT pg_temp.expect_fail('an investigation does not start finished',
  $q$INSERT INTO investigations (tenant_id, merchant_id, exception_id, requested_by, model, prompt_version, status, failure_code, completed_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'fake', 'v', 'failed', 'x', now())$q$);
SELECT pg_temp.expect_fail('running work has a lease',
  $q$UPDATE investigations SET status = 'running' WHERE id = '00000000-0000-7000-8000-0000000000f3'$q$);
SELECT pg_temp.expect_fail('work that did not run has no answer',
  $q$UPDATE investigations SET status = 'completed', completed_at = now(), answer = '{}', verification = 'no_claims'
      WHERE id = '00000000-0000-7000-8000-0000000000f3'$q$);
UPDATE investigations SET status = 'running', started_at = now(), lease_until = now(), cost_micro_usd = 7
 WHERE id = '00000000-0000-7000-8000-0000000000f3';
SELECT pg_temp.expect_fail('work never starts a second time',
  $q$UPDATE investigations SET status = 'queued' WHERE id = '00000000-0000-7000-8000-0000000000f3'$q$);
SELECT pg_temp.expect_fail('recorded cost never shrinks',
  $q$UPDATE investigations SET cost_micro_usd = 6 WHERE id = '00000000-0000-7000-8000-0000000000f3'$q$);
SELECT pg_temp.expect_fail('what was asked for does not change',
  $q$UPDATE investigations SET merchant_id = gen_random_uuid() WHERE id = '00000000-0000-7000-8000-0000000000f3'$q$);

INSERT INTO investigations (tenant_id, id, merchant_id, kind, ticket_id, requested_by, model, prompt_version, status, started_at, lease_until)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f5', '00000000-0000-7000-8000-0000000000a1', 'support_draft',
        gen_random_uuid(), '00000000-0000-7000-8000-0000000000c1', 'fake', 'v', 'running', now(), now());
SELECT pg_temp.expect_fail('S8 the text of a support draft is not stored',
  $q$UPDATE investigations SET status = 'completed', completed_at = now(), answer = '{"body": "Hello"}', verification = 'no_claims'
      WHERE id = '00000000-0000-7000-8000-0000000000f5'$q$);
SELECT pg_temp.expect_fail('S8 nor the text of a suggestion',
  $q$INSERT INTO suggested_actions (tenant_id, investigation_id, resolution_kind, parameters, rationale)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000f5', 'manual_match', '{}', 'Hello')$q$);
UPDATE investigations SET status = 'completed', completed_at = now(), verification = 'no_claims' WHERE id = '00000000-0000-7000-8000-0000000000f5';

-- --------------------------------------------------------------------------------------------- access
SELECT pg_temp.expect_eq('AI is off until somebody turns it on', (SELECT count(*) FROM tenant_ai_settings), 0);
INSERT INTO tenant_ai_settings (tenant_id, daily_cost_limit_micro_usd, updated_by)
VALUES ('00000000-0000-7000-8000-00000000000a', 0, '00000000-0000-7000-8000-0000000000c1');
SELECT pg_temp.expect_eq('a new settings row is off', (SELECT count(*) FROM tenant_ai_settings WHERE enabled), 0);

SET ROLE app_rw;
SELECT pg_temp.expect_fail('a tool call is never rewritten', $q$UPDATE investigation_tool_calls SET result_ref = 'y'$q$);
SELECT pg_temp.expect_fail('a citation is never deleted', $q$DELETE FROM investigation_citations$q$);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('another tenant sees no investigation', (SELECT count(*) FROM investigations), 0);
SELECT pg_temp.expect_eq('another tenant sees no settings', (SELECT count(*) FROM tenant_ai_settings), 0);
RESET ROLE;
SET ROLE svc_maintenance;
SELECT pg_temp.expect_fail('the listing of due work cannot read tool calls', $q$SELECT count(*) FROM investigation_tool_calls$q$);
SELECT pg_temp.expect_fail('the listing of due work cannot read answers', $q$SELECT answer FROM investigations$q$);
SELECT pg_temp.expect_fail('the listing of due work cannot change it', $q$UPDATE investigations SET status = 'failed'$q$);
RESET ROLE;
RESET app.tenant_id;
