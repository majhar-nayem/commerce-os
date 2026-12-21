#!/usr/bin/env bash
# Runs the ingestion integration tests against a throwaway PostgreSQL 18 with the real migrations,
# applied as svc_owner exactly as db/validate.sh does. Everything runs in containers on a private
# network that is removed on exit; nothing is published on the host.
#
#   services/ingestion/scripts/integration.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
DB="$ROOT/db"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
GO_IMAGE="${GO_IMAGE:-golang:1.27-alpine}"
NET="commerceos-ingestion-it-$$"
PG="commerceos-ingestion-pg-$$"

cleanup() {
  docker stop "$PG" >/dev/null 2>&1 || true
  docker network remove "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$NET" >/dev/null
docker run --rm -d --name "$PG" --network "$NET" -e POSTGRES_PASSWORD=integration \
  -e POSTGRES_INITDB_ARGS="--locale=C.UTF-8" "$PG_IMAGE" >/dev/null

ready=0
for _ in $(seq 1 90); do
  if docker exec "$PG" psql -h 127.0.0.1 -U postgres -tAc 'select 1' >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
(( ready )) || { echo "postgres did not become ready" >&2; docker logs "$PG" 2>&1 | tail -20 >&2; exit 1; }

psql_in() {  # db
  docker exec -i "$PG" psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -q -X
}
migrate() {  # file
  { echo "SET ROLE svc_owner;"; cat "$1"; } | psql_in ingestion
}

psql_in postgres < "$DB/bootstrap.sql"
echo "CREATE DATABASE ingestion OWNER svc_owner;" | psql_in postgres
migrate "$DB/shared/0000_shared.sql"
migrate "$DB/shared/0001_tenancy_replica.sql"
for f in "$DB"/ingestion/*.sql; do migrate "$f"; done
# Login roles, as a deployment creates them: members of the group roles, nothing more.
psql_in ingestion <<'SQL'
CREATE ROLE ingestion_app   LOGIN PASSWORD 'integration' IN ROLE app_rw;
CREATE ROLE ingestion_relay LOGIN PASSWORD 'integration' IN ROLE svc_maintenance;
SQL
echo "database ready: $(docker exec "$PG" psql -U postgres -tAc 'show server_version')"

docker run --rm --network "$NET" \
  -v "$ROOT":/src -v commerceos-gomod:/go/pkg/mod -w /src/services/ingestion \
  -e INGESTION_TEST_APP_URL="postgres://ingestion_app:integration@$PG:5432/ingestion?sslmode=disable" \
  -e INGESTION_TEST_RELAY_URL="postgres://ingestion_relay:integration@$PG:5432/ingestion?sslmode=disable" \
  -e INGESTION_TEST_ADMIN_URL="postgres://postgres:integration@$PG:5432/ingestion?sslmode=disable" \
  "$GO_IMAGE" go test -tags integration -count=1 -v ./internal/integration/... "$@"
