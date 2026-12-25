#!/usr/bin/env bash
# Runs the dispatcher integration tests against a throwaway PostgreSQL 18 with the real migrations
# (applied as svc_owner exactly as db/validate.sh does). Webhooks go to a TLS server and messages to fakes
# inside the test process. The tests run on an internal network, which has no way out to the internet, and
# everything is removed on exit; nothing is published on the host.
#
#   services/dispatcher/scripts/integration.sh [go test flags, e.g. -run TestWebhook]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
DB="$ROOT/db"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
GO_IMAGE="${GO_IMAGE:-golang:1.27-alpine}"
NET="commerceos-dispatcher-it-$$"
PG="commerceos-dispatcher-pg-$$"

cleanup() {
  docker stop "$PG" >/dev/null 2>&1 || true
  docker network remove "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create --internal "$NET" >/dev/null
docker run --rm -d --name "$PG" --network "$NET" --memory 1g -e POSTGRES_PASSWORD=integration \
  -e POSTGRES_INITDB_ARGS="--locale=C.UTF-8" "$PG_IMAGE" >/dev/null

# The image first runs a temporary init server on the Unix socket only; only the final server listens on TCP.
for _ in $(seq 1 90); do
  if docker exec "$PG" psql -h 127.0.0.1 -U postgres -tAc 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$PG" psql -h 127.0.0.1 -U postgres -tAc 'select 1' >/dev/null \
  || { docker logs "$PG" 2>&1 | tail -20 >&2; exit 1; }

psql_in() {  # db
  docker exec -i "$PG" psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -q -X
}
migrate() {  # file
  { echo "SET ROLE svc_owner;"; cat "$1"; } | psql_in dispatcher
}

psql_in postgres < "$DB/bootstrap.sql"
echo "CREATE DATABASE dispatcher OWNER svc_owner;" | psql_in postgres
migrate "$DB/shared/0000_shared.sql"
migrate "$DB/shared/0001_tenancy_replica.sql"
for f in "$DB"/dispatcher/*.sql; do migrate "$f"; done
# Login roles, as a deployment creates them: members of the group roles, nothing more.
psql_in dispatcher <<'SQL'
CREATE ROLE dispatcher_app   LOGIN PASSWORD 'integration' IN ROLE app_rw;
CREATE ROLE dispatcher_maint LOGIN PASSWORD 'integration' IN ROLE svc_maintenance;
SQL
echo "database ready: $(docker exec "$PG" psql -U postgres -tAc 'show server_version')"

# Modules are fetched on the ordinary network, which has the proxy; the tests run on the closed one.
docker run --rm -v "$ROOT":/src -v commerceos-gomod:/go/pkg/mod -w /src/services/dispatcher \
  "$GO_IMAGE" go mod download
docker run --rm --network "$NET" --memory 3g \
  -v "$ROOT":/src -v commerceos-gomod:/go/pkg/mod -w /src/services/dispatcher \
  -e DISPATCHER_TEST_APP_URL="postgres://dispatcher_app:integration@$PG:5432/dispatcher?sslmode=disable" \
  -e DISPATCHER_TEST_MAINT_URL="postgres://dispatcher_maint:integration@$PG:5432/dispatcher?sslmode=disable" \
  -e DISPATCHER_TEST_ADMIN_URL="postgres://postgres:integration@$PG:5432/dispatcher?sslmode=disable" \
  "$GO_IMAGE" go test -tags integration -count=1 -p 1 -v ./internal/integration/... "$@"
