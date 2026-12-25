# Tenancy replica

Every service decides for itself who may do what, from its own copy of merchants, roles, provider accounts
and tenant settings (Part 05, Part 08 §8.3). This small program keeps that copy up to date. Without it a
service knows no roles and refuses everyone.

```
platform ──► platform.tenancy.v1 ──► tenancy-replica (one per service) ──► that service's replica_* tables
```

Run one next to every service that has a PostgreSQL database, except platform, which keeps the originals.
It is one image: `TENANCY_REPLICA_SERVICE` names the service and with it the consumer group
(`orders.tenancy-replica`), so each service reads the whole topic at its own pace. More than one instance
per service is safe.

## What protects what

- **Any order, any number of times.** Each event is one row's whole state at one version, and only a higher
  version is written.
- **A revoked role stays revoked.** No later version brings a binding back; a new grant has a new ID.
- **A damaged event never widens access.** A binding without a merchant covers the whole tenant, so the
  merchant in the event must equal the one in its envelope. Events not from platform are refused.
- **A revocation is never lost.** While the database fails, the event is retried and everything behind it
  waits.
- **A restored backup catches up by itself.** The reading position is stored in the same database and the
  same transaction as the rows (`replica_positions`), and decides where reading starts; Kafka's own offsets
  only show the lag. When the database jumps back under a running instance, the instance notices within
  seconds, exits, and on restart reads what is missing, revocations included.
- **An event the tables refuse waits.** It means this service's migrations are behind platform's, and
  skipping it could leave a suspended merchant active. The instance turns unhealthy and tries again until
  the migration has run. Meanwhile nothing else reaches this service either, other tenants' revocations
  included, so run the services' migrations before platform sends new values. Only events that cannot be
  read at all are skipped, with an error in the log.
- **A topic created again is read from its start.** The position belongs to Kafka's topic ID. A broker that
  gives topics no ID cannot tell, so clear `replica_positions` after replacing the topic there.

A change reaches a service within its consumer's lag, not at once: until then a revoked person keeps access
there.

## Configuration

| Variable | Meaning |
|---|---|
| `TENANCY_REPLICA_SERVICE` | the service this feeds, such as `orders` |
| `TENANCY_REPLICA_DATABASE_URL` | that service's database, as a login in `svc_maintenance` |
| `TENANCY_REPLICA_KAFKA_BROKERS` | comma-separated |
| `TENANCY_REPLICA_HTTP_ADDR` | `/healthz` and `/readyz`; default `:8080` |

`/readyz` fails when for 30 seconds nothing was applied and no check passed: the instance is a member of its
group, and broker and database answer. The process is not ready before its first check, and must be restarted
when it exits, as Kubernetes does.

## Tests

```
go test ./services/tenancy-replica/...             # decoding, inside a Go 1.27 container
services/tenancy-replica/scripts/integration.sh    # PostgreSQL 18 and an in-process Kafka broker
```

The integration tests cover every fact, shuffled and repeated events, revocation, bad events, a database
that refuses writes with a restart in between, a restored database, failing connections, two instances and
positions per service.

## Open

- **The topic must keep everything.** A new service, or one that lost its database, reads from the start.
  Records are keyed by tenant, so compaction would drop rows. Missing records are logged as an error. A
  snapshot from platform would lift this.
- **Alerts on lag and on skipped events**, and a dead-letter topic. Today both are visible only in logs and
  in the broker's consumer-group lag.
- **Producers are trusted by the envelope's `source`** until the broker enforces who may write to a topic.
- Analytics keeps its own copy in ClickHouse and does not use this program.
