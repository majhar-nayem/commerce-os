-- recon service: rule sets, scopes, runs and their results.  Spec: docs/spec/08-database-design.md §8.6
-- Results of LIVE runs are stored here, partitioned by month of run creation, and are derivable:
-- because runs are deterministic (INV-R-7), old result partitions can be dropped and regenerated
-- by replay. WHAT-IF run results live only in the object store (90-day lifecycle); only their
-- run row and diff summary are stored here.

-- ---------------------------------------------------------------------------
-- Scopes
-- ---------------------------------------------------------------------------
CREATE TABLE scopes (
  tenant_id                   uuid        NOT NULL,
  id                          uuid        NOT NULL DEFAULT uuidv7(),
  merchant_id                 uuid        NOT NULL,
  name                        text        NOT NULL,
  current_version             int         NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  head_run_id                 uuid,                         -- latest completed live run (CAS target, INV-R-8)
  head_open_items_hash        bytea       CHECK (octet_length(head_open_items_hash) = 32),
  active_rule_set_version_id  uuid,
  rerun_requested_at          timestamptz,                  -- set when inputs arrive while a run is active
  status                      text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES replica_merchants (tenant_id, id),
  UNIQUE (tenant_id, merchant_id, name)
);

CREATE TABLE scope_versions (
  tenant_id           uuid        NOT NULL,
  scope_id            uuid        NOT NULL,
  version             int         NOT NULL CHECK (version >= 1),
  member_account_ids  uuid[]      NOT NULL CHECK (cardinality(member_account_ids) >= 1),
  created_by          text        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope_id, version),
  FOREIGN KEY (tenant_id, scope_id) REFERENCES scopes (tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- Rule sets (versions immutable; INV-R-10)
-- ---------------------------------------------------------------------------
CREATE TABLE rule_sets (
  tenant_id   uuid        NOT NULL,
  id          uuid        NOT NULL DEFAULT uuidv7(),
  scope_id    uuid        NOT NULL,
  name        text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, scope_id) REFERENCES scopes (tenant_id, id),
  UNIQUE (tenant_id, scope_id, name)
);

CREATE TABLE rule_set_versions (
  tenant_id     uuid        NOT NULL,
  id            uuid        NOT NULL DEFAULT uuidv7(),
  rule_set_id   uuid        NOT NULL,
  version       int         NOT NULL CHECK (version >= 1),
  status        text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
  definition    jsonb       NOT NULL CHECK (jsonb_typeof(definition) = 'object'),   -- canonical; hashed
  version_hash  bytea       NOT NULL CHECK (octet_length(version_hash) = 32),
  created_by    text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  activated_by  text,
  activated_at  timestamptz,
  retired_at    timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, rule_set_id) REFERENCES rule_sets (tenant_id, id),
  UNIQUE (tenant_id, rule_set_id, version),
  CONSTRAINT rsv_activation_complete CHECK (status = 'draft' OR (activated_by IS NOT NULL AND activated_at IS NOT NULL))
);
CREATE UNIQUE INDEX rule_set_one_active ON rule_set_versions (tenant_id, rule_set_id) WHERE status = 'active';
CREATE TRIGGER rule_set_versions_immutable BEFORE UPDATE ON rule_set_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('definition', 'version_hash', 'version', 'rule_set_id', 'created_by');

-- Queryable projection of the rules inside a version (denormalised from `definition`, written in
-- the same transaction). The JSON definition is canonical; this table exists for listing,
-- validation queries and analytics.
CREATE TABLE matching_rules (
  tenant_id            uuid    NOT NULL,
  rule_set_version_id  uuid    NOT NULL,
  rule_key             text    NOT NULL CHECK (rule_key ~ '^[a-z0-9_]{2,64}$'),
  priority             int     NOT NULL CHECK (priority >= 0),
  kind                 text    NOT NULL CHECK (kind IN ('one_to_one', 'one_to_many', 'many_to_one', 'aggregate')),
  left_source          text    NOT NULL,
  right_source         text    NOT NULL,
  confidence_class     text    NOT NULL CHECK (confidence_class IN ('auto', 'review')),
  tolerance_abs_minor  bigint  NOT NULL DEFAULT 0 CHECK (tolerance_abs_minor >= 0),
  tolerance_bps        int     NOT NULL DEFAULT 0 CHECK (tolerance_bps BETWEEN 0 AND 10000),
  definition           jsonb   NOT NULL,
  PRIMARY KEY (tenant_id, rule_set_version_id, rule_key),
  FOREIGN KEY (tenant_id, rule_set_version_id) REFERENCES rule_set_versions (tenant_id, id),
  UNIQUE (tenant_id, rule_set_version_id, priority)
);

