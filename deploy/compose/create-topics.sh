#!/bin/bash
# The topics the stack uses. platform.tenancy.v1 keeps everything: each service's copy of who may do
# what is built by reading it from the start.
set -euo pipefail
topic() {
  /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --create --if-not-exists --topic "$1" \
    --partitions 3 --replication-factor 1 --config "retention.ms=$2"
}
topic platform.tenancy.v1 -1
topic platform.audit.v1 604800000
topic ingestion.imports.v1 604800000
topic ingestion.records.v1 604800000
topic recon.runs.v1 604800000
topic exceptions.v1 604800000
topic orders.v1 604800000
topic payments.v1 604800000
topic pricing.v1 604800000
