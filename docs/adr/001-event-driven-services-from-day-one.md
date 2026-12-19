# ADR-001 — Event-driven services from day one

- **Status:** accepted
- **Date:** 2026-12-19
- **Deciders:** majhar-nayem

## Context

CommerceOS has two goals that pull in opposite directions (Part 00 §6):

- **As a product**, the smallest thing that works is a modular monolith with one Postgres database.
- **As a flagship portfolio project**, it must show distributed-systems, DevOps and polyglot (TypeScript, Go, Python; SQL and NoSQL) skill in real, running code, not in diagrams.

An earlier draft proposed a "lite" profile: one process for small installs, with services split only at scale. The project owner rejected it. Building every distributed mechanism for real is the point of the project, and a lite profile would leave the hardest parts (outbox relay, sagas, partitioned consumers, independent scaling) untested until some unspecified future.

## Decision

Build CommerceOS as **event-driven services aligned to bounded contexts from the first release**:

- **Database:** each service owns its own Postgres database, and no service reads another's.
- **State changes:** published through a **transactional outbox** to Redpanda (Kafka API).
- **Consumers:** idempotent, using an inbox keyed on event ID.
- **Synchronous calls:** limited to a small set of gRPC queries and one gRPC command (`RecordManualDirective`).
- **Multi-step business processes:** sagas, either choreographed or orchestrated, with compensation.
- **Packaging:** the same images run under Docker Compose (evaluation) and Kubernetes via Helm (production).

Judgement is shown *inside* this architecture rather than by avoiding it:

- services follow bounded contexts, not technologies;
- every store is chosen by access pattern, and the rejected alternatives are documented;
- every distributed mechanism exists because a named failure mode needs it.

## Alternatives considered

| Option | Why not |
|---|---|
| Modular monolith | Simplest to run, but it would not exercise the distributed mechanisms the project exists to demonstrate. Boundaries would also erode without a process boundary to enforce them. |
| Lite profile + scale profile | Two architectures to keep correct. The lite path would get all the real-world use, and the scale path would rot. |
| Microservices with synchronous REST everywhere | Temporal coupling: one slow service stalls a whole request chain, and retries amplify load. |

## Consequences

**Benefits**
- Services scale independently. CPU-heavy reconciliation runs on KEDA-scaled workers, separate from the latency-sensitive checkout path.
- Each service can be released on its own schedule.
- Failures are isolated.
- Every distributed-systems pattern on the coverage map exists in working, tested code.

**Costs**
- Operational complexity: many deployables, a broker, contract versioning.
- Eventual consistency, which the UI must show honestly.
- A higher barrier for contributors.

**Mitigations**
- One-command `docker compose up`.
- The standalone `cos` CLI, which needs no services at all.
- Protobuf contracts with `buf breaking` in CI.
- A per-language quickstart in each service directory.

## Revisit when

Operating cost dominates for self-hosters and design partners report that the Compose install is too heavy. At that point, consider shipping a single-binary bundle of the Go services, without changing the service boundaries.
