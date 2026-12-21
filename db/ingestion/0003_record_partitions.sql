-- Partitions on demand for imported history. Spec: Part 08 §8.5.
-- The maintenance job creates partitions ahead of time, but an import routinely carries older data
-- (a merchant's 2024 export), and a row with no partition fails the whole commit. The runtime role
-- cannot run DDL, so this SECURITY DEFINER function, owned by svc_owner, creates the monthly
-- partitions of this service's three partitioned record tables and nothing else.
--
-- It is bounded because every tenant can call it and partitions are shared by all tenants:
--   * it takes one record table and the months that actually hold data (never a range), at most
--     12 per call, so each transaction holds the parent's lock briefly;
--   * nothing before 2000-01 or more than a year ahead;
--   * creating a partition takes a strong lock on the parent, so it waits at most lock_timeout
--     and fails instead of queueing every other writer behind it; the caller retries.
-- The ingestion service calls it in its own short transaction before the commit transaction.
CREATE FUNCTION ensure_record_partitions(record_table text, months date[]) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER
-- public first and pg_temp last: ensure_monthly_partitions names partitions from parent::text, unqualified.
SET search_path = public, pg_temp
SET lock_timeout = '3s'
AS $$
DECLARE
  m         date;
  created   int := 0;
  key_type  text;
BEGIN
  key_type := CASE record_table
    WHEN 'provider_transactions' THEN 'timestamptz'
    WHEN 'orders' THEN 'timestamptz'
    WHEN 'bank_statement_lines' THEN 'date'
  END;
  IF key_type IS NULL THEN
    RAISE EXCEPTION 'not a partitioned record table: %', record_table USING ERRCODE = 'check_violation';
  END IF;
  IF months IS NULL OR cardinality(months) = 0 THEN
    RETURN 0;
  END IF;
  IF cardinality(months) > 12 THEN
    RAISE EXCEPTION 'at most 12 months per call, got %', cardinality(months) USING ERRCODE = 'check_violation';
  END IF;
  -- Serialise: two imports may ask for the same new month at once.
  PERFORM pg_advisory_xact_lock(hashtextextended('ingestion.ensure_record_partitions', 0));
  FOR m IN SELECT DISTINCT date_trunc('month', x)::date FROM unnest(months) AS x ORDER BY 1 LOOP
    IF m IS NULL OR m < DATE '2000-01-01' OR m > current_date + interval '1 year' THEN
      RAISE EXCEPTION 'partition month % is outside 2000-01 .. one year ahead', m USING ERRCODE = 'check_violation';
    END IF;
    created := created + ensure_monthly_partitions(record_table::regclass, key_type, m, 1);
  END LOOP;
  RETURN created;
END $$;

REVOKE ALL ON FUNCTION ensure_record_partitions(text, date[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_record_partitions(text, date[]) TO app_rw;
