-- Shared infrastructure, applied to EVERY service database before the service's own migrations.
-- Spec: docs/spec/08-database-design.md §8.3

-- ---------------------------------------------------------------------------
-- Tenant context and row-level security helpers
-- ---------------------------------------------------------------------------

-- The service sets `app.tenant_id` at the start of every transaction (SET LOCAL).
-- An unset or empty value yields NULL, which matches no rows: fail closed.
CREATE FUNCTION app_current_tenant() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

-- Enables and forces RLS with the standard tenant policy on a table that has a tenant_id column.
-- For partitioned tables, call it on the parent only: the application role is granted the parent
-- and never the partitions, so the parent's policy always applies.
CREATE PROCEDURE enable_tenant_rls(tbl regclass)
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id = app_current_tenant())
       WITH CHECK (tenant_id = app_current_tenant())', tbl);
END $$;

-- ---------------------------------------------------------------------------
-- Immutability guard: rejects UPDATEs that change any of the named columns.
-- Usage: CREATE TRIGGER ... BEFORE UPDATE ... EXECUTE FUNCTION forbid_column_updates('col_a', 'col_b');
-- ---------------------------------------------------------------------------
CREATE FUNCTION forbid_column_updates() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  col text;
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF to_jsonb(OLD) -> col IS DISTINCT FROM to_jsonb(NEW) -> col THEN
      RAISE EXCEPTION 'column %.% is immutable', TG_TABLE_NAME, col
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Monthly range partitions, created ahead of time by the maintenance job.
-- key_type: 'timestamptz' (bounds at 00:00 UTC) or 'date'.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ensure_monthly_partitions(parent regclass, key_type text, from_month date, months int)
RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  m        date;
  lower_b  text;
  upper_b  text;
  part     text;
  created  int := 0;
BEGIN
  IF key_type NOT IN ('timestamptz', 'date') THEN
    RAISE EXCEPTION 'unsupported key_type %', key_type;
  END IF;
  FOR i IN 0 .. months - 1 LOOP
    m := (date_trunc('month', from_month) + make_interval(months => i))::date;
    part := format('%s_p%s', parent::text, to_char(m, 'YYYYMM'));
    IF to_regclass(part) IS NULL THEN
      IF key_type = 'timestamptz' THEN
        lower_b := m::text || ' 00:00:00+00';
        upper_b := (m + interval '1 month')::date::text || ' 00:00:00+00';
      ELSE
        lower_b := m::text;
        upper_b := (m + interval '1 month')::date::text;
      END IF;
      EXECUTE format('CREATE TABLE %I PARTITION OF %s FOR VALUES FROM (%L) TO (%L)',
                     part, parent, lower_b, upper_b);
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END $$;

-- ---------------------------------------------------------------------------
-- Transactional outbox (Part 10). Written in the same transaction as the state change.
-- `shard` spreads relays across 16 shards while preserving per-partition-key order:
-- each relay instance owns a shard via pg_try_advisory_lock and publishes that shard in id order.
-- ---------------------------------------------------------------------------
CREATE TABLE outbox_events (
  id               uuid        PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid        NOT NULL,
  topic            text        NOT NULL,
  partition_key    text        NOT NULL,
  shard            smallint    NOT NULL GENERATED ALWAYS AS ((hashtext(partition_key) & 15)::smallint) STORED,
  event_type       text        NOT NULL,
  payload          bytea       NOT NULL,
  headers          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  published_at     timestamptz,
  publish_attempts int         NOT NULL DEFAULT 0
);
CREATE INDEX outbox_unpublished_by_shard ON outbox_events (shard, id) WHERE published_at IS NULL;
CREATE INDEX outbox_published_retention  ON outbox_events (published_at) WHERE published_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Transactional inbox: de-duplicates consumed messages in the SAME transaction as their effects.
-- message_id is text because provider webhook IDs are not UUIDs.
-- ---------------------------------------------------------------------------
CREATE TABLE inbox_messages (
  consumer      text        NOT NULL,
  message_id    text        NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, message_id)
);
CREATE INDEX inbox_retention ON inbox_messages (received_at);

-- ---------------------------------------------------------------------------
-- Authoritative API idempotency records (Parts 09 and 10).
-- The edge cache (DynamoDB in AWS, Redis when self-hosted) absorbs retry storms; this table decides.
-- ---------------------------------------------------------------------------
CREATE TABLE idempotency_records (
  tenant_id        uuid        NOT NULL,
  scope            text        NOT NULL,          -- e.g. 'POST /v1/imports'
  idempotency_key  text        NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 255),
  request_hash     bytea       NOT NULL CHECK (octet_length(request_hash) = 32),
  status           text        NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_status  int,
  response_body    bytea,
  resource_ref     text,
  locked_until     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (tenant_id, scope, idempotency_key),
  CONSTRAINT idem_completed_has_response CHECK (status <> 'completed' OR response_status IS NOT NULL)
);
CREATE INDEX idempotency_expiry ON idempotency_records (expires_at);
CALL enable_tenant_rls('idempotency_records');

GRANT SELECT, INSERT, UPDATE ON idempotency_records TO app_rw;
GRANT INSERT ON outbox_events TO app_rw;
GRANT SELECT, INSERT ON inbox_messages TO app_rw;
GRANT SELECT, UPDATE, DELETE ON outbox_events, inbox_messages, idempotency_records TO svc_maintenance;
