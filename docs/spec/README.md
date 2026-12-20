# CommerceOS Specification — Index

> The specification is the source of truth while CommerceOS is built. Code that disagrees with the spec is a bug in one of them; fix whichever is wrong, in the same PR.
> Evidence labels used everywhere: **[FACT]**, **[HYPOTHESIS]**, **[TO VERIFY]**, and for numbers **[MEASURED: hardware, dataset, commit]** vs **[TARGET]**. No benchmark number appears without one of the last two labels.

## Status

| Batch | Parts | Status |
|---|---|---|
| A | 00 Critical evaluation · 01 Product strategy · Glossary · Money & rounding · Clean-room policy | **Draft v0.1** |
| B | 05 Domain model · 08 Database design · 02 User workflows (+ validated SQL in `db/`) | **05: Draft v0.2** (commerce contexts, B1; corrected in B3) · 08: **Draft v0.2** and `db/`, commerce schemas in B2, corrected in B3 · 02: **Draft v0.2**, commerce workflows WF-20–41 (B3 complete) |
| C | 03 Functional requirements · 04 Non-functional requirements · 09 API design | Not started |
| D | 06 System architecture · 07 Technology stack · 10 Distributed systems · 11 Design patterns | Not started |
| E | 12 AI engineering · 13 Security architecture · 14 DevOps & cloud | Not started |
| F | 15 Testing · 16 Observability & operations · 17 Performance engineering | Not started |
| G | 18 Repository · 19 ADRs · 20 Roadmap · 21 Design-review exercises · 22 Portfolio · closing summary | Not started |

Batches are written foundations-first: later parts reference the glossary, domain model and schema rather than redefining them.

## Documents

| # | Document | Purpose |
|---|---|---|
| 00 | [Critical evaluation](00-critical-evaluation.md) | Why payout reconciliation, competitive picture, differentiation thesis, validation gates |
| 01 | [Product strategy](01-product-strategy.md) | Vision, users, personas, alternatives, licensing, adoption, metrics, risks, assumptions |
| — | [Glossary](glossary.md) | Ubiquitous language — normative for code, API, schema, UI |
| — | [Money, currency, rounding & time](money-and-rounding.md) | Normative correctness rules for all three languages |
| — | [Clean-room policy](clean-room-policy.md) | IP boundary for contributions |
| 02 | [User workflows](02-user-workflows.md) | WF-01..WF-41: actors, flows, failures, measurable acceptance criteria |
| 03 | Functional requirements | *Batch C* |
| 04 | Non-functional requirements | *Batch C* |
| 05 | [Domain-driven design](05-domain-model.md) | Bounded contexts → services, aggregates, invariants, events, sagas |
| 06 | System architecture | *Batch D* |
| 07 | Technology stack | *Batch D* |
| 08 | [Database design](08-database-design.md) | Postgres per service (DDL in [`db/`](../../db), validated), DynamoDB, Redis, ClickHouse, object store |
| 09 | API design | *Batch C* |
| 10 | Distributed systems engineering | *Batch D* |
| 11 | Design patterns | *Batch D* |
| 12 | AI engineering | *Batch E* |
| 13 | Security architecture | *Batch E* |
| 14 | DevOps and cloud | *Batch E* |
| 15 | Testing strategy | *Batch F* |
| 16 | Observability and operations | *Batch F* |
| 17 | Performance engineering | *Batch F* |
| 18 | Open-source repository | *Batch G* |
| 19 | Architecture decision records (`docs/adr/`) | *Batch G* |
| 20 | Implementation roadmap | *Batch G* |
| 21 | Technical leadership practice | *Batch G* |
| 22 | Portfolio and resume strategy | *Batch G* |

## Coverage map — where each competency does real work

Every technology must answer "why here?" with a product need. This map is maintained as parts are written; each row links to the parts that justify it. Architecture decision (2026-12-19): full event-driven service architecture from day one — nothing on this map is deferred.

| Competency | Where it does real work | Proof artifact | Spec part |
|---|---|---|---|
| System design / solutions architecture | Eight services aligned to bounded contexts; content-addressed snapshot pipeline; Compose and Kubernetes deployment modes from the same images; merchant integration playbook | C4 diagrams; context map; integration playbook | 05, 06, 14 |
| TypeScript (NestJS, React) | API gateway + identity/tenancy; exceptions & workflow service (state machines, approval sagas); outbox relay library; React review console with run diffs | Services; OpenAPI-generated TS SDK | 06, 07, 09 |
| Go | Ingestion service (streaming parsers, Parquet writer); reconciliation engine (partitioned, deterministic matching); webhook dispatcher (high fan-out delivery, per-endpoint circuit breakers); `cos` CLI sharing the engine library | Engine benchmarks; pprof profiles; CLI release | 06, 07, 17 |
| Python (FastAPI) | AI investigation service; evaluation harness; analytics projector (events → ClickHouse); synthetic data generator; Python SDK | Eval reports; generator; published eval dataset | 07, 12, 15 |
| SQL (PostgreSQL) | Database per service: append-only financial tables, RLS tenant isolation, `SKIP LOCKED` job claiming, monthly partitioning, exclusion and CHECK constraints, window-function candidate search, outbox/inbox tables | Schemas + migrations; `EXPLAIN ANALYZE` reports | 08, 17 |
| NoSQL | DynamoDB single-table design for idempotency keys and cross-service inbox de-duplication; Redis for rate limiting, live run progress (pub/sub) and leader election with fencing tokens; ClickHouse analytics read model (CQRS); S3 Parquet snapshots | Access-pattern tables; load tests per store | 08, 10, 17 |
| Distributed systems | Redpanda event backbone; transactional outbox per service; idempotent consumers; partitioned engine work with per-key ordering; sagas with compensation and unknown-outcome handling; backpressure; DLQs; late/duplicate/out-of-order provider webhooks | Failure-injection and chaos reports | 05, 10, 15 |
| Microservices | Database-per-service; event contracts with schema evolution rules; gRPC for the few synchronous queries; independent scaling (KEDA on consumer lag, HPA on APIs) | Event catalogue; contract tests between services | 05, 06, 10 |
| Design patterns | Strategy, Adapter + ACL, Specification, State machine, Outbox/Inbox, Saga, Circuit breaker, Bulkhead, Decorator, Facade, CQRS | Pattern catalogue with "when not to use" | 11 |
| DevOps / cloud | GitHub Actions (path-filtered, 3 languages); Terraform (VPC, EKS, RDS, ElastiCache, DynamoDB, S3); Helm; Argo CD GitOps; Argo Rollouts canaries; expand/contract migrations; cosign + SBOM; Trivy; k3d + LocalStack in CI | Pipelines; Terraform modules; rollback drill report; recorded AWS costs | 14, 16 |
| AI engineering | Read-only, permission-checked tools; citation verification; structured output; injection defence; provider abstraction; cost/latency tracking; human approval for actions | Eval report: grounding, hallucination, cost per investigation | 12, 15 |
| Performance | k6 for APIs; Go benchmarks; consumer-lag and throughput tests per service; reproducible dataset generator | Benchmark + load-test reports (measured, with hardware) | 17 |
| Technical leadership | 15+ ADRs, RFC process, design-review exercises, contributor governance, postmortems from real drills | `docs/adr`, `docs/rfc`, postmortems | 19, 21, 22 |
