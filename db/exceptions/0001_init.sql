-- exceptions service: exceptions, occurrences, resolutions, approvals, saga state.
-- Spec: docs/spec/08-database-design.md §8.7, domain rules INV-E-1..6 in 05-domain-model.md §5.7.

CREATE TABLE exceptions (
  tenant_id              uuid        NOT NULL,
  id                     uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id            uuid        NOT NULL,
  scope_id               uuid        NOT NULL,
  fingerprint            bytea       NOT NULL CHECK (octet_length(fingerprint) = 32),
  type                   text        NOT NULL CHECK (type IN ('unmatched_order', 'unmatched_capture', 'unsettled_capture',
                                                              'payout_residual', 'payout_without_deposit', 'deposit_without_payout',
                                                              'amount_variance', 'proposed_match', 'duplicate_record',
                                                              'record_revised', 'data_quality', 'fx_unexplained',
                                                              'unsettled_refund')),
  severity               text        NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  severity_rank          smallint    NOT NULL GENERATED ALWAYS AS (
                                       CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3
                                                     WHEN 'medium' THEN 2 ELSE 1 END) STORED,
  status                 text        NOT NULL DEFAULT 'open'
                                     CHECK (status IN ('open', 'assigned', 'investigating', 'snoozed', 'pending_approval',
                                                       'applying', 'resolved', 'dismissed', 'reopened')),
  amount_minor           bigint      NOT NULL,
  currency               char(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  subject_refs           jsonb       NOT NULL CHECK (jsonb_typeof(subject_refs) = 'array' AND jsonb_array_length(subject_refs) >= 1),
  first_run_id           uuid        NOT NULL,
  last_run_id            uuid        NOT NULL,
  first_seen_at          timestamptz NOT NULL,
  last_seen_at           timestamptz NOT NULL,
  occurrence_count       int         NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  assignee_user_id       uuid,
  snoozed_until          timestamptz,
  current_resolution_id  uuid,
  closed_reason          text        CHECK (closed_reason IN ('resolved_by_reconciliation', 'resolved_by_resolution', 'dismissed')),
  closed_at              timestamptz,
  opened_at              timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  version                bigint      NOT NULL DEFAULT 1,      -- optimistic concurrency for API updates
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT exception_closed_consistent CHECK (
    (status IN ('resolved', 'dismissed')) = (closed_at IS NOT NULL AND closed_reason IS NOT NULL)),
  CONSTRAINT exception_snooze_consistent CHECK ((status = 'snoozed') = (snoozed_until IS NOT NULL)),
  CONSTRAINT exception_assigned_has_user CHECK (status <> 'assigned' OR assignee_user_id IS NOT NULL)
);
-- INV-E-1: at most one non-terminal exception per fingerprint (the upsert target for finding sync).
CREATE UNIQUE INDEX exceptions_one_open_per_fingerprint
  ON exceptions (tenant_id, scope_id, fingerprint) WHERE status NOT IN ('resolved', 'dismissed');
-- Work queue ordering: keyset pagination by (severity_rank DESC, opened_at, id).
CREATE INDEX exceptions_queue ON exceptions (tenant_id, merchant_id, status, severity_rank DESC, opened_at, id)
  WHERE status NOT IN ('resolved', 'dismissed');
CREATE INDEX exceptions_by_assignee ON exceptions (tenant_id, assignee_user_id, status) WHERE assignee_user_id IS NOT NULL;
CREATE INDEX exceptions_snooze_due  ON exceptions (snoozed_until) WHERE status = 'snoozed';
CREATE INDEX exceptions_subjects    ON exceptions USING gin (subject_refs jsonb_path_ops);

CREATE TABLE exception_occurrences (
  tenant_id     uuid        NOT NULL,
  exception_id  uuid        NOT NULL,
  run_id        uuid        NOT NULL,
  amount_minor  bigint      NOT NULL,
  age_days      int         NOT NULL CHECK (age_days >= 0),
  observed_at   timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, exception_id, run_id),
  FOREIGN KEY (tenant_id, exception_id) REFERENCES exceptions (tenant_id, id)
);

CREATE TABLE exception_comments (
  tenant_id     uuid        NOT NULL,
  id            uuid        NOT NULL DEFAULT uuidv7(),
  exception_id  uuid        NOT NULL,
  author_id     uuid        NOT NULL,
  body          text        NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, exception_id) REFERENCES exceptions (tenant_id, id)
);

