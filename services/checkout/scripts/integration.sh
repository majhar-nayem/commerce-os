#!/usr/bin/env bash
# Runs the checkout integration tests against a throwaway PostgreSQL 18 with the real migrations,
# applied as svc_owner exactly as db/validate.sh does, and a throwaway Redis for the cart store.
# Pricing, inventory, payments and orders are fakes inside the test process (test/integration/fakes.ts).
# Everything runs in containers on a private network that is removed on exit; nothing is published on
# the host. The workspace is copied into the Node container (without node_modules) and installed there,
# so no host binaries leak in.
#
#   services/checkout/scripts/integration.sh [vitest args]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
DB="$ROOT/db"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
NODE_IMAGE="${NODE_IMAGE:-node:24}"
NET="commerceos-checkout-it-$$"
PG="commerceos-checkout-pg-$$"
RD="commerceos-checkout-redis-$$"
REDIS_IMAGE="${REDIS_IMAGE:-redis:8}"

cleanup() {
  docker stop "$PG" "$RD" >/dev/null 2>&1 || true
  docker network remove "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$NET" >/dev/null
docker run --rm -d --name "$PG" --network "$NET" -e POSTGRES_PASSWORD=integration \
  -e POSTGRES_INITDB_ARGS="--locale=C.UTF-8" "$PG_IMAGE" >/dev/null
docker run --rm -d --name "$RD" --network "$NET" "$REDIS_IMAGE" >/dev/null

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
  { echo "SET ROLE svc_owner;"; cat "$1"; } | psql_in checkout
}

psql_in postgres < "$DB/bootstrap.sql"
echo "CREATE DATABASE checkout OWNER svc_owner;" | psql_in postgres
migrate "$DB/shared/0000_shared.sql"
migrate "$DB/shared/0001_tenancy_replica.sql"
for f in "$DB"/checkout/*.sql; do migrate "$f"; done
# Login roles, as a deployment creates them: members of the group roles, nothing more.
psql_in checkout <<'SQL'
CREATE ROLE checkout_app   LOGIN PASSWORD 'integration' IN ROLE app_rw;
CREATE ROLE checkout_maint LOGIN PASSWORD 'integration' IN ROLE svc_maintenance;
SQL
echo "database ready: $(docker exec "$PG" psql -U postgres -tAc 'show server_version')"

docker run --rm --network "$NET" \
  -v "$ROOT":/src:ro -v commerceos-pnpm-store:/pnpm-store \
  -e CHECKOUT_TEST_APP_URL="postgres://checkout_app:integration@$PG:5432/checkout" \
  -e CHECKOUT_TEST_MAINT_URL="postgres://checkout_maint:integration@$PG:5432/checkout" \
  -e CHECKOUT_TEST_ADMIN_URL="postgres://postgres:integration@$PG:5432/checkout" \
  -e CHECKOUT_TEST_REDIS_URL="redis://$RD:6379" \
  "$NODE_IMAGE" bash -euo pipefail -c '
    mkdir /work
    cd /src
    tar --exclude=node_modules --exclude=dist --exclude="*.tsbuildinfo" -cf - \
      package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json libs/ts contracts/gen/ts services/checkout \
      | tar -xf - -C /work
    cd /work
    npm install --global --silent --no-fund --no-audit pnpm@9.15.9
    pnpm config set store-dir /pnpm-store >/dev/null
    pnpm install --frozen-lockfile --ignore-scripts --reporter=silent
    pnpm --filter "@commerceos/checkout^..." build >/dev/null
    cd services/checkout
    pnpm exec vitest run test/integration "$@"
  ' integration "$@"