-- ---------------------------------------------------------------------------
-- Manual directives (append-only; D4)
-- ---------------------------------------------------------------------------
CREATE TABLE manual_directives (
  tenant_id             uuid        NOT NULL,
  id                    uuid        NOT NULL DEFAULT uuidv7(),
  scope_id              uuid        NOT NULL,
  kind                  text        NOT NULL CHECK (kind IN ('force_match', 'force_unmatch', 'accept_variance', 'exclude_record', 'revoke')),
  subjects              jsonb       NOT NULL CHECK (jsonb_typeof(subjects) = 'array'),
  justification         text        NOT NULL CHECK (length(btrim(justification)) >= 10),
  author                text        NOT NULL,
  resolution_id         uuid,                    -- idempotency for commands from the exceptions service
  revokes_directive_id  uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, scope_id) REFERENCES scopes (tenant_id, id),
  FOREIGN KEY (tenant_id, revokes_directive_id) REFERENCES manual_directives (tenant_id, id),
  CONSTRAINT directive_revoke_shape CHECK (
    (kind = 'revoke') = (revokes_directive_id IS NOT NULL)
    AND (kind = 'revoke' OR jsonb_array_length(subjects) >= 1))
);
CREATE UNIQUE INDEX directives_one_per_resolution ON manual_directives (tenant_id, resolution_id)
  WHERE resolution_id IS NOT NULL AND kind <> 'revoke';
CREATE UNIQUE INDEX directives_revoked_once ON manual_directives (tenant_id, revokes_directive_id)
  WHERE revokes_directive_id IS NOT NULL;
CREATE INDEX directives_by_scope ON manual_directives (tenant_id, scope_id, created_at);

-- ---------------------------------------------------------------------------
-- Runs (the runs table is also the work queue: claimed with FOR UPDATE SKIP LOCKED)
-- ---------------------------------------------------------------------------
CREATE SEQUENCE fencing_token_seq AS bigint;

CREATE TABLE reconciliation_runs (
  tenant_id               uuid        NOT NULL,
  id                      uuid        NOT NULL DEFAULT uuidv7(),
  scope_id                uuid        NOT NULL,
  scope_version           int         NOT NULL,
  mode                    text        NOT NULL CHECK (mode IN ('live', 'what_if')),
  status                  text        NOT NULL DEFAULT 'requested'
                                      CHECK (status IN ('requested', 'running', 'completing', 'completed',
                                                        'superseded', 'failed', 'cancelled')),
  base_run_id             uuid,
  baseline_run_id         uuid,                       -- what_if: the run it is diffed against
  rule_set_version_id     uuid        NOT NULL,
  rule_set_version_hash   bytea       NOT NULL CHECK (octet_length(rule_set_version_hash) = 32),
  directive_set_hash      bytea       NOT NULL CHECK (octet_length(directive_set_hash) = 32),
  input_snapshot_hashes   bytea[]     NOT NULL,
  input_commit_watermark  bigint      NOT NULL CHECK (input_commit_watermark >= 0),
  base_open_items_hash    bytea       CHECK (octet_length(base_open_items_hash) = 32),
  engine_version          text        NOT NULL,
  as_of                   timestamptz NOT NULL,
  fingerprint             bytea       NOT NULL CHECK (octet_length(fingerprint) = 32),
  result_hash             bytea       CHECK (octet_length(result_hash) = 32),
  open_items_hash         bytea       CHECK (octet_length(open_items_hash) = 32),
  results_uri             text,
  findings_uri            text,
  findings_hash           bytea       CHECK (octet_length(findings_hash) = 32),
  items_total             int         CHECK (items_total >= 0),
  matched_count           int         CHECK (matched_count >= 0),
  variance_count          int         CHECK (variance_count >= 0),
  proposed_count          int         CHECK (proposed_count >= 0),
  unmatched_count         int         CHECK (unmatched_count >= 0),
  duplicate_count         int         CHECK (duplicate_count >= 0),
  excluded_count          int         CHECK (excluded_count >= 0),
  partitions_total        int         CHECK (partitions_total >= 1),
  attempt                 int         NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 10),
  supersede_count         int         NOT NULL DEFAULT 0 CHECK (supersede_count BETWEEN 0 AND 3),
  lease_owner             text,
  lease_expires_at        timestamptz,
  fencing_token           bigint,
  requested_by            text        NOT NULL,
  requested_at            timestamptz NOT NULL DEFAULT now(),
  not_before              timestamptz NOT NULL DEFAULT now(),
  started_at              timestamptz,
  completed_at            timestamptz,
  failure_code            text,
  failure_detail          text,
  version                 bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, scope_id, scope_version) REFERENCES scope_versions (tenant_id, scope_id, version),
  FOREIGN KEY (tenant_id, rule_set_version_id) REFERENCES rule_set_versions (tenant_id, id),
  CONSTRAINT run_completed_has_results CHECK (
    status <> 'completed'
    OR (result_hash IS NOT NULL AND completed_at IS NOT NULL AND results_uri IS NOT NULL
        AND (mode = 'what_if' OR (open_items_hash IS NOT NULL AND findings_uri IS NOT NULL AND findings_hash IS NOT NULL)))),
  CONSTRAINT run_what_if_has_baseline CHECK (mode = 'live' OR baseline_run_id IS NOT NULL),
  CONSTRAINT run_lease_consistent CHECK (
    status NOT IN ('running', 'completing')
    OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND fencing_token IS NOT NULL)),
  CONSTRAINT run_failure_has_code CHECK (status <> 'failed' OR failure_code IS NOT NULL)
);
-- Efficiency guard: at most one active live run per scope (correctness comes from CAS + fencing).
CREATE UNIQUE INDEX runs_one_active_live_per_scope ON reconciliation_runs (tenant_id, scope_id)
  WHERE mode = 'live' AND status IN ('requested', 'running', 'completing');
