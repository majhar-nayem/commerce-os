#!/usr/bin/env bash
# Runs the ai integration tests against a throwaway PostgreSQL 18 with the real migrations, applied as svc_owner
# exactly as db/validate.sh does. The neighbours and the model are fakes inside the test process: nothing here calls
# a real model or needs an API key. Everything runs in containers on a private network that is removed on exit;
# nothing is published on the host.
#
#   services/ai/scripts/integration.sh [pytest args]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
DB="$ROOT/db"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
UV_IMAGE="${UV_IMAGE:-ghcr.io/astral-sh/uv:python3.12-bookworm-slim}"
NET="commerceos-ai-it-$$"
PG="commerceos-ai-pg-$$"

cleanup() {
  docker stop "$PG" >/dev/null 2>&1 || true
  docker network remove "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$NET" >/dev/null
docker run --rm -d --name "$PG" --network "$NET" --memory=1g -e POSTGRES_PASSWORD=integration \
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
  { echo "SET ROLE svc_owner;"; cat "$1"; } | psql_in ai
}

psql_in postgres < "$DB/bootstrap.sql"
echo "CREATE DATABASE ai OWNER svc_owner;" | psql_in postgres
migrate "$DB/shared/0000_shared.sql"
migrate "$DB/shared/0001_tenancy_replica.sql"
for f in "$DB"/ai/*.sql; do migrate "$f"; done
# Login roles, as a deployment creates them: members of the group roles, nothing more.
psql_in ai <<'SQL'
CREATE ROLE ai_app   LOGIN PASSWORD 'integration' IN ROLE app_rw;
CREATE ROLE ai_maint LOGIN PASSWORD 'integration' IN ROLE svc_maintenance;
SQL
echo "database ready: $(docker exec "$PG" psql -U postgres -tAc 'show server_version')"

docker run --rm --name "commerceos-ai-test-$$" --network "$NET" --memory=1g \
  -v "$ROOT":/src:ro -v commerceos-ai-uv-cache:/root/.cache/uv \
  -e UV_PROJECT_ENVIRONMENT=/venv -e UV_LINK_MODE=copy -e PYTHONDONTWRITEBYTECODE=1 \
  -e AI_TEST_APP_URL="postgres://ai_app:integration@$PG:5432/ai" \
  -e AI_TEST_MAINT_URL="postgres://ai_maint:integration@$PG:5432/ai" \
  -e AI_TEST_ADMIN_URL="postgres://postgres:integration@$PG:5432/ai" \
  "$UV_IMAGE" bash -euo pipefail -c '
    mkdir -p /work/contracts/gen /work/services
    cp -r /src/contracts/gen/py /work/contracts/gen/py
    cp -r /src/services/ai /work/services/ai
    cd /work/services/ai
    uv sync --quiet --locked
    uv run --no-sync pytest -p no:cacheprovider tests/integration "$@"
  ' integration "$@"
