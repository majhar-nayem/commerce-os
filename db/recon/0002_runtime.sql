-- recon service runtime additions. Spec: Part 08 §8.6, WF-09.
--   * input_snapshots: the ImportCommitted facts recon has received (its claim-check inputs);
--   * ensure_result_partitions: result partitions on demand, bounded like ingestion's;
--   * the worker's cross-tenant access to the run queue.

-- ---------------------------------------------------------------------------
-- Input snapshots: one row per committed import of an account, from ingestion.imports.v1.
-- commit_seq is ingestion's global commit order; a run's inputs are the snapshots of its scope's
-- accounts above the base run's watermark, up to its own (INV-I-5, D2).
-- ---------------------------------------------------------------------------
CREATE TABLE input_snapshots (
  tenant_id      uuid        NOT NULL,
  import_id      uuid        NOT NULL,
  merchant_id    uuid        NOT NULL,
  account_id     uuid        NOT NULL,
  source_kind    text        NOT NULL CHECK (source_kind IN ('orders', 'provider_transactions', 'payouts', 'bank_statement')),
  commit_seq     bigint      NOT NULL CHECK (commit_seq >= 1),
  snapshot_hash  bytea       NOT NULL CHECK (octet_length(snapshot_hash) = 32),
  snapshot_uri   text        NOT NULL CHECK (length(snapshot_uri) BETWEEN 1 AND 1024),
  committed_at   timestamptz NOT NULL,
  received_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, import_id)
);
-- The sequence is global in ingestion, so a repeated number is a corrupt or forged event.
CREATE UNIQUE INDEX input_snapshots_commit_seq ON input_snapshots (commit_seq);
CREATE INDEX input_snapshots_by_account ON input_snapshots (tenant_id, account_id, commit_seq);
CALL enable_tenant_rls('input_snapshots');
GRANT SELECT, INSERT ON input_snapshots TO app_rw;

-- ---------------------------------------------------------------------------
-- Result partitions on demand. Results are partitioned by month of run creation. A run can wait
-- in the queue for months (its scope paused), so the past is bounded loosely (24 months, the
-- retention horizon) and the future tightly (next month): the function cannot be used to create
-- partitions ahead of time without limit. Months are UTC months, like the partition bounds: the caller passes the UTC date of
-- the run's creation, and the function reads the clock in UTC whatever the session time zone.
-- The runtime role cannot run DDL; this SECURITY DEFINER function creates the month's partitions
-- of the six result tables and nothing else. Creating a partition locks the parent, so
-- it waits at most lock_timeout and fails instead of queueing writers; the worker retries.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ensure_result_partitions(month date) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER
-- public first: ensure_monthly_partitions names partitions from parent::text, unqualified.
SET search_path = public, pg_temp
SET lock_timeout = '3s'
AS $$
DECLARE
  m        date := date_trunc('month', month::timestamp)::date;
  this     date := date_trunc('month', (now() AT TIME ZONE 'UTC'))::date;
  created  int := 0;
  t        regclass;
BEGIN
  IF m IS NULL OR m < this - interval '24 months' OR m > this + interval '1 month' THEN
    RAISE EXCEPTION 'result partition month % is outside the last 24 months and the next one', m
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('recon.ensure_result_partitions', 0));
  FOREACH t IN ARRAY ARRAY['reconciliation_items', 'match_groups', 'match_group_members', 'decision_traces',
                           'payout_decompositions', 'payout_components']::regclass[] LOOP
    created := created + ensure_monthly_partitions(t, 'timestamptz', m, 1);
  END LOOP;
  RETURN created;
END $$;
REVOKE ALL ON FUNCTION ensure_result_partitions(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_result_partitions(date) TO app_rw;

-- ---------------------------------------------------------------------------
-- The worker claims runs of every tenant (FOR UPDATE SKIP LOCKED; only runs of active scopes) and
-- expires stale leases as svc_maintenance (BYPASSRLS); everything a run reads and writes after the
-- claim runs as app_rw with the run's tenant set.
-- ---------------------------------------------------------------------------
GRANT SELECT, UPDATE ON reconciliation_runs TO svc_maintenance;
GRANT SELECT ON scopes TO svc_maintenance;
GRANT USAGE ON SEQUENCE fencing_token_seq TO svc_maintenance;
