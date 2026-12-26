#!/bin/bash
# The topics the stack uses. platform.tenancy.v1 and catalog.products.v1 keep everything: each
# service's copy of who may do what, and of what there is to sell, is built by reading them from the start.
set -euo pipefail
topic() {
  /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --create --if-not-exists --topic "$1" \
    --partitions 3 --replication-factor 1 --config "retention.ms=$2"
}
topic platform.tenancy.v1 -1
topic platform.audit.v1 604800000
topic platform.customers.v1 604800000
topic ingestion.imports.v1 604800000
topic ingestion.records.v1 604800000
topic recon.runs.v1 604800000
topic exceptions.v1 604800000
topic orders.v1 604800000
topic payments.v1 604800000
topic pricing.v1 604800000
topic catalog.products.v1 -1
topic inventory.stock.v1 604800000
topic checkout.v1 604800000
topic orders.commands.v1 604800000
topic payments.commands.v1 604800000
topic fulfilment.v1 604800000
topic support.tickets.v1 604800000
