-- ai service: investigations, tool calls, citations, suggested actions.  Spec: docs/spec/08-database-design.md §8.9
-- The AI service never stores raw provider records; tool results are referenced, not copied,
-- except for the specific cited values needed to re-verify citations.

CREATE TABLE investigations (
  tenant_id          uuid        NOT NULL,
  id                 uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id        uuid        NOT NULL,
  exception_id       uuid        NOT NULL,
  requested_by       uuid        NOT NULL,
  status             text        NOT NULL DEFAULT 'queued'
                                 CHECK (status IN ('queued', 'running', 'completed', 'failed', 'refused')),
  model              text        NOT NULL,
  prompt_version     text        NOT NULL,
  answer             jsonb,                       -- structured output (schema-validated)
  verification       text        CHECK (verification IN ('all_citations_verified', 'citations_failed', 'no_claims')),
  input_tokens       int         CHECK (input_tokens >= 0),
  output_tokens      int         CHECK (output_tokens >= 0),
  cost_micro_usd     bigint      CHECK (cost_micro_usd >= 0),
  latency_ms         int         CHECK (latency_ms >= 0),
  failure_code       text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz,
  PRIMARY KEY (tenant_id, id),
  -- INV-AI-1: a completed answer is shown only if every citation verified
  CONSTRAINT completed_is_verified CHECK (status <> 'completed' OR verification IN ('all_citations_verified', 'no_claims'))
);
CREATE INDEX investigations_by_exception ON investigations (tenant_id, exception_id, created_at DESC);
CREATE INDEX investigations_cost_daily   ON investigations (tenant_id, created_at) INCLUDE (cost_micro_usd);

CREATE TABLE investigation_tool_calls (
  tenant_id         uuid        NOT NULL,
  investigation_id  uuid        NOT NULL,
  seq               int         NOT NULL CHECK (seq >= 1),
  tool              text        NOT NULL CHECK (tool ~ '^[a-z_]+$'),
  arguments         jsonb       NOT NULL,
  authorized        boolean     NOT NULL,          -- authorisation decision taken as the requesting user
  result_ref        text,                          -- pointer to the evidence (record ref, run ID), not a copy
  duration_ms       int         NOT NULL CHECK (duration_ms >= 0),
  error_code        text,
  PRIMARY KEY (tenant_id, investigation_id, seq),
  FOREIGN KEY (tenant_id, investigation_id) REFERENCES investigations (tenant_id, id)
);

CREATE TABLE investigation_citations (
  tenant_id         uuid        NOT NULL,
  investigation_id  uuid        NOT NULL,
  claim_id          text        NOT NULL,
  evidence_kind     text        NOT NULL CHECK (evidence_kind IN ('order', 'order_tender', 'provider_transaction', 'payout',
                                                                  'bank_statement_line', 'run', 'decision_trace',
                                                                  'exception', 'payout_decomposition')),
  evidence_id       text        NOT NULL,
  field             text        NOT NULL,
  cited_value       text        NOT NULL,
  verified          boolean     NOT NULL,
  verified_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, investigation_id, claim_id, evidence_kind, evidence_id, field),
  FOREIGN KEY (tenant_id, investigation_id) REFERENCES investigations (tenant_id, id)
);

CREATE TABLE suggested_actions (
  tenant_id         uuid        NOT NULL,
  id                uuid        NOT NULL DEFAULT uuidv7(),
  investigation_id  uuid        NOT NULL,
  resolution_kind   text        NOT NULL,
  parameters        jsonb       NOT NULL,
  rationale         text        NOT NULL,
  status            text        NOT NULL DEFAULT 'inert' CHECK (status IN ('inert', 'accepted', 'discarded')),
  accepted_by       uuid,
  resolution_id     uuid,                        -- set when a human turns it into a real proposal
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, investigation_id) REFERENCES investigations (tenant_id, id),
  -- INV-AI-3: only a human acceptance links a suggestion to a resolution
  CONSTRAINT accepted_by_human CHECK ((status = 'accepted') = (accepted_by IS NOT NULL AND resolution_id IS NOT NULL))
);

CALL enable_tenant_rls('investigations');
CALL enable_tenant_rls('investigation_tool_calls');
CALL enable_tenant_rls('investigation_citations');
CALL enable_tenant_rls('suggested_actions');

GRANT SELECT, INSERT, UPDATE ON investigations, suggested_actions TO app_rw;
GRANT SELECT, INSERT ON investigation_tool_calls, investigation_citations TO app_rw;
