#!/bin/bash
# Brings the databases to what the code needs, at every start: the cluster roles, one database per
# service, its logins, and the migrations it does not have yet (as svc_owner, as in production). Each
# migration and the note that it ran are one transaction, so an interrupted start goes on from there.
set -euo pipefail

sql() { psql -h postgres -U postgres -d "$1" -v ON_ERROR_STOP=1 -q -X -tA "${@:2}"; }

migrate() {
  local db=$1 file=$2 sum was
  local name=${file#/db/}
  sum=$(sha256sum "$file" | cut -d' ' -f1)
  was=$(sql "$db" -c "SELECT sha256 FROM stack.migrations WHERE name = '$name'")
  if [ "$was" = "$sum" ]; then return; fi
  if [ -n "$was" ]; then
    echo "$name changed after it was applied to $db. This stack is for trying things out: start it with new data," >&2
    echo "  docker compose -p commerceos down -v" >&2
    exit 1
  fi
  { echo "SET ROLE svc_owner;"; cat "$file"; echo "RESET ROLE; INSERT INTO stack.migrations (name, sha256) VALUES ('$name', '$sum');"; } |
    sql "$db" --single-transaction >/dev/null
  echo "$db: $name"
}

sql postgres < /db/bootstrap.sql
for svc in platform ingestion recon exceptions catalog pricing inventory checkout orders payments dispatcher support fulfilment ai; do
  password="${svc^^}_DATABASE_PASSWORD"
  if [ -z "$(sql postgres -c "SELECT 1 FROM pg_database WHERE datname = '$svc'")" ]; then
    sql postgres -c "CREATE DATABASE $svc OWNER svc_owner"
  fi
  sql postgres <<SQL
SELECT format('CREATE ROLE %I LOGIN IN ROLE %I', '${svc}_' || kind, grp) FROM (VALUES ('app', 'app_rw'), ('maint', 'svc_maintenance')) v (kind, grp)
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${svc}_' || kind) \gexec
ALTER ROLE ${svc}_app PASSWORD '${!password}';
ALTER ROLE ${svc}_maint PASSWORD '${!password}';
REVOKE CONNECT ON DATABASE $svc FROM PUBLIC;
GRANT CONNECT ON DATABASE $svc TO ${svc}_app, ${svc}_maint;
SQL
  sql "$svc" -c "CREATE SCHEMA IF NOT EXISTS stack" -c "CREATE TABLE IF NOT EXISTS stack.migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())" 2>/dev/null
  migrate "$svc" /db/shared/0000_shared.sql
  if [ "$svc" != platform ]; then migrate "$svc" /db/shared/0001_tenancy_replica.sql; fi
  for f in /db/"$svc"/*.sql; do migrate "$svc" "$f"; done
done
