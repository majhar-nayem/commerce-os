#!/usr/bin/env bash
# Validates the NoSQL designs (Part 08 §8.18-§8.20, §8.24) against real engines in throwaway containers,
# one store at a time so OpenSearch's heap does not stack with the others. Each store's container is
# removed when its tests finish, or on exit.
#
#   ./db/validate-nosql.sh                        # every store
#   ./db/validate-nosql.sh dynamodb redis         # some stores
#   ./db/validate-nosql.sh --concurrency          # also run the race tests (CONCURRENCY_WORKERS, default 40)
#
# Tests are Python (db/nosql, run with uv). Containers bind to a random localhost port only.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MARK=(-m "not race")
STORES=()
for arg in "$@"; do
  case "$arg" in
    --concurrency) MARK=() ;;
    dynamodb|redis|opensearch|clickhouse) STORES+=("$arg") ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done
(( ${#STORES[@]} )) || STORES=(dynamodb redis opensearch clickhouse)

DYNAMODB_IMAGE="${DYNAMODB_IMAGE:-amazon/dynamodb-local:latest}"
REDIS_IMAGE="${REDIS_IMAGE:-redis:8}"
OPENSEARCH_IMAGE="${OPENSEARCH_IMAGE:-opensearchproject/opensearch:3}"
CLICKHOUSE_IMAGE="${CLICKHOUSE_IMAGE:-clickhouse/clickhouse-server:25.8}"

CURRENT=""
cleanup() { [[ -n "$CURRENT" ]] && docker rm -f "$CURRENT" >/dev/null 2>&1 || true; }
trap cleanup EXIT

wait_for() {  # description command...
  local what="$1"; shift
  for _ in $(seq 1 120); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "$what did not become ready" >&2; docker logs "$CURRENT" 2>&1 | tail -20 >&2; exit 1
}

host_port() { docker port "$CURRENT" "$1/tcp" | head -1 | sed 's/.*://'; }

run_tests() {  # store env-assignment
  echo "--- tests: $1"
  env "$2" CONCURRENCY_WORKERS="${CONCURRENCY_WORKERS:-40}" \
    uv run --quiet --project "$HERE/nosql" pytest -q -p no:cacheprovider ${MARK[@]+"${MARK[@]}"} "$HERE/nosql/tests"
}

for store in "${STORES[@]}"; do
  CURRENT="commerceos-nosql-$store-$$"
  case "$store" in
    dynamodb)
      docker run -d --rm --name "$CURRENT" -p 127.0.0.1::8000 "$DYNAMODB_IMAGE" \
        -jar DynamoDBLocal.jar -inMemory -sharedDb -disableTelemetry >/dev/null   # telemetry is on by default
      url="http://127.0.0.1:$(host_port 8000)"
      wait_for "DynamoDB Local" curl -s -o /dev/null "$url"
      echo "server: DynamoDB Local $(docker image inspect -f '{{index .RepoDigests 0}}' "$DYNAMODB_IMAGE")"   # no version API
      run_tests dynamodb "DYNAMODB_URL=$url" ;;
    redis)
      docker run -d --rm --name "$CURRENT" -p 127.0.0.1::6379 "$REDIS_IMAGE" >/dev/null
      wait_for "Redis" docker exec "$CURRENT" redis-cli ping
      echo "server: Redis $(docker exec "$CURRENT" redis-cli info server | sed -n 's/^redis_version://p' | tr -d '\r')"
      run_tests redis "REDIS_URL=redis://127.0.0.1:$(host_port 6379)/0" ;;
    opensearch)
      docker run -d --rm --name "$CURRENT" -p 127.0.0.1::9200 -e discovery.type=single-node \
        -e DISABLE_SECURITY_PLUGIN=true -e DISABLE_INSTALL_DEMO_CONFIG=true \
        -e OPENSEARCH_JAVA_OPTS="-Xms1g -Xmx1g" "$OPENSEARCH_IMAGE" >/dev/null
      url="http://127.0.0.1:$(host_port 9200)"
      wait_for "OpenSearch" curl -sf "$url/_cluster/health?wait_for_status=yellow&timeout=1s"
      echo "server: OpenSearch $(curl -s "$url" | sed -n 's/.*"number" *: *"\([^"]*\)".*/\1/p')"
      run_tests opensearch "OPENSEARCH_URL=$url" ;;
    clickhouse)
      docker run -d --rm --name "$CURRENT" -p 127.0.0.1::8123 -e CLICKHOUSE_USER=validate \
        -e CLICKHOUSE_PASSWORD=validate -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 "$CLICKHOUSE_IMAGE" >/dev/null
      url="http://validate:validate@127.0.0.1:$(host_port 8123)"
      wait_for "ClickHouse" curl -sf "$url/ping"
      echo "server: ClickHouse $(curl -s "$url/?query=SELECT+version()")"
      run_tests clickhouse "CLICKHOUSE_URL=$url" ;;
  esac
  docker rm -f "$CURRENT" >/dev/null 2>&1 || true
  CURRENT=""
done
echo "all NoSQL designs validated: ${STORES[*]}"
