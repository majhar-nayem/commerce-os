#!/usr/bin/env bash
# Runs the catalog integration tests against a throwaway PostgreSQL 18 with the real migrations (applied
# as svc_owner exactly as db/validate.sh does) and a throwaway single-node OpenSearch. Everything runs in
# containers on a private network that is removed on exit; nothing is published on the host.
#
#   services/catalog/scripts/integration.sh [go test flags, e.g. -run TestSearchProjection]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
DB="$ROOT/db"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
OPENSEARCH_IMAGE="${OPENSEARCH_IMAGE:-opensearchproject/opensearch:3}"
GO_IMAGE="${GO_IMAGE:-golang:1.27-alpine}"
NET="commerceos-catalog-it-$$"
PG="commerceos-catalog-pg-$$"
OS="commerceos-catalog-os-$$"

cleanup() {
  docker stop "$PG" "$OS" >/dev/null 2>&1 || true
  docker network remove "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$NET" >/dev/null
docker run --rm -d --name "$PG" --network "$NET" -e POSTGRES_PASSWORD=integration \
  -e POSTGRES_INITDB_ARGS="--locale=C.UTF-8" "$PG_IMAGE" >/dev/null
docker run --rm -d --name "$OS" --network "$NET" -e discovery.type=single-node \
  -e DISABLE_SECURITY_PLUGIN=true -e DISABLE_INSTALL_DEMO_CONFIG=true \
  -e OPENSEARCH_JAVA_OPTS="-Xms512m -Xmx512m" "$OPENSEARCH_IMAGE" >/dev/null

wait_for() {  # name, command...
  local name="$1"; shift
  for _ in $(seq 1 120); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "$name did not become ready" >&2
  return 1
}
wait_for postgres docker exec "$PG" psql -h 127.0.0.1 -U postgres -tAc 'select 1' \
  || { docker logs "$PG" 2>&1 | tail -20 >&2; exit 1; }

psql_in() {  # db
  docker exec -i "$PG" psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -q -X
}
migrate() {  # file
  { echo "SET ROLE svc_owner;"; cat "$1"; } | psql_in catalog
}

psql_in postgres < "$DB/bootstrap.sql"
echo "CREATE DATABASE catalog OWNER svc_owner;" | psql_in postgres
migrate "$DB/shared/0000_shared.sql"
migrate "$DB/shared/0001_tenancy_replica.sql"
for f in "$DB"/catalog/*.sql; do migrate "$f"; done
# Login roles, as a deployment creates them: members of the group roles, nothing more.
psql_in catalog <<'SQL'
CREATE ROLE catalog_app   LOGIN PASSWORD 'integration' IN ROLE app_rw;
CREATE ROLE catalog_maint LOGIN PASSWORD 'integration' IN ROLE svc_maintenance;
SQL
echo "database ready: $(docker exec "$PG" psql -U postgres -tAc 'show server_version')"

wait_for OpenSearch docker exec "$OS" curl -sf "http://127.0.0.1:9200/_cluster/health?wait_for_status=yellow&timeout=1s" \
  || { docker logs "$OS" 2>&1 | tail -20 >&2; exit 1; }
echo "search ready: OpenSearch $(docker exec "$OS" curl -s http://127.0.0.1:9200 | sed -n 's/.*"number" *: *"\([^"]*\)".*/\1/p')"

docker run --rm --network "$NET" \
  -v "$ROOT":/src -v commerceos-gomod:/go/pkg/mod -w /src/services/catalog \
  -e CATALOG_TEST_APP_URL="postgres://catalog_app:integration@$PG:5432/catalog?sslmode=disable" \
  -e CATALOG_TEST_MAINT_URL="postgres://catalog_maint:integration@$PG:5432/catalog?sslmode=disable" \
  -e CATALOG_TEST_ADMIN_URL="postgres://postgres:integration@$PG:5432/catalog?sslmode=disable" \
  -e CATALOG_TEST_OPENSEARCH_URL="http://$OS:9200" \
  "$GO_IMAGE" go test -tags integration -count=1 -p 1 -v ./internal/integration/... "$@"
