#!/usr/bin/env bash
# Runs the tenancy-replica integration tests against a throwaway PostgreSQL 18 with the shared migrations
# every service database gets. Everything runs in containers on a private network that is removed on exit;
# nothing is published on the host. Kafka is an in-process broker inside the tests.
#
#   services/tenancy-replica/scripts/integration.sh [go test flags, e.g. -run TestReplicates]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
DB="$ROOT/db"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
GO_IMAGE="${GO_IMAGE:-golang:1.27-alpine}"
NET="commerceos-tenancy-replica-it-$$"
PG="commerceos-tenancy-replica-pg-$$"

cleanup() {
  docker stop "$PG" >/dev/null 2>&1 || true
  docker network remove "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$NET" >/dev/null
docker run --rm -d --name "$PG" --network "$NET" -e POSTGRES_PASSWORD=integration \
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
  { echo "SET ROLE svc_owner;"; cat "$1"; } | psql_in replica
}

psql_in postgres < "$DB/bootstrap.sql"
echo "CREATE DATABASE replica OWNER svc_owner;" | psql_in postgres
migrate "$DB/shared/0000_shared.sql"
migrate "$DB/shared/0001_tenancy_replica.sql"
# The login role, as a deployment creates it: a member of the group role, nothing more.
echo "CREATE ROLE replica_maint LOGIN PASSWORD 'integration' IN ROLE svc_maintenance;" | psql_in replica
echo "database ready: $(docker exec "$PG" psql -U postgres -tAc 'show server_version')"

docker run --rm --network "$NET" \
  -v "$ROOT":/src:ro -v commerceos-gomod:/go/pkg/mod -v commerceos-gobuild:/root/.cache/go-build -w /src/services/tenancy-replica \
  -e REPLICA_TEST_MAINT_URL="postgres://replica_maint:integration@$PG:5432/replica?sslmode=disable" \
  -e REPLICA_TEST_ADMIN_URL="postgres://postgres:integration@$PG:5432/replica?sslmode=disable" \
  "$GO_IMAGE" go test -tags integration -count=1 -p 1 -v ./internal/integration/... "$@"
