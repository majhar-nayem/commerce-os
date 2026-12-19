# Architecture Decision Records

One file per decision, numbered in the order the decisions were made, never renumbered. A superseded record stays in place with its status changed and a link to the record that replaces it.

Format: **Context → Decision → Alternatives considered → Consequences → Revisit when.** Status is one of `proposed`, `accepted`, `superseded by ADR-NNN`, `deprecated`.

| ADR | Title | Status | Date |
|---|---|---|---|
| [001](001-event-driven-services-from-day-one.md) | Event-driven services from day one | accepted | 2026-12-19 |
| [002](002-module-to-service-mapping.md) | Map 18 product modules onto 15 deployable services | accepted | 2026-12-20 |
| [003](003-payments-owns-money-movement.md) | The payments service is the only service that moves money | accepted | 2026-12-20 |

The full set of at least 15 ADRs is written in batch G (Part 19). Records 001–003 exist earlier because the domain model already depends on them.
