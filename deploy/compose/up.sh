#!/usr/bin/env bash
# Builds and starts the stack and fills it with demo data.
#
#   deploy/compose/up.sh            start (or update) it
#   docker compose -p commerceos down -v   stop it and delete its data
set -euo pipefail
cd "$(dirname "$0")"

# Secrets are made here, for this machine only, and never leave it. What is there already is kept.
umask 077
touch .env
for name in POSTGRES_PASSWORD {PLATFORM,INGESTION,RECON,EXCEPTIONS}_DATABASE_PASSWORD {PLATFORM,INGESTION,RECON,EXCEPTIONS}_GATEWAY_TOKEN \
  PLATFORM_BOOTSTRAP_TOKEN PLATFORM_API_KEY_PEPPER INGESTION_HASH_KEY EDGE_SESSION_KEY CONSOLE_CLIENT_SECRET DEMO_PASSWORD; do
  grep -q "^$name=" .env || echo "$name=$(openssl rand -hex 32)" >> .env
done

docker compose build
docker compose up -d --remove-orphans
docker compose run --rm seed

echo
echo "The console is at http://localhost:3000"
echo "Sign in as amina (admin), rahim (reconciler) or farida (approver)."
echo "Their password is DEMO_PASSWORD in $PWD/.env"
