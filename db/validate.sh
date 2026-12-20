#!/usr/bin/env bash
# Validates every service schema against a throwaway PostgreSQL container, then runs the
# invariant tests in db/tests. The container is started with --rm and stopped on exit.
#
#   ./db/validate.sh                  # uses postgres:18
#   ./db/validate.sh --concurrency    # also races parallel sessions against the invariants (db/concurrency.sh)
#   PG_IMAGE=postgres:18.1 ./db/validate.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IMAGE="${PG_IMAGE:-postgres:18}"
NAME="commerceos-schema-validate-$$"
SERVICES=(platform ingestion recon exceptions dispatcher ai payments catalog pricing inventory checkout orders fulfilment support)

docker run --rm -d --name "$NAME" -e POSTGRES_PASSWORD=validate -e POSTGRES_INITDB_ARGS="--locale=C.UTF-8" "$IMAGE" >/dev/null
trap 'docker stop "$NAME" >/dev/null 2>&1 || true' EXIT

# The image first runs a temporary init server on the Unix socket only, then restarts. Probing the socket
# can succeed in that window and fail a moment later; only the final server listens on TCP, so probe that.
ready=0
for _ in $(seq 1 90); do
  if docker exec "$NAME" psql -h 127.0.0.1 -U postgres -tAc 'select 1' >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
(( ready )) || { echo "postgres did not become ready" >&2; docker logs "$NAME" 2>&1 | tail -20 >&2; exit 1; }

psql_file() {  # db file
  docker exec -i "$NAME" psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -q -X < "$2"
}
# Migrations run as svc_owner, as in production (bootstrap.sql): it owns every object, is subject to
# forced RLS, and so SECURITY DEFINER functions run without superuser rights. Applying them as the
# superuser would let those functions bypass RLS and hide tenant-isolation bugs.
migrate_file() {  # db file
  { echo "SET ROLE svc_owner;"; cat "$2"; } | docker exec -i "$NAME" psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -q -X
}

echo "server: $(docker exec "$NAME" psql -U postgres -tAc 'show server_version')"
psql_file postgres "$HERE/bootstrap.sql"

for svc in "${SERVICES[@]}"; do
  docker exec "$NAME" psql -U postgres -q -c "CREATE DATABASE $svc OWNER svc_owner"
  migrate_file "$svc" "$HERE/shared/0000_shared.sql"
  if [[ "$svc" != "platform" ]]; then
    migrate_file "$svc" "$HERE/shared/0001_tenancy_replica.sql"
  fi
  for f in "$HERE/$svc"/*.sql; do
    migrate_file "$svc" "$f"
  done
  tables=$(docker exec "$NAME" psql -U postgres -d "$svc" -tAc \
    "select count(*) from pg_class where relkind in ('r','p') and relnamespace = 'public'::regnamespace")
  echo "schema ok: $svc ($tables tables)"
done

for svc in "${SERVICES[@]}"; do
  t="$HERE/tests/${svc}_test.sql"
  if [[ -f "$t" ]]; then
    echo "--- tests: $svc"
    cat "$HERE/tests/_helpers.sql" "$t" | docker exec -i "$NAME" psql -U postgres -d "$svc" -v ON_ERROR_STOP=1 -q -X 2>&1 \
      | sed -E -n -e 's/^(psql:<stdin>:[0-9]+: )?NOTICE:  //p' -e '/ERROR|FATAL/p'
  fi
done
# INV-PAY-3: no column anywhere may be named like card data. Hosted fields keep card data off CommerceOS.
echo "--- conformance: no card-data columns"
for svc in "${SERVICES[@]}"; do
  hits=$(docker exec "$NAME" psql -U postgres -d "$svc" -tAc \
    "select string_agg(table_name || '.' || column_name, ', ') from information_schema.columns
      where table_schema = 'public'
        and column_name ~* '(^|_)(pan|card_?num(ber)?|cvv2?|cvc2?|cid|track_?[12]?|magstripe|pin_?block|exp(iry)?_(month|year|date))(_|$)'")
  if [[ -n "$hits" ]]; then
    echo "FAIL  card-data-like columns in $svc: $hits"; exit 1
  fi
done
echo "PASS no card-data-like column names in ${#SERVICES[@]} databases"
if [[ "${1:-}" == "--concurrency" ]]; then
  echo "--- concurrency"
  "$HERE/concurrency.sh" "$NAME"
fi
echo "all schemas and invariant tests passed"
