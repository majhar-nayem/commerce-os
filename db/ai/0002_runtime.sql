-- ai service runtime additions. Spec: Part 08 §8.9, WF-16, WF-39, INV-AI-1..3.
--   * tenant_ai_settings: AI is off until an admin turns it on, and has a daily cost limit;
--   * one ledger for both kinds of work: an investigation of an exception, and help with a support ticket;
--   * the evidence chain: a citation names the tool call it came from, and that call must have succeeded;
--   * status transitions, so a finished answer never changes and a withheld one is never stored.

-- ---------------------------------------------------------------------------
-- Settings. No row means off.
-- ---------------------------------------------------------------------------
CREATE TABLE tenant_ai_settings (
  tenant_id                   uuid        PRIMARY KEY,
  enabled                     boolean     NOT NULL DEFAULT false,
  daily_cost_limit_micro_usd  bigint      NOT NULL CHECK (daily_cost_limit_micro_usd >= 0),
  updated_by                  uuid        NOT NULL,
  updated_at                  timestamptz NOT NULL DEFAULT now()
);
CALL enable_tenant_rls('tenant_ai_settings');
GRANT SELECT, INSERT, UPDATE ON tenant_ai_settings TO app_rw;

-- ---------------------------------------------------------------------------
-- investigations also holds support assistance. Its text is personal data, so it is returned to the
-- caller and never stored: only the ticket's ID, the cost and the citations stay (WF-39 A3, S8).
-- ---------------------------------------------------------------------------
ALTER TABLE investigations
  ALTER COLUMN exception_id DROP NOT NULL,
  ALTER COLUMN cost_micro_usd SET DEFAULT 0,
  ALTER COLUMN cost_micro_usd SET NOT NULL,
  ADD COLUMN kind                  text        NOT NULL DEFAULT 'exception'
                                   CHECK (kind IN ('exception', 'support_classify', 'support_summarise', 'support_draft')),
  ADD COLUMN ticket_id             uuid,
  ADD COLUMN idempotency_key       text        CHECK (length(idempotency_key) BETWEEN 8 AND 255),
  ADD COLUMN correlation_id        uuid,
  ADD COLUMN cost_limit_micro_usd  bigint      NOT NULL DEFAULT 0 CHECK (cost_limit_micro_usd >= 0),
  ADD COLUMN evidence_summary      jsonb       CHECK (jsonb_typeof(evidence_summary) = 'array'),
  ADD COLUMN started_at            timestamptz,
  ADD COLUMN lease_until           timestamptz,
  ADD CONSTRAINT investigation_subject CHECK (
    CASE WHEN kind = 'exception' THEN exception_id IS NOT NULL AND ticket_id IS NULL
         ELSE ticket_id IS NOT NULL AND exception_id IS NULL END),
  ADD CONSTRAINT support_text_not_stored CHECK (kind = 'exception' OR (answer IS NULL AND evidence_summary IS NULL)),
  -- INV-AI-1: an answer that was withheld is not kept anywhere, so nothing can show it later.
  ADD CONSTRAINT only_completed_has_answer CHECK (answer IS NULL OR status = 'completed'),
  ADD CONSTRAINT completed_has_answer CHECK (status <> 'completed' OR kind <> 'exception' OR answer IS NOT NULL),
  -- completed_is_verified (0001) passes when verification is NULL; this one does not.
  ADD CONSTRAINT completed_has_verification CHECK (status <> 'completed' OR verification IS NOT NULL),
  ADD CONSTRAINT refused_says_why CHECK (
    status <> 'refused' OR (verification IS NOT DISTINCT FROM 'citations_failed' AND failure_code IS NOT NULL)),
  ADD CONSTRAINT failed_says_why CHECK (status <> 'failed' OR failure_code IS NOT NULL),
  ADD CONSTRAINT failure_is_a_code CHECK (failure_code ~ '^[a-z_]{1,64}$'),
  ADD CONSTRAINT finished_has_time CHECK ((status IN ('completed', 'failed', 'refused')) = (completed_at IS NOT NULL)),
  ADD CONSTRAINT running_has_lease CHECK (status <> 'running' OR (started_at IS NOT NULL AND lease_until IS NOT NULL));