CREATE INDEX runs_claimable      ON reconciliation_runs (not_before, requested_at) WHERE status = 'requested';
CREATE INDEX runs_expired_leases ON reconciliation_runs (lease_expires_at)        WHERE status IN ('running', 'completing');
CREATE INDEX runs_by_scope       ON reconciliation_runs (tenant_id, scope_id, requested_at DESC);
CREATE INDEX runs_by_fingerprint ON reconciliation_runs (tenant_id, fingerprint) WHERE status = 'completed';

-- Large runs are split into partitions (by blocking-key hash) that any worker may claim.
CREATE TABLE run_partitions (
  tenant_id         uuid        NOT NULL,
  run_id            uuid        NOT NULL,
  partition_no      int         NOT NULL CHECK (partition_no >= 0),
  status            text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  lease_owner       text,
  lease_expires_at  timestamptz,
  fencing_token     bigint,
  attempt           int         NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 10),
  result_uri        text,
  result_hash       bytea       CHECK (octet_length(result_hash) = 32),
  PRIMARY KEY (tenant_id, run_id, partition_no),
  FOREIGN KEY (tenant_id, run_id) REFERENCES reconciliation_runs (tenant_id, id),
  CONSTRAINT partition_done_has_result CHECK (status <> 'done' OR (result_uri IS NOT NULL AND result_hash IS NOT NULL))
);
CREATE INDEX run_partitions_claimable ON run_partitions (tenant_id, run_id) WHERE status = 'pending';
CREATE INDEX run_partitions_expired   ON run_partitions (lease_expires_at)   WHERE status = 'running';

CREATE TABLE open_items_snapshots (
  tenant_id     uuid        NOT NULL,
  hash          bytea       NOT NULL CHECK (octet_length(hash) = 32),
  scope_id      uuid        NOT NULL,
  run_id        uuid        NOT NULL,
  uri           text        NOT NULL,
  record_count  int         NOT NULL CHECK (record_count >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, hash)
);

