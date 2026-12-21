-- exceptions service runtime additions. Spec: Part 08 §8.7, WF-11 (finding sync), WF-13 (saga S2).
--   * scope_syncs: the last live run synced per scope, so an older run can never undo a newer one;
--   * the finding's engine kind and reason on each exception (the evidence panel's "why");
--   * saga bookkeeping on resolutions: directive recording with retries, and its compensation;
--   * the saga sweeper's read-only, cross-tenant view of due resolutions.

-- ---------------------------------------------------------------------------
-- Finding sync watermark (WF-11 "an older run's RunCompleted delivered after a newer one → ignored").
-- Live runs of a scope chain through recon's head compare-and-set, so their completion times are
-- ordered; (completed_at, run_id) is the total order the sync compares against.
-- ---------------------------------------------------------------------------
CREATE TABLE scope_syncs (
  tenant_id          uuid        NOT NULL,
  scope_id           uuid        NOT NULL,
  merchant_id        uuid        NOT NULL,
  last_run_id        uuid        NOT NULL,
  last_completed_at  timestamptz NOT NULL,
  last_as_of         timestamptz NOT NULL,
  findings_hash      bytea       NOT NULL CHECK (octet_length(findings_hash) = 32),
  findings_count     int         NOT NULL CHECK (findings_count >= 0),
  synced_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope_id)
);
CALL enable_tenant_rls('scope_syncs');
GRANT SELECT, INSERT, UPDATE ON scope_syncs TO app_rw;

-- ---------------------------------------------------------------------------
-- What the engine said: its finding kind (e.g. unmatched_provider_transaction, mapped to the
-- exception type) and the decision trace's reason code. Both change with each occurrence.
-- ---------------------------------------------------------------------------
ALTER TABLE exceptions
  ADD COLUMN finding_kind   text CHECK (finding_kind ~ '^[a-z_]{1,64}$'),
  ADD COLUMN finding_reason text CHECK (finding_reason ~ '^[a-z_]{1,64}$'),
  ADD COLUMN last_age_days  int  NOT NULL DEFAULT 0 CHECK (last_age_days >= 0);

-- ---------------------------------------------------------------------------
-- Saga S2 bookkeeping. A resolution enters `applying` in the transaction that approves it; the
-- directive is recorded in recon after commit, retried with backoff until recon answers (the call is
-- idempotent per resolution there). The directive's creation time decides which runs reflect it:
-- recon applies the directives created at or before a run's as_of.
-- ---------------------------------------------------------------------------
ALTER TABLE exception_resolutions
  ADD COLUMN directive_recorded_at timestamptz,
  ADD COLUMN apply_attempts        int         NOT NULL DEFAULT 0 CHECK (apply_attempts >= 0),
  ADD COLUMN next_attempt_at       timestamptz,
  ADD COLUMN revoke_directive_id   uuid,
  ADD COLUMN compensated_at        timestamptz,
  ADD CONSTRAINT resolution_directive_consistent
    CHECK ((directive_id IS NULL) = (directive_recorded_at IS NULL)),
  ADD CONSTRAINT resolution_revoke_needs_directive
    CHECK (revoke_directive_id IS NULL OR directive_id IS NOT NULL),
  ADD CONSTRAINT resolution_failure_explained
    CHECK (status <> 'failed' OR failure_code IS NOT NULL),
  -- A proposal still awaiting approval is revoked when its problem goes away (WF-11 E1): it was
  -- never approved, and never applied, so revoked joins the statuses that need no approver.
  DROP CONSTRAINT resolution_approval_present,
  ADD CONSTRAINT resolution_approval_present CHECK (
    NOT requires_approval OR status IN ('pending_approval', 'rejected', 'revoked') OR approved_by IS NOT NULL);
-- Once recorded, a directive and its revocation never change: compensation appends, it never edits.
CREATE TRIGGER exception_resolutions_directive_immutable BEFORE UPDATE ON exception_resolutions
  FOR EACH ROW WHEN (OLD.directive_id IS NOT NULL)
  EXECUTE FUNCTION forbid_column_updates('directive_id', 'directive_recorded_at');
