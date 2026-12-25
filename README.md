# CommerceOS

The open-source commerce platform that can prove where every unit of money went: from checkout to bank deposit, explained, replayable and auditable. Catalog, checkout, payments, orders, fulfilment, returns, customers and support, with reconciliation built in.

Adopt the whole store, or run just the reconciliation engine (**CommerceOS Reconcile**: a CLI on CSV exports or a self-hosted service) alongside the store you already have.

> **Status: implementation, service by service.** The specification in [`docs/spec`](docs/spec/README.md) is the source of truth (Batch B3 complete: workflows WF-01..WF-41 cite the SQL and NoSQL tests where a rule is validated). Built so far: [`ingestion`](services/ingestion/README.md) and [`recon`](services/recon/README.md) with the `cos` CLI (Go), the deterministic [matching engine](libs/go/recon), [`exceptions`](services/exceptions/README.md) and [`platform`](services/platform/README.md) (identity, tenancy and the audit chain; TypeScript), [`catalog`](services/catalog/README.md) (products and search; Go + OpenSearch), [`pricing`](services/pricing/README.md) (price lists, tax, promotions, stored value and the deterministic quote engine; TypeScript), [`inventory`](services/inventory/README.md) (stock, reservations and the movement ledger; Go), [`checkout`](services/checkout/README.md) (the purchase saga; TypeScript), [`payments`](services/payments/README.md) (intents, captures and refunds behind a provider port; Go), [`orders`](services/orders/README.md) (orders, cancellations, returns and refunds over split tenders; TypeScript), [`tenancy-replica`](services/tenancy-replica/README.md) (keeps every service's copy of roles, merchants and accounts current; Go), the shared money libraries ([Go](libs/go/money), [TypeScript](libs/ts/money)) and the [event contracts](contracts/proto). Next: fulfilment.

- Specification index: [docs/spec/README.md](docs/spec/README.md)
- Architecture decision records: [docs/adr](docs/adr/README.md) *(ADR-001–003 now; the full set in batch G)*
- License: Apache-2.0 *(LICENSE file added before the repository is made public)*
