#!/usr/bin/env bash
# Runs the edge's integration tests against a throwaway Redis. Everything runs in containers on a
# private network that is removed on exit; nothing is published on the host.
#
#   services/edge/scripts/integration.sh [vitest args]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
REDIS_IMAGE="${REDIS_IMAGE:-redis:8}"
NODE_IMAGE="${NODE_IMAGE:-node:24}"
NET="commerceos-edge-it-$$"
REDIS="commerceos-edge-redis-$$"

cleanup() {
  docker stop "$REDIS" >/dev/null 2>&1 || true
  docker network remove "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$NET" >/dev/null
docker run --rm -d --name "$REDIS" --network "$NET" "$REDIS_IMAGE" >/dev/null
ready=0
for _ in $(seq 1 60); do
  if [ "$(docker exec "$REDIS" redis-cli ping 2>/dev/null)" = PONG ]; then ready=1; break; fi
  sleep 0.5
done
(( ready )) || { echo "redis did not become ready" >&2; exit 1; }

docker run --rm --network "$NET" \
  -v "$ROOT":/src:ro -v commerceos-pnpm-store:/pnpm-store \
  -e EDGE_TEST_REDIS_URL="redis://$REDIS:6379" \
  "$NODE_IMAGE" bash -euo pipefail -c '
    mkdir /work
    cd /src
    tar --exclude=node_modules --exclude=dist --exclude="*.tsbuildinfo" -cf - \
      package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json services/edge | tar -xf - -C /work
    cd /work
    npm install --global --silent --no-fund --no-audit pnpm@9.15.9
    pnpm config set store-dir /pnpm-store >/dev/null
    pnpm install --frozen-lockfile --ignore-scripts --reporter=silent
    cd services/edge
    pnpm exec tsc -p tsconfig.check.json
    pnpm exec vitest run "$@"
  ' integration "$@"
