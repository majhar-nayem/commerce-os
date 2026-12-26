#!/usr/bin/env bash
# Runs the browser tests against the running stack (deploy/compose/up.sh), in Playwright's own image
# on the host's network. They change the stack's data: they need it fresh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
IMAGE="${PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v1.66.1-noble}"
DEMO_PASSWORD="$(sed -n 's/^DEMO_PASSWORD=//p' "$ROOT/deploy/compose/.env")"
export DEMO_PASSWORD

docker run --rm --init --network host --ipc host -e DEMO_PASSWORD -e CI \
  -v "$ROOT":/src:ro -v commerceos-pnpm-store:/pnpm-store "$IMAGE" bash -euo pipefail -c '
    mkdir /work && cd /src
    tar --exclude=node_modules --exclude=dist -cf - package.json pnpm-workspace.yaml pnpm-lock.yaml \
      tsconfig.base.json libs/ts contracts/gen/ts apps/console | tar -xf - -C /work
    cd /work
    npm install --global --silent --no-fund --no-audit pnpm@9.15.9
    pnpm config set store-dir /pnpm-store >/dev/null
    pnpm install --frozen-lockfile --ignore-scripts --reporter=silent --filter "@commerceos/console..."
    cd apps/console && pnpm exec playwright test'