CREATE TABLE run_diffs (
  tenant_id          uuid        NOT NULL,
  run_id             uuid        NOT NULL,       -- the what_if run
  baseline_run_id    uuid        NOT NULL,
  newly_matched      int         NOT NULL CHECK (newly_matched >= 0),
  newly_unmatched    int         NOT NULL CHECK (newly_unmatched >= 0),
  changed_groups     int         NOT NULL CHECK (changed_groups >= 0),
  variance_delta     jsonb       NOT NULL DEFAULT '[]'::jsonb,   -- [{currency, minor}] with minor as string
  details_uri        text        NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES reconciliation_runs (tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- Live run results (partitioned by month of run creation; immutable)
-- ---------------------------------------------------------------------------
CREATE TABLE reconciliation_items (
  tenant_id        uuid        NOT NULL,
  run_id           uuid        NOT NULL,
  run_created_at   timestamptz NOT NULL,
  record_kind      text        NOT NULL CHECK (record_kind IN ('order', 'order_tender', 'provider_transaction', 'payout',
                                                          'bank_statement_line')),
  record_id        uuid        NOT NULL,
  record_revision  int         NOT NULL CHECK (record_revision >= 1),
  account_id       uuid        NOT NULL,
  outcome          text        NOT NULL CHECK (outcome IN ('matched', 'matched_with_variance', 'proposed',
                                                           'unmatched', 'duplicate', 'excluded')),
  group_id         uuid,
  amount_minor     bigint      NOT NULL,
  currency         char(3)     NOT NULL,
  variance_minor   bigint      NOT NULL DEFAULT 0,
  age_days         int         NOT NULL DEFAULT 0 CHECK (age_days >= 0),
  rule_key         text,
  trace_id         uuid,
  PRIMARY KEY (tenant_id, run_id, record_id, run_created_at),
  CONSTRAINT item_group_presence CHECK ((outcome IN ('matched', 'matched_with_variance', 'proposed')) = (group_id IS NOT NULL)),
  CONSTRAINT item_matched_no_variance CHECK (outcome <> 'matched' OR variance_minor = 0),                 -- INV-R-4
  CONSTRAINT item_variance_recorded   CHECK (outcome <> 'matched_with_variance' OR variance_minor <> 0),
  CONSTRAINT item_trace_required      CHECK (outcome = 'excluded' OR trace_id IS NOT NULL)                -- INV-R-3
) PARTITION BY RANGE (run_created_at);
CREATE INDEX items_by_outcome ON reconciliation_items (tenant_id, run_id, outcome);
CREATE INDEX items_by_record  ON reconciliation_items (tenant_id, record_id, run_created_at DESC);

CREATE TABLE match_groups (
  tenant_id       uuid        NOT NULL,
  run_id          uuid        NOT NULL,
  run_created_at  timestamptz NOT NULL,
  id              uuid        NOT NULL,
  cardinality     text        NOT NULL CHECK (cardinality IN ('1:1', '1:N', 'N:1', 'N:M')),
  status          text        NOT NULL CHECK (status IN ('confirmed', 'proposed')),
  rule_key        text,                      -- NULL when formed by a force_match directive
  directive_id    uuid,
  variance_minor  bigint      NOT NULL DEFAULT 0,
  currency        char(3)     NOT NULL,
  member_count    int         NOT NULL CHECK (member_count >= 2),
  trace_id        uuid        NOT NULL,
  PRIMARY KEY (tenant_id, run_id, id, run_created_at),
  CONSTRAINT group_origin CHECK ((rule_key IS NULL) <> (directive_id IS NULL))
) PARTITION BY RANGE (run_created_at);

CREATE TABLE match_group_members (
  tenant_id        uuid        NOT NULL,
  run_id           uuid        NOT NULL,
  run_created_at   timestamptz NOT NULL,
  group_id         uuid        NOT NULL,
  group_status     text        NOT NULL CHECK (group_status IN ('confirmed', 'proposed')),  -- denormalised for INV-R-1
  record_kind      text        NOT NULL CHECK (record_kind IN ('order', 'order_tender', 'provider_transaction', 'payout',
                                                          'bank_statement_line')),
  record_id        uuid        NOT NULL,
  record_revision  int         NOT NULL,
  role             text        NOT NULL CHECK (role IN ('left', 'right', 'payout', 'bank')),
  amount_minor     bigint      NOT NULL,
  PRIMARY KEY (tenant_id, run_id, group_id, record_id, run_created_at)
) PARTITION BY RANGE (run_created_at);
-- INV-R-1: a record is in at most one confirmed group per run.
CREATE UNIQUE INDEX members_record_in_one_confirmed_group
  ON match_group_members (tenant_id, run_id, record_id, run_created_at) WHERE group_status = 'confirmed';

CREATE TABLE decision_traces (
  tenant_id          uuid        NOT NULL,
  run_id             uuid        NOT NULL,
  run_created_at     timestamptz NOT NULL,
  id                 uuid        NOT NULL,
  subject_record_id  uuid        NOT NULL,
  rule_key           text,
  reason_code        text        NOT NULL CHECK (reason_code ~ '^[a-z_]+$'),
  trace              jsonb       NOT NULL,
  PRIMARY KEY (tenant_id, run_id, id, run_created_at)
) PARTITION BY RANGE (run_created_at);
ALTER TABLE decision_traces ALTER COLUMN trace SET COMPRESSION lz4;

CREATE TABLE payout_decompositions (
  tenant_id             uuid        NOT NULL,
  run_id                uuid        NOT NULL,
  run_created_at        timestamptz NOT NULL,
  payout_id             uuid        NOT NULL,
  provider_account_id   uuid        NOT NULL,
  payout_amount_minor   bigint      NOT NULL CHECK (payout_amount_minor <= 0),
  currency              char(3)     NOT NULL,
  components_sum_minor  bigint      NOT NULL,
  residual_minor        bigint      NOT NULL,
  bank_line_ids         uuid[]      NOT NULL DEFAULT '{}',
  status                text        NOT NULL CHECK (status IN ('balanced', 'residual', 'awaiting_deposit')),
  PRIMARY KEY (tenant_id, run_id, payout_id, run_created_at),
  -- INV-R-2: components plus residual explain the payout exactly (sign convention M1.3/M1.4)
  CONSTRAINT decomposition_exact CHECK (components_sum_minor + residual_minor = -payout_amount_minor),
  CONSTRAINT decomposition_status CHECK ((status = 'residual') = (residual_minor <> 0)),
  CONSTRAINT decomposition_deposit CHECK (status <> 'balanced' OR cardinality(bank_line_ids) >= 1)
) PARTITION BY RANGE (run_created_at);

CREATE TABLE payout_components (
  tenant_id       uuid        NOT NULL,
  run_id          uuid        NOT NULL,
  run_created_at  timestamptz NOT NULL,
  payout_id       uuid        NOT NULL,
  component       text        NOT NULL CHECK (component IN ('capture', 'refund', 'refund_failure', 'fee', 'dispute',
                                                             'dispute_reversal', 'reserve_hold', 'reserve_release',
                                                             'payout_return', 'fx', 'adjustment', 'variance')),
  amount_minor    bigint      NOT NULL,
  record_count    int         NOT NULL CHECK (record_count >= 0),
  PRIMARY KEY (tenant_id, run_id, payout_id, component, run_created_at)
) PARTITION BY RANGE (run_created_at);

-- INV-R-2 across rows: Σ payout_components = components_sum_minor, checked at commit.
CREATE FUNCTION assert_decomposition_sums() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  expected bigint;
  actual   bigint;
BEGIN
  SELECT d.components_sum_minor INTO expected
  FROM payout_decompositions d
  WHERE d.tenant_id = NEW.tenant_id AND d.run_id = NEW.run_id
    AND d.payout_id = NEW.payout_id AND d.run_created_at = NEW.run_created_at;

  SELECT coalesce(sum(c.amount_minor), 0) INTO actual
  FROM payout_components c
  WHERE c.tenant_id = NEW.tenant_id AND c.run_id = NEW.run_id
    AND c.payout_id = NEW.payout_id AND c.run_created_at = NEW.run_created_at;

  IF expected IS DISTINCT FROM actual THEN
    RAISE EXCEPTION 'payout % decomposition does not sum: components % <> declared %', NEW.payout_id, actual, expected
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER decomposition_sums
  AFTER INSERT OR UPDATE ON payout_decompositions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_decomposition_sums();

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
CALL enable_tenant_rls('scopes');
CALL enable_tenant_rls('scope_versions');
CALL enable_tenant_rls('rule_sets');
CALL enable_tenant_rls('rule_set_versions');
CALL enable_tenant_rls('matching_rules');
CALL enable_tenant_rls('manual_directives');
CALL enable_tenant_rls('reconciliation_runs');
CALL enable_tenant_rls('run_partitions');
CALL enable_tenant_rls('open_items_snapshots');
CALL enable_tenant_rls('run_diffs');
CALL enable_tenant_rls('reconciliation_items');
CALL enable_tenant_rls('match_groups');
CALL enable_tenant_rls('match_group_members');
CALL enable_tenant_rls('decision_traces');
CALL enable_tenant_rls('payout_decompositions');
CALL enable_tenant_rls('payout_components');

GRANT SELECT, INSERT, UPDATE ON scopes, rule_set_versions, reconciliation_runs, run_partitions TO app_rw;
GRANT SELECT, INSERT ON scope_versions, rule_sets, matching_rules, manual_directives, open_items_snapshots, run_diffs,
                        reconciliation_items, match_groups, match_group_members, decision_traces,
                        payout_decompositions, payout_components TO app_rw;
GRANT USAGE ON SEQUENCE fencing_token_seq TO app_rw;
