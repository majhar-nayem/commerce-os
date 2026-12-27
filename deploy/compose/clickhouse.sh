#!/bin/bash
# Brings analytics' ClickHouse to what the code needs, at every start: its database, the schema files it
# does not have yet, and its two logins: one that reads a tenant's rows, one that writes them. ClickHouse
# has no transaction around a file, so one that was cut off halfway is noticed, not repeated.
set -euo pipefail

sql() { clickhouse-client --host clickhouse --user stack --database "$1" --multiquery "${@:2}"; }
again() {
  echo "$1. This stack is for trying things out: start it with new data," >&2
  echo "  docker compose -p commerceos down -v" >&2
  exit 1
}

sql default --query "CREATE DATABASE IF NOT EXISTS stack; CREATE DATABASE IF NOT EXISTS analytics;
  CREATE TABLE IF NOT EXISTS stack.migrations (name String, sha256 String, finished Bool, at DateTime DEFAULT now()) ENGINE = MergeTree ORDER BY (name, finished)"

for file in /ddl/*.sql; do
  name=${file##*/}
  sum=$(sha256sum "$file" | cut -d' ' -f1)
  was=$(sql stack --query "SELECT concat(argMax(sha256, finished), ' ', max(finished)) FROM migrations WHERE name = '$name' HAVING count() > 0")
  case "$was" in
    "$sum true") continue ;;
    *" true") again "$name changed after it was applied" ;;
    ?*) again "$name was applied only in part" ;;
  esac
  sql stack --query "INSERT INTO migrations (name, sha256, finished) VALUES ('$name', '$sum', false)"
  sql analytics < "$file"
  sql stack --query "INSERT INTO migrations (name, sha256, finished) VALUES ('$name', '$sum', true)"
  echo "analytics: $name"
done

login() {
  sql default <<SQL
CREATE USER IF NOT EXISTS $1 IDENTIFIED BY '$3';
ALTER USER $1 IDENTIFIED BY '$3';
GRANT $2 TO $1;
SET DEFAULT ROLE $2 TO $1;
SQL
}
login analytics_reader analytics_api "$ANALYTICS_API_DATABASE_PASSWORD"
login analytics_writer analytics_projector "$ANALYTICS_PROJECTOR_DATABASE_PASSWORD"
