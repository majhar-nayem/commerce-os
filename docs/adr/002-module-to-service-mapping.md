# ADR-002 — Map 18 product modules onto 15 deployable services

- **Status:** accepted
- **Date:** 2026-12-20
- **Deciders:** majhar-nayem

## Context

On 2026-12-20 the product scope widened from payout reconciliation to a full commerce platform with reconciliation built in (Part 00 §9). The product now has 18 modules: catalog, search, pricing & promotions, tax, inventory, cart & checkout, payments, orders, fulfilment, returns, customers, support, notifications, reconciliation, AI, analytics, storefront and admin.

Splitting one service per module is the common failure mode of microservice designs. It produces:

- chatty synchronous calls between services that must change together;
- distributed transactions where one local transaction would do;
- more deployables than the team can own.

The right number of services comes from consistency boundaries and change patterns, not from the feature list.

## Decision

Modules are grouped into services by four tests, applied in order:

1. **Consistency.** Data that must change atomically to keep an invariant true lives in one service.
2. **Load profile.** Very different scaling or latency needs warrant a split: a hot, contended write path; CPU-bound batch work; a latency-critical read path.
3. **Security scope.** Data or credentials that raise the compliance scope (money movement, PCI) get their own boundary, so everything else stays out of scope.
4. **Change cadence and ownership.** Areas that change for different reasons and could be owned by different teams are split. Areas that always change together are merged.

| Service | Modules | Language | Deciding test |
|---|---|---|---|
| `platform` | Identity, tenancy, **customers**, audit | NestJS | (1) staff and customer identities share authentication, sessions and GDPR erasure |
| `catalog` | Catalog + search indexer | Go | (1)+(2) search is a projection of the catalog (a CQRS read model in OpenSearch), rebuilt from catalog events |
| `pricing` | Pricing, promotions, **tax** | TypeScript | (1) one quote must apply price lists, discounts and tax together and deterministically. Split across services, a quote would need a distributed read with no consistent snapshot |
| `inventory` | Stock and reservations | Go | (2) a hot, contended write path; the oversell invariant needs a single owner |
| `checkout` | Cart + checkout orchestrator | TypeScript | (2)+(4) short-lived, high-churn state; owns the checkout saga |
| `payments` | Payment intents, provider adapters, provider actions | Go | (3) the only service holding write-scoped provider credentials (ADR-003) |
| `orders` | Orders + **returns** | TypeScript | (1) returns, refund totals and order balances share invariants (refunded ≤ captured) |
| `fulfilment` | Shipping rates, shipments, carriers | Go | (4) separate lifecycle; owns carrier integrations |
| `support` | Tickets, SLAs, help centre | NestJS | (4) different users (agents), a different UI cadence and different retention rules |
| `dispatcher` | Outbound webhooks + **notifications** | Go | (1) the same "deliver reliably, sign, retry, record attempts" mechanism |
| `ingestion` | Connectors, canonical records | Go | unchanged (reconciliation core) |
| `recon` | Matching engine, runs | Go | unchanged |
| `exceptions` | Exception workflow | TypeScript | unchanged |
| `ai` | Investigation, semantic search, recommendations, support drafts | Python | (2)+(3) GPU and LLM egress isolated; read-only towards every other service |
| `analytics` | Projector + query API | Python | (2) ClickHouse read models; never a system of record |

That is **15 services**; `ai` and `analytics` are separate services with separate stores. `storefront` (Next.js) and `console` (React) are applications, not services: they own no data.

Merged on purpose:

- tax into pricing;
- returns into orders;
- notifications into dispatcher;
- customers into platform;
- search into catalog (as a separate *deployment*, `catalog-indexer`, of the same service).

## Alternatives considered

| Option | Why not |
|---|---|
| One service per module (18) | A distributed transaction between orders and returns; a three-hop quote (pricing → promotions → tax) on the checkout critical path; four extra on-call surfaces with no independent scaling need |
| A commerce monolith next to the reconciliation services | Fails ADR-001 and the portfolio goal. It also mixes the PCI-sensitive payment path with everything else |
| `returns` as its own service | Every return reads and writes order balances. Splitting them would turn INV-O-3 (refunded ≤ captured) into a saga for no gain |

## Consequences

- **Workload:** 15 services plus 2 applications: more than the 7 services and 1 application of the reconciliation-only design, but each has a written reason to exist.
- **Service size:** `pricing` and `orders` are larger than average. Their internal modules are kept separable (hexagonal layout, one package per module), so a later split is a deployment change, not a rewrite.
- **Event contracts:** published language between the commerce services follows the same envelope, outbox and topic rules as the reconciliation services (Part 05 §5.9).

## Revisit when

- **Promotions** changes far more often than pricing and causes releases that would otherwise not happen. Split it out.
- **Returns** gains its own logistics workflow (warehouse grading, refurbishment). Re-check whether it belongs with fulfilment.
- **Support** needs to run for non-CommerceOS stores. It would then become a separately packaged product.
