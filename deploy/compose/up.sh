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
keep() { grep -q "^$1=" .env || echo "$1=$2" >> .env; }
random() { openssl rand -hex 32; }
services=({PLATFORM,INGESTION,RECON,EXCEPTIONS,CATALOG,PRICING,INVENTORY,CHECKOUT,ORDERS,PAYMENTS,DISPATCHER,SUPPORT,FULFILMENT,AI})
for name in POSTGRES_PASSWORD "${services[@]/%/_DATABASE_PASSWORD}" {PLATFORM,INGESTION,RECON,EXCEPTIONS,CATALOG,PRICING,INVENTORY,CHECKOUT,ORDERS,DISPATCHER,SUPPORT,FULFILMENT,AI,ANALYTICS}_GATEWAY_TOKEN \
  {PRICING,INVENTORY,CHECKOUT,ORDERS,PAYMENTS,SUPPORT,FULFILMENT,AI,ANALYTICS}_SERVICE_TOKEN PLATFORM_BOOTSTRAP_TOKEN PLATFORM_API_KEY_PEPPER \
  PLATFORM_CUSTOMER_KEY PLATFORM_CUSTOMER_LINK_KEY PLATFORM_DISPATCHER_TOKEN INGESTION_HASH_KEY EDGE_SESSION_KEY \
  CLICKHOUSE_PASSWORD ANALYTICS_API_DATABASE_PASSWORD ANALYTICS_PROJECTOR_DATABASE_PASSWORD CARRIER_CREDENTIALS CARRIER_WEBHOOK_SECRET \
  PRICING_GIFT_CARD_KEY CHECKOUT_PII_KEY CHECKOUT_ACCESS_KEY ORDERS_PII_KEY SUPPORT_PII_KEY SUPPORT_LOOKUP_KEY CONSOLE_CLIENT_SECRET DEMO_PASSWORD; do
  keep "$name" "$(random)"
done
for name in DISPATCHER_SECRET_KEY DISPATCHER_ADDRESS_KEY FULFILMENT_PII_KEY FULFILMENT_PICKUP_CODE_KEY; do
  keep "$name" "$(openssl rand -base64 32)"
done
# In Stripe's shape, for the payment sandbox of this stack: they open nothing anywhere else.
keep STOREFRONT_TOKEN "$(random)"
keep SANDBOX_SECRET_KEY "sk_test_$(random)"
keep SANDBOX_WEBHOOK_SECRET "whsec_$(random)"

docker compose build
# The two parts of the seed are services too: payments and fulfilment wait for the accounts of the
# first, and the shop opens after the second. So this ends when all is filled, or fails with them.
docker compose up -d --remove-orphans || { docker compose logs --no-color --tail 40 accounts seed; exit 1; }
docker compose logs --no-color --no-log-prefix --tail 20 seed

echo
echo "The shop is at http://localhost:3001 (code WELCOME10 takes 10% off)."
echo "Its letters, account links among them, arrive at http://localhost:8025 and go nowhere else."
echo "The console is at http://localhost:3000"
echo "Sign in as amina (admin); rahim (reconciler) or farida (approver), for the books of Demo Shop;"
echo "imran (order manager), salma (support agent), nasrin (merchandiser) or jamal (inventory manager),"
echo "for the shop Taant Ghar."
echo "Their password is DEMO_PASSWORD in $PWD/.env"