-- Resolutions: decision fields immutable after insert; status advances through the saga.
CREATE TABLE exception_resolutions (
  tenant_id           uuid        NOT NULL,
  id                  uuid        NOT NULL DEFAULT uuidv7(),
  exception_id        uuid        NOT NULL,
  kind                text        NOT NULL CHECK (kind IN ('confirm_proposed_match', 'manual_match', 'unmatch', 'accept_variance',
                                                           'mark_resolved_externally', 'expected_later',
                                                           'dismiss_false_positive', 'refund_customer')),
  status              text        NOT NULL CHECK (status IN ('pending_approval', 'rejected', 'applying', 'applied',
                                                             'failed', 'revoked')),
  reason_code         text        NOT NULL CHECK (reason_code ~ '^[a-z_]+$'),
  note                text,
  evidence            jsonb       NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) >= 1),
  parameters          jsonb       NOT NULL DEFAULT '{}'::jsonb,   -- e.g. records to match, refund amount (string minor units)
  proposed_by         uuid        NOT NULL,
  suggested_by        text        CHECK (suggested_by ~ '^ai:[0-9a-f-]{36}$'),
  requires_approval   boolean     NOT NULL,
  approved_by         uuid,
  approved_at         timestamptz,
  rejected_by         uuid,
  directive_id        uuid,
  provider_action_id  uuid,
  saga_deadline       timestamptz,
  failure_code        text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  version             bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, exception_id) REFERENCES exceptions (tenant_id, id),
  -- INV-E-3: four eyes
  CONSTRAINT resolution_four_eyes CHECK (approved_by IS NULL OR approved_by <> proposed_by),
  CONSTRAINT resolution_approval_present CHECK (
    NOT requires_approval OR status IN ('pending_approval', 'rejected') OR approved_by IS NOT NULL),
  -- INV-E-4: notes for risky kinds
  CONSTRAINT resolution_note_required CHECK (
    kind NOT IN ('accept_variance', 'dismiss_false_positive', 'refund_customer')
    OR (note IS NOT NULL AND length(btrim(note)) >= 10)),
  CONSTRAINT refund_always_approved CHECK (kind <> 'refund_customer' OR requires_approval)
);
CREATE INDEX resolutions_by_exception ON exception_resolutions (tenant_id, exception_id, created_at);
CREATE INDEX resolutions_saga_due     ON exception_resolutions (saga_deadline) WHERE status = 'applying';
CREATE INDEX resolutions_pending      ON exception_resolutions (tenant_id, status) WHERE status = 'pending_approval';
CREATE TRIGGER exception_resolutions_decision_immutable BEFORE UPDATE ON exception_resolutions
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('exception_id', 'kind', 'reason_code', 'note', 'evidence',
                                                      'parameters', 'proposed_by', 'suggested_by', 'requires_approval',
                                                      'created_at');

-- Append-only transition log (the resolution saga's history; also feeds audit).
CREATE TABLE resolution_transitions (
  tenant_id      uuid        NOT NULL,
  resolution_id  uuid        NOT NULL,
  seq            int         NOT NULL CHECK (seq >= 1),
  from_status    text,
  to_status      text        NOT NULL,
  actor          text        NOT NULL,
  cause          text        NOT NULL,         -- command or event that caused the transition
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, resolution_id, seq),
  FOREIGN KEY (tenant_id, resolution_id) REFERENCES exception_resolutions (tenant_id, id)
);

-- Suppressions created by dismiss_false_positive (with expiry).
CREATE TABLE fingerprint_suppressions (
  tenant_id      uuid        NOT NULL,
  scope_id       uuid        NOT NULL,
  fingerprint    bytea       NOT NULL CHECK (octet_length(fingerprint) = 32),
  resolution_id  uuid        NOT NULL,
  expires_at     timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope_id, fingerprint)
);

CALL enable_tenant_rls('exceptions');
CALL enable_tenant_rls('exception_occurrences');
CALL enable_tenant_rls('exception_comments');
CALL enable_tenant_rls('exception_resolutions');
CALL enable_tenant_rls('resolution_transitions');
CALL enable_tenant_rls('fingerprint_suppressions');

GRANT SELECT, INSERT, UPDATE ON exceptions, exception_resolutions, fingerprint_suppressions TO app_rw;
GRANT SELECT, INSERT ON exception_occurrences, exception_comments, resolution_transitions TO app_rw;
