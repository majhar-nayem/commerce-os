# ADR-003 — The payments service is the only service that moves money

- **Status:** accepted
- **Date:** 2026-12-20
- **Deciders:** majhar-nayem

## Context

In the reconciliation-only design (Part 05, batch B), **`ingestion` executed provider actions** (refunds). It already held provider credentials for data sync. The trade-off table said to revisit this "when a second action type appears".

The commerce scope brings many more money-moving actions:

- authorise, capture and void for checkout;
- partial capture on shipment;
- refunds from returns, from support and from reconciliation exceptions.

Two services holding provider credentials, both able to move money, doubles the attack surface and splits idempotency across two stores.

## Decision

1. **`payments` is the only service that calls a provider's write API.** Every money-moving action goes through a `PaymentIntent` (authorise, capture, void) or a `Refund` aggregate owned by `payments`. These are requested over `payments.commands.v1` or the `payments` gRPC API, each with an idempotency key.
2. **`ingestion` keeps read-only provider credentials** (for example Stripe restricted keys with read scopes), used for balance-transaction and payout sync. Its `ProviderAction` aggregate and the `provider_actions` table move to `payments` in batch B2.
3. **Reconciliation's `refund_customer` resolution** now sends a `RequestRefund` command to `payments`, not to `ingestion`. *Updated 2026-12-20 (B3 workflow review):* that holds for orders from external platforms; for an order placed in CommerceOS it sends `RequestOrderRefund` to `orders`, which splits the refund across tenders and asks `payments` per card tender (Part 05 §5.7.6). Saga S3 keeps its unknown-outcome rules unchanged. The refund is confirmed when it appears as a provider transaction in a later import.
4. **Card data never reaches CommerceOS servers.** Payment details are collected by the provider's hosted fields or hosted page; `payments` handles only provider tokens and intent IDs. This keeps the deployment eligible for PCI DSS SAQ-A **[TO VERIFY with current PCI DSS v4.x SAQ-A eligibility criteria before any production claim]**.

## Alternatives considered

| Option | Why not |
|---|---|
| Keep provider actions in `ingestion` and add payment intents there | One service would need both read sync and money-moving write credentials. The highest-risk capability would be mixed with high-volume file parsing |
| A provider action in each calling service (orders refunds, support refunds) | Several holders of write credentials, idempotency spread across several stores, and no single place to enforce approval |
| A separate `actions` service next to `payments` | Two services that both talk to the provider's write API about the same payment |

## Consequences

- **Least privilege:** a compromised `ingestion` (it parses untrusted files) cannot move money.
- **One home for money-moving rules:** idempotency, approval checks and unknown-outcome handling live in one service, and the threat model (Part 13) has one place to focus.
- **New dependency for reconciliation:** the money-moving step of the reconciliation core now depends on `payments`. Standalone (reconciliation-only) installs run `payments` with **no checkout features enabled**, purely as the action executor. That costs one extra deployable in that mode.
- **Migration:** move `ingestion.provider_actions` to `payments.refunds`, and move the ingestion tests "one provider action per resolution" to `payments` (batch B2).

## Revisit when

A provider offers no read-only credential scope. That provider's sync then needs a write-capable key, which must be documented as an exception in the threat model.