CREATE TRIGGER exception_resolutions_revoke_immutable BEFORE UPDATE ON exception_resolutions
  FOR EACH ROW WHEN (OLD.revoke_directive_id IS NOT NULL)
  EXECUTE FUNCTION forbid_column_updates('revoke_directive_id');

-- Due saga work: directives still to record, and compensations (revocations) still to finish.
CREATE INDEX resolutions_directive_due ON exception_resolutions (next_attempt_at)
  WHERE status = 'applying' AND directive_id IS NULL AND next_attempt_at IS NOT NULL;
CREATE INDEX resolutions_revoke_due ON exception_resolutions (next_attempt_at)
  WHERE status = 'failed' AND directive_id IS NOT NULL AND revoke_directive_id IS NULL;

-- The sweeper lists due resolutions across tenants as svc_maintenance (BYPASSRLS) and nothing more:
-- each one is then handled in its own tenant transaction as app_rw.
GRANT SELECT ON exception_resolutions TO svc_maintenance;

-- Hot paths of the runtime (reviewed 2026-12-21):
-- finding sync joins closed exceptions by fingerprint (reopen, suppression), newest first;
CREATE INDEX exceptions_closed_by_fingerprint ON exceptions (tenant_id, scope_id, fingerprint, closed_at DESC, id DESC)
  WHERE status IN ('resolved', 'dismissed');
-- the work queue pages most severe first, then oldest, as one ascending row comparison, so a page
-- costs the same at any depth. The order is a stored column, not an expression: under RLS only
-- leakproof operators reach an index condition, and smallint negation is not one (a filter on
-- -severity_rank walked every earlier page);
ALTER TABLE exceptions
  ADD COLUMN queue_rank smallint NOT NULL GENERATED ALWAYS AS (
    CASE severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END) STORED;
CREATE INDEX exceptions_queue_keyset ON exceptions (tenant_id, merchant_id, queue_rank, opened_at, id)
  WHERE status NOT IN ('resolved', 'dismissed');
-- an exception's evidence panel reads its comments.
CREATE INDEX exception_comments_by_exception ON exception_comments (tenant_id, exception_id, created_at, id);

-- ---------------------------------------------------------------------------
-- Which records each exception is about, one row per (scope, record): a proposal checks that every
-- record it names belongs to its scope by primary-key probes. The GIN index on subject_refs cannot
-- serve that under RLS (jsonb containment is not leakproof), which left a scan of the whole scope.
-- Kept by triggers on exceptions, so every writer keeps it; rows are never removed, as a record
-- stays a subject of the exception (closed or not) it was one of.
-- ---------------------------------------------------------------------------
CREATE TABLE exception_subjects (
  tenant_id     uuid NOT NULL,
  scope_id      uuid NOT NULL,
  record_id     text NOT NULL CHECK (length(record_id) BETWEEN 1 AND 200),
  exception_id  uuid NOT NULL,
  PRIMARY KEY (tenant_id, scope_id, record_id, exception_id)
);
CALL enable_tenant_rls('exception_subjects');
GRANT SELECT, INSERT ON exception_subjects TO app_rw;

CREATE FUNCTION exception_subjects_index() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO exception_subjects (tenant_id, scope_id, record_id, exception_id)
    SELECT n.tenant_id, n.scope_id, r.ref ->> 'id', n.id
      FROM new_rows n CROSS JOIN LATERAL jsonb_array_elements(n.subject_refs) AS r (ref)
     WHERE r.ref ->> 'id' IS NOT NULL
    ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO exception_subjects (tenant_id, scope_id, record_id, exception_id)
    SELECT n.tenant_id, n.scope_id, r.ref ->> 'id', n.id
      FROM new_rows n JOIN old_rows o ON o.id = n.id AND o.subject_refs IS DISTINCT FROM n.subject_refs
           CROSS JOIN LATERAL jsonb_array_elements(n.subject_refs) AS r (ref)
     WHERE r.ref ->> 'id' IS NOT NULL
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER exceptions_subjects_on_insert AFTER INSERT ON exceptions
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION exception_subjects_index();
CREATE TRIGGER exceptions_subjects_on_update AFTER UPDATE ON exceptions
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION exception_subjects_index();
