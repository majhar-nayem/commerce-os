-- Cluster-level bootstrap: roles shared by every service database.
-- Applied once per Postgres cluster by the platform operator (or by db/validate.sh locally).
--
--   svc_owner        owns schema objects; runs migrations. Subject to RLS (tables use FORCE ROW LEVEL SECURITY).
--   app_rw           the role every service connects as at runtime. No BYPASSRLS, no DDL.
--   svc_maintenance  outbox relay, partition maintenance, retention jobs, tenancy projector.
--                    BYPASSRLS, but only on the tables it is explicitly granted.
--
-- In production each service has its own database and its own login roles that are members of these.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_owner') THEN
    CREATE ROLE svc_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    CREATE ROLE app_rw NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_maintenance') THEN
    CREATE ROLE svc_maintenance NOLOGIN BYPASSRLS;
  END IF;
END $$;