-- A repeated request finds its first answer; an exception has one investigation under way at a time.
CREATE UNIQUE INDEX investigations_idempotency ON investigations (tenant_id, requested_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX investigations_one_active ON investigations (tenant_id, exception_id)
  WHERE kind = 'exception' AND status IN ('queued', 'running');
-- The worker's listing, over every tenant.
CREATE INDEX investigations_due ON investigations (status, created_at) WHERE status IN ('queued', 'running');
-- Reserved budget counts whatever day the work was asked for.
CREATE INDEX investigations_reserved ON investigations (tenant_id) WHERE status IN ('queued', 'running');

CREATE FUNCTION investigations_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cited    bigint;
  unproven bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('queued', 'running') THEN
      RAISE EXCEPTION 'an investigation starts queued or running' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('completed', 'failed', 'refused') THEN
    RAISE EXCEPTION 'investigation % is finished and does not change', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'running' AND NEW.status = 'queued' THEN
    RAISE EXCEPTION 'investigation % already started', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'queued' AND NEW.status IN ('completed', 'refused') THEN
    RAISE EXCEPTION 'investigation % has not run', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cost_micro_usd < OLD.cost_micro_usd THEN
    RAISE EXCEPTION 'the cost of investigation % only grows', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  -- INV-AI-1: what the row says about its citations is what the citations say.
  IF NEW.status = 'completed' THEN
    SELECT count(*), count(*) FILTER (WHERE NOT verified) INTO cited, unproven
      FROM investigation_citations WHERE tenant_id = NEW.tenant_id AND investigation_id = NEW.id;
    IF unproven > 0 OR (cited = 0) IS DISTINCT FROM (NEW.verification = 'no_claims') THEN
      RAISE EXCEPTION 'investigation % has % citations, % unproven: it cannot complete as %', NEW.id, cited, unproven, NEW.verification
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- What came with a withheld or missing answer is not shown either.
  IF NEW.status IN ('refused', 'failed') AND EXISTS (
    SELECT 1 FROM suggested_actions WHERE tenant_id = NEW.tenant_id AND investigation_id = NEW.id) THEN
    RAISE EXCEPTION 'investigation % has suggestions, so it cannot end as %', NEW.id, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER investigations_guard BEFORE INSERT OR UPDATE ON investigations
  FOR EACH ROW EXECUTE FUNCTION investigations_guard();
CREATE TRIGGER investigations_immutable BEFORE UPDATE ON investigations
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('tenant_id', 'id', 'merchant_id', 'kind', 'exception_id', 'ticket_id',
    'requested_by', 'model', 'prompt_version', 'idempotency_key', 'cost_limit_micro_usd', 'created_at');

-- ---------------------------------------------------------------------------
-- Tool calls and citations: append-only, and only while the work is under way.
-- ---------------------------------------------------------------------------
ALTER TABLE investigation_tool_calls
  ADD COLUMN result_hash bytea       CHECK (octet_length(result_hash) = 32),   -- SHA-256 of the canonical result
  ADD COLUMN read_at     timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT tool_call_result CHECK ((result_hash IS NULL) = (error_code IS NOT NULL)),
  ADD CONSTRAINT tool_call_unauthorised_reads_nothing CHECK (authorized OR result_hash IS NULL),
  ADD CONSTRAINT tool_call_error_is_a_code CHECK (error_code ~ '^[a-z_]{1,64}$');

ALTER TABLE investigation_citations
  ADD COLUMN tool_seq int NOT NULL,
  ADD CONSTRAINT citation_names_its_tool_call FOREIGN KEY (tenant_id, investigation_id, tool_seq)
    REFERENCES investigation_tool_calls (tenant_id, investigation_id, seq),
  DROP CONSTRAINT investigation_citations_evidence_kind_check,
  ADD CONSTRAINT investigation_citations_evidence_kind_check CHECK (
    evidence_kind IN ('order', 'order_tender', 'provider_transaction', 'payout', 'bank_statement_line', 'run',
                      'decision_trace', 'exception', 'payout_decomposition', 'order_refund', 'order_capture',
                      'payment_intent', 'payment_capture', 'payment_refund'));

CREATE FUNCTION investigation_evidence_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  -- FOR SHARE: the work cannot finish between this check and the insert's commit.
  SELECT status INTO st FROM investigations WHERE tenant_id = NEW.tenant_id AND id = NEW.investigation_id FOR SHARE;
  IF st IS DISTINCT FROM 'running' THEN
    RAISE EXCEPTION 'investigation % is not running', NEW.investigation_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tool_calls_while_running BEFORE INSERT ON investigation_tool_calls
  FOR EACH ROW EXECUTE FUNCTION investigation_evidence_guard();
CREATE TRIGGER citations_while_running BEFORE INSERT ON investigation_citations
  FOR EACH ROW EXECUTE FUNCTION investigation_evidence_guard();

-- INV-AI-1: only a call that returned something can prove a figure.
CREATE FUNCTION citation_has_result() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.verified AND NOT EXISTS (
    SELECT 1 FROM investigation_tool_calls c
     WHERE c.tenant_id = NEW.tenant_id AND c.investigation_id = NEW.investigation_id AND c.seq = NEW.tool_seq
       AND c.authorized AND c.result_hash IS NOT NULL) THEN
    RAISE EXCEPTION 'citation % rests on a tool call without a result', NEW.claim_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER citations_have_a_result BEFORE INSERT ON investigation_citations
  FOR EACH ROW EXECUTE FUNCTION citation_has_result();

-- ---------------------------------------------------------------------------
-- Suggested actions (INV-AI-3): written inert while the investigation runs. A person proposes the
-- resolution in exceptions; the event about it, never this service, marks the suggestion accepted.
-- ---------------------------------------------------------------------------
ALTER TABLE suggested_actions
  ADD COLUMN position     smallint NOT NULL DEFAULT 1 CHECK (position BETWEEN 1 AND 10),
  ADD COLUMN discarded_by uuid,
  ADD COLUMN decided_at   timestamptz,
  -- refund_customer is missing on purpose: no suggestion of the AI moves money.
  ADD CONSTRAINT suggestion_kind CHECK (resolution_kind IN ('confirm_proposed_match', 'manual_match', 'unmatch',
    'accept_variance', 'mark_resolved_externally', 'expected_later', 'dismiss_false_positive')),
  ADD CONSTRAINT suggestion_discarded_by CHECK (status <> 'discarded' OR discarded_by IS NOT NULL),
  ADD CONSTRAINT suggestion_accepted_only CHECK (status = 'accepted' OR (accepted_by IS NULL AND resolution_id IS NULL)),
  ADD CONSTRAINT suggestion_decided CHECK ((status = 'inert') = (decided_at IS NULL)),
  ADD CONSTRAINT suggestion_position UNIQUE (tenant_id, investigation_id, position);
-- One resolution accepts one suggestion, however often its event is delivered.
CREATE UNIQUE INDEX suggested_actions_resolution ON suggested_actions (tenant_id, resolution_id)
  WHERE resolution_id IS NOT NULL;

CREATE FUNCTION suggested_actions_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'inert' THEN
      RAISE EXCEPTION 'a suggestion starts inert' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM investigations i
                    WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.investigation_id AND i.kind = 'exception') THEN
      RAISE EXCEPTION 'only the investigation of an exception makes suggestions' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.status = 'accepted' OR NEW.status <> 'accepted' AND (OLD.status, NEW.status) <> ('inert', 'discarded') THEN
    -- discarded -> accepted stays possible: somebody else did propose it, and that is a fact.
    RAISE EXCEPTION 'suggestion % is already decided', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER suggested_actions_guard BEFORE INSERT OR UPDATE ON suggested_actions
  FOR EACH ROW EXECUTE FUNCTION suggested_actions_guard();
-- Like the evidence, and only for an exception: a suggestion holds text, and support text is not stored (S8).
CREATE TRIGGER suggestions_while_running BEFORE INSERT ON suggested_actions
  FOR EACH ROW EXECUTE FUNCTION investigation_evidence_guard();
CREATE TRIGGER suggested_actions_immutable BEFORE UPDATE ON suggested_actions
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('tenant_id', 'id', 'investigation_id', 'resolution_kind', 'parameters',
    'rationale', 'position', 'created_at');

-- The worker lists due work across tenants, then does it inside one tenant as app_rw.
GRANT SELECT (tenant_id, id, status, created_at, lease_until) ON investigations TO svc_maintenance;
