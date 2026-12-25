#!/usr/bin/env bash
# Runs the analytics integration tests against a throwaway ClickHouse with the real DDL (db/nosql/clickhouse)
# and a throwaway Kafka broker, for the tests that run the service as a process. Everything runs in containers
# on a private network that is removed on exit; nothing is published on the host. The sources are copied into the
# Python container and installed there from uv.lock, so no host binaries leak in. Its clock is six hours off UTC on
# purpose: a report must not depend on the machine's time zone.
#
#   services/analytics/scripts/integration.sh [pytest args]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
CLICKHOUSE_IMAGE="${CLICKHOUSE_IMAGE:-clickhouse/clickhouse-server:25.8}"
KAFKA_IMAGE="${KAFKA_IMAGE:-apache/kafka:3.9.1}"
UV_IMAGE="${UV_IMAGE:-ghcr.io/astral-sh/uv:0.9.30-python3.13-bookworm-slim}"
NET="commerceos-analytics-it-$$"
CH="commerceos-analytics-ch-$$"
KAFKA="commerceos-analytics-kafka-$$"

cleanup() {
  docker stop -t 2 "$CH" "$KAFKA" >/dev/null 2>&1 || true
  docker network remove "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

wait_for() {  # name command...
  local name="$1"; shift
  for _ in $(seq 1 90); do
    if docker exec "$name" "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "$name did not become ready" >&2; docker logs "$name" 2>&1 | tail -20 >&2; exit 1
}

docker network create "$NET" >/dev/null
docker run --rm -d --name "$CH" --network "$NET" --memory 1g --ulimit nofile=65536:65536 \
  -e CLICKHOUSE_USER=integration -e CLICKHOUSE_PASSWORD=integration -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 \
  "$CLICKHOUSE_IMAGE" >/dev/null
docker run --rm -d --name "$KAFKA" --network "$NET" --memory 768m \
  -e KAFKA_HEAP_OPTS="-Xms256m -Xmx256m" -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_LISTENERS="PLAINTEXT://:9092,CONTROLLER://:9093" \
  -e KAFKA_ADVERTISED_LISTENERS="PLAINTEXT://$KAFKA:9092" \
  -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP="CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT" \
  -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER -e KAFKA_CONTROLLER_QUORUM_VOTERS="1@localhost:9093" \
  -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 \
  -e KAFKA_AUTO_CREATE_TOPICS_ENABLE=false "$KAFKA_IMAGE" >/dev/null
wait_for "$CH" clickhouse-client --user integration --password integration --query "SELECT 1"
wait_for "$KAFKA" /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list
echo "server: ClickHouse $(docker exec "$CH" clickhouse-client --user integration --password integration --query "SELECT version()")"

docker run --rm --network "$NET" -v "$ROOT":/src:ro -v commerceos-uv-cache:/root/.cache/uv \
  -e ANALYTICS_TEST_CLICKHOUSE_HOST="$CH" -e ANALYTICS_TEST_KAFKA_BROKERS="$KAFKA:9092" \
  -e ANALYTICS_TEST_DDL=/src/db/nosql/clickhouse -e UV_LINK_MODE=copy -e UV_PROJECT_ENVIRONMENT=/venv \
  -e PYTHONDONTWRITEBYTECODE=1 -e TZ=TEST-6 "$UV_IMAGE" bash -euo pipefail -c '
    mkdir -p /work/services /work/contracts/gen
    cp -r /src/contracts/gen/py /work/contracts/gen/py
    cp -r /src/services/analytics /work/services/analytics
    cd /work/services/analytics
    uv sync --locked --quiet
    uv run --no-sync pytest tests/integration "$@"
  ' integration "$@"
