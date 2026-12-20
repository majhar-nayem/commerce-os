# 01 — Product Strategy

> Status: **Draft v0.2** (batch A; scope widened in batch B1, 2026-12-20) · Depends on: [00 — Critical evaluation](00-critical-evaluation.md), [Glossary](glossary.md)
> Evidence labels: **[FACT]**, **[HYPOTHESIS]**, **[TO VERIFY]** — see Part 00.

---

## 1.1 Product vision

**CommerceOS:** an open-source, self-hostable commerce platform (catalog, checkout, payments, orders, fulfilment, returns, customers and support) that can **prove where every unit of money went**, from the shopper's checkout to the merchant's bank deposit. Each module can be adopted on its own. In particular, the reconciliation engine runs alongside a store the merchant already has (Part 00 §9.4, path A).

**The promise:** every unit of money a merchant expects is either *accounted for* or *explained as an open exception with evidence*, across every provider, payout and bank deposit. Every price a shopper pays, and every support answer about money, can be traced to that same evidence.

Vision tests:

- A finance lead opens any bank deposit and, within one minute, sees exactly which orders, fees, refunds and disputes produced it, and which items are still unexplained and why.
- A support agent opens a "charged but not refunded" ticket and sees the order, payment, refund and its settlement status on one screen, without opening the provider dashboard.
- A merchant asks "why did this customer pay this price?" and gets the price list, promotions and tax rules that produced it, replayed exactly.

## 1.2 Problem statement

**Commerce platforms stop at "payment captured".** **[HYPOTHESIS, consistent with Part 00 §9.2]** Settlement, fees, refunds that land in later payouts, disputes, bank deposits, and the support conversations about all of them happen outside the store, in provider dashboards, spreadsheets and separate help-desk tools. CommerceOS is a store that treats the rest of the money's journey as part of the product. The rest of this section describes the reconciliation problem, which remains the core of that journey.

Merchants and platforms that accept payments through more than one provider receive **net settlements**. One bank credit can bundle hundreds or thousands of captures, minus provider fees, refunds, chargebacks and reserves, plus or minus FX conversion and adjustments — settled on provider-specific schedules, cut-off times and time zones. The merchant's own order system knows none of this.

Consequences **[HYPOTHESIS — validate in discovery V1]**:

- Reconciliation is a manual, recurring spreadsheet exercise (daily to monthly), done by finance or ops staff who do not own the data pipelines.
- Errors are found late: missing settlements, double refunds, unexpected fees, disputes debited without notice, orders marked paid that never settled.
- Exceptions are investigated by hand across several dashboards, and the reasoning is lost (no audit trail of *why* something was marked resolved).
- Engineering teams build one-off scripts per provider that break whenever a report format changes.

Problem statement in one sentence:

> *Teams cannot reliably explain how their orders became the money in their bank account, across providers, without manual spreadsheet work that is slow, error-prone and unauditable.*

## 1.3 Target users

| Segment | Description | Why they are in scope | Priority |
|---|---|---|---|
| S1 Multi-provider merchants | Online merchants, ~USD 0.5M–50M annual GMV (or BDT equivalent), ≥2 payment providers, a finance/ops person who reconciles | Core pain; can use CLI/CSV with no engineering help | **Primary** |
| S2 Fintech and platform engineering teams | Marketplaces, payment facilitators, fintechs operating money flows on behalf of others | Need an embeddable, auditable engine; likely contributors | **Primary** |
| S3 Agencies and freelance developers serving merchants | Build and maintain commerce stacks for clients | Distribution channel; build connectors | Secondary |
| S4 Accountants / bookkeepers | Serve several small merchants | Value exports and reports; low technical capacity | Later |
| S5 New stores and the agencies that build them | Starting a store, or rebuilding one, and choosing a platform | Full-platform adoption path (Part 00 §9.4, path B); validates V7 | **Primary for the platform** |
| S6 Support teams at merchants | Answer shopper questions about orders, delivery, returns and money | Support module; validates V8 | Secondary |
| End users (not buyers) | Shoppers using the storefront | Their experience determines whether merchants adopt the platform: speed, accessibility, trust | Served through S1/S5 |
| Out of scope | Enterprises with ERP-native close tools; single-provider Stripe-only merchants with simple flows | Well served or low incremental value | — |

GMV bands are **[HYPOTHESIS]**: below the lower band, volume is often too small for reconciliation to hurt; above the upper band, enterprise tools are affordable.

## 1.4 User personas

Personas are **constructed hypotheses**, not research results. Each will be replaced or corrected by interview evidence in milestone M1.

### P1 — Nadia, finance operations lead (S1)

- Mid-size online retailer; Stripe for international cards, SSLCommerz for local cards and mobile wallets, plus bank transfers.
- Reconciles weekly in a spreadsheet with VLOOKUPs across three exports; a "month-end" takes two days.
- **Jobs:** prove every order was paid and settled; explain each bank deposit; catch provider fee errors; hand clean numbers to the accountant.
- **Frustrations:** report formats change; refunds and chargebacks settle in different payouts from the original sale; FX differences are unexplained.
- **Success looks like:** weekly reconciliation in under 30 minutes; a list of genuine exceptions only, each with evidence.
- **Constraints:** not an engineer; will not run Kubernetes; may run a desktop app or a hosted instance set up by IT.

### P2 — Arif, staff engineer at a payments platform (S2)

- Marketplace that collects payments and pays out to sellers; owns payment-ops tooling.
- Has written three provider-specific reconciliation scripts; none produce an audit trail.
- **Jobs:** an engine he can embed or run as a service, with versioned rules, an API, deterministic results, and observability.
- **Frustrations:** commercial tools require sending data to a SaaS and cost too much; open-source ledgers require re-platforming.
- **Success looks like:** replaces bespoke scripts; adds a provider connector in a day; passes his company's security review.
- **Constraints:** security review needs SBOMs, signed images, tenant isolation and an audit log.

### P3 — Sam, freelance commerce developer (S3)

- Builds stores for small merchants (Shopify, WooCommerce, Medusa, custom).
- **Jobs:** offer clients reconciliation without building it; get paid for setup.
- **Success looks like:** `docker compose up` and a connector configuration; a report the client understands.

### P4 — Reviewer / auditor (cross-cutting)

- Internal or external auditor who must verify that a period's reconciliation is complete and that resolutions were authorised.
- **Needs:** immutable audit trail, who-did-what-when, reproducible run results.

### P5 — Rina, shopper (end user)

- Buys on a phone over a mobile connection; pays with a local card or a mobile wallet (SSLCommerz), sometimes an international card.
- **Jobs:** find a product, pay safely, know when it arrives, return it easily, get her refund.
- **Frustrations:** slow pages; checkout failing after payment was taken; refunds that "were sent" but do not appear for weeks with no explanation.
- **Success looks like:** fast pages, clear prices including tax and shipping, and a refund status that shows where her money is.

### P6 — Tanvir, support agent (S6)

- Answers 60–100 tickets a day by email and chat for a mid-size store.
- **Jobs:** answer "where is my order / my refund?" quickly and correctly; start returns; escalate payment problems.
- **Frustrations:** switching between the store admin, the provider dashboard and the help desk; telling a customer "the refund was sent" without being able to prove it.
- **Success looks like:** order, shipment, payment and refund status on the ticket; replies that cite real data; refunds started from the ticket under the approval rules.
- **Constraints:** must not see card data; must not be able to refund above the approval threshold alone.

### P7 — Kamal, store manager (S5)

- Runs the catalog, prices, promotions and stock for a new online store built by an agency.
- **Jobs:** publish products, run a promotion without losing money, avoid overselling, see sales.
- **Frustrations:** promotions that stack unexpectedly; stock that goes negative during a sale.
- **Success looks like:** a promotion preview ("what will this cost us if 1,000 orders use it?"), stock that cannot oversell, and a dashboard he trusts.

## 1.5 Existing alternatives

Summarised from Part 00 §4; all third-party claims **[TO VERIFY]**.

| Alternative | Strength | Weakness for our segments |
|---|---|---|
| Spreadsheets | Free, flexible, familiar | Manual, error-prone, unauditable, does not scale with volume or providers |
| Provider-native reports (e.g. Stripe payout reconciliation) | Accurate for that provider | Single provider; no merchant-order or bank linkage across providers |
| Accounting tools (Xero, QuickBooks) | Bank-feed matching at deposit level | Do not decompose payouts into orders across providers |
| Commercial recon SaaS (Modern Treasury, Simetrik, Numeral, etc.) | Feature-rich, supported | Pricing, SaaS-only data processing, onboarding effort |
| Enterprise close suites (BlackLine, Trintech, ReconArt) | Complete close process | Enterprise price and implementation projects |
| Open-source ledgers / stacks (Blnk, Formance, Hyperswitch) | Open, developer-friendly | Reconciliation tied to adopting their ledger or routing |
| In-house scripts | Fit the exact need | Brittle, no audit trail, owned by one engineer |
| Open-source commerce platforms (Medusa, Saleor, Vendure, Sylius, Spree/Solidus) | Mature catalog and checkout, plugins, community | Stop at payment capture; no built-in settlement-to-bank reconciliation **[HYPOTHESIS]** |
| Hosted platforms (Shopify, BigCommerce, commercetools) | Fully managed, very large ecosystems | Not self-hostable; money reconciliation left to apps or accounting tools; per-order fees |
| Help desks (Zendesk, Freshdesk; open-source Zammad, Chatwoot, FreeScout) | Strong ticketing | Order context via integrations; no link to settlement or reconciliation data |

## 1.6 Competitive differentiation

The four differentiators in Part 00 §5, restated as testable product claims:

| # | Claim | Test that proves it |
|---|---|---|
| D1 | Any payout from a supported provider can be decomposed to its components and linked to orders | For a sandbox dataset, 100% of payout amount attributed to typed components; sum of components = payout amount exactly |
| D2 | Runs are deterministic and replayable | Re-running with the same inputs, rule-set version and engine version yields an identical result hash; property test over randomised inputs |
| D3 | A proposed rule change can be replayed against history and diffed before adoption | What-if run produces a diff (newly matched, newly unmatched, changed matches) without mutating live state |
| D4 | Every decision is explainable | Every reconciliation item has a non-empty decision trace that references a rule version and evidence fields |
| D5 | Useful without a server | `cos reconcile` runs on CSV exports offline and writes a report |
| D6 | Orders placed in CommerceOS reconcile without heuristic matching | For the sandbox store, 100% of captures link to their order by ID; every unsettled order after its settlement window raises an exception |
| D7 | Every price is explainable and replayable | Re-pricing a stored quote with its recorded inputs (price-list version, promotion versions, tax-rule version, cart) reproduces the same totals and quote hash |
| D8 | Stock cannot oversell | Concurrent-checkout test (Part 15): N buyers racing for the last k units yields exactly k confirmed orders, under failure injection |
| D9 | Support tickets carry money evidence | A ticket linked to an order shows the payment, refund and reconciliation status, each a link to its source record |

## 1.7 Core value proposition

| For | Value |
|---|---|
| Finance/ops (P1) | "Know exactly what is in every bank deposit, and spend your time only on genuine exceptions." |
| Engineers (P2) | "A deterministic, auditable reconciliation engine you can self-host, extend with connectors, and trust in a security review." |
| Developers (P3) | "Add reconciliation to any client stack in an afternoon." |
| Auditors (P4) | "Every result reproducible; every resolution attributed and justified." |
| Shoppers (P5) | "Fast checkout, clear prices, and a refund you can follow." |
| Support agents (P6) | "Answer money questions with proof, from one screen." |
| Store managers (P7) | "Run promotions and stock without surprises, and know they reconcile." |

## 1.8 Why developers and businesses would adopt it

**[HYPOTHESIS]** — each is an adoption driver to test, not a fact.

1. **Zero-commitment trial.** The CLI runs on exports locally. No account, no server, no data sharing.
2. **No re-platforming.** Works next to the existing order system, providers and accounting tool.
3. **Data stays in-house.** Self-hosted by default — relevant for fintechs and regulated teams.
4. **Extensible.** A documented connector SDK and CSV mapping profiles let users add providers without forking.
5. **Trustworthy.** Deterministic runs, decision traces, audit log, signed releases, published threat model.
6. **Local coverage.** First-class South Asian provider support (SSLCommerz first).

## 1.9 Why users would choose this over existing tools

- Over **spreadsheets:** automation with an audit trail, and exception queues instead of whole-dataset scanning.
- Over **provider reports:** cross-provider and order-level, plus bank linkage.
- Over **commercial SaaS:** cost (free self-hosted), data residency, and inspectable matching logic.
- Over **open-source ledgers:** no ledger migration; reconciliation is the product, not a module.
- Over **in-house scripts:** maintained connectors, versioned rules, replay, audit trail, UI.

Where CommerceOS will **lose**, and should say so in the README: single-provider merchants with simple flows (use the provider report); enterprises needing full GL close (use a close suite); teams wanting fully managed SaaS with support SLAs (no hosted offering at launch).

## 1.10 Open-source licensing

**Recommendation: Apache License 2.0** for all code in the repository, with contributions accepted under the **Developer Certificate of Origin (DCO)** rather than a CLA.

| Option | For | Against | Verdict |
|---|---|---|---|
| **Apache-2.0** | Explicit patent grant; accepted by enterprise legal teams; maximises embedding (P2) and contribution | Anyone can offer a hosted version without contributing back | **Chosen** — adoption and contributions matter more than protection against resale at this stage |
| MIT | Simplest | No explicit patent grant — weaker for a fintech-adjacent project | Rejected |
| AGPL-3.0 | Hosted forks must publish changes | Many companies ban AGPL dependencies; reduces embedding by P2 | Rejected for core; revisit only if a hosted competitor free-rides |
| BSL / source-available | Protects a commercial path | Not open source by OSI definition; hurts trust and contribution | Rejected |
| Open core (Apache core + proprietary extras) | Funding path | Premature; no commercial plan | Deferred — revisit after real usage (ADR) |

**DCO over CLA:** lower contributor friction; signed-off commits (`git commit -s`) enforced by a CI check. A CLA would only be needed for relicensing, which is not planned.

**Trademark:** the name and logo are not licensed by Apache-2.0; a short trademark note in the README prevents confusing forks. "CommerceOS" must be checked for existing trademarks and package-name conflicts before public launch **[TO VERIFY — npm, PyPI, Go module path, GitHub org, domain availability]**. A rename is cheap before launch and expensive after.

## 1.11 Initial adoption strategy

Principle: earn **recurring usage by a few real teams** before chasing broad awareness.

| Phase | Action | Target signal |
|---|---|---|
| A0 Discovery (pre-code) | 8–12 interviews (Part 00 §7); collect redacted export samples | ≥3 teams say "I would try this on my data" |
| A1 Design partners | Recruit 2–3 design partners (at least one BD merchant, one fintech/platform team); weekly feedback; their exports shape the CSV profiles | 2 partners running the CLI on real exports |
| A2 Public alpha | Repo public; CLI + all services via Docker Compose; Stripe + CSV + SSLCommerz; one honest launch write-up | First external issue or PR from a non-partner |
| A3 Content | Technical posts derived from real engineering work (deterministic matching, replay, payout decomposition, idempotent ingestion) | Inbound interest from engineers (S2) |
| A4 Community | Good-first-issue backlog (connector profiles, rule examples, docs); a public roadmap driven by issues | Repeat contributors |
| A5 Channels | Agencies (S3) via a "set this up for a client" guide; local developer communities in Bangladesh | Installs not attributable to the author's direct contacts |

**Not doing:** paid promotion, star campaigns, launching on aggregator sites before design partners have used it.

## 1.12 Product success metrics

Instrumentation note: the self-hosted product sends **no telemetry by default**. Usage metrics come from opt-in anonymous telemetry (off by default, documented payload), download counts, design-partner reports and GitHub activity. Every reported metric states its source.

### North-star metric

**Weekly reconciled amount explained by active installations** is ideal but unobservable without telemetry. The practical north star:

> **Number of teams running reconciliation on real data at least weekly, for four consecutive weeks** — measured via design-partner check-ins and opt-in telemetry.

### Supporting metrics

| Area | Metric | Target for first public release (v0.1) | Target at 6 months after v0.1 **[aspirational]** |
|---|---|---|---|
| Value | Auto-match rate on design-partner data (items matched without manual action) | ≥85% on at least one partner dataset | ≥95% |
| Value | Median time for a partner to complete a weekly reconciliation | Baseline measured | 50% lower than their pre-CommerceOS baseline |
| Correctness | Payout decomposition residual (unattributed amount) on supported providers | 0 minor units for sandbox datasets | 0 on partner data, or an explained exception |
| Correctness | Known false-match incidents | 0 open | 0 open; each one gets a postmortem |
| Adoption | Teams running weekly on real data for 4 weeks (north star) | 2 | 10 |
| Adoption | External contributors with a merged PR | 1 | 10 |
| Ecosystem | Provider connectors / CSV profiles | 3 | 8, at least half contributed externally |
| Quality | Median time to first response on issues | < 3 days | < 2 days |
| Platform | Stores taking real (non-test) orders on the full platform | 0 (R1 is sandbox-only) | 2 |
| Platform | Orders from the sandbox store that reconcile automatically (D6) | 100% of settled sandbox orders | 100% on partner stores, or an explained exception |
| Platform | Oversell incidents (D8) | 0 under the concurrency test suite | 0 in production; each one gets a postmortem |
| Support | Share of money-related tickets showing linked payment evidence (D9) | Measured on the demo tenant | ≥ 90% on partner data |

Explicitly **not** a success metric on its own: GitHub stars.

## 1.13 Major product risks

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | Pain is real but not strong enough to change workflow | Medium | High | Discovery gate (V1); CLI prototype as cheap test |
| R2 | Data access: providers' exports are incomplete or inconsistent | High | High | Start with providers whose exports are known to be complete; design CSV profiles for messy data; surface gaps as exceptions rather than silently dropping rows |
| R3 | An open-source neighbour ships the same differentiators | Medium | Medium | Re-verify competition (D-02); differentiate on payout decomposition + replay + local providers |
| R4 | A false match causes a user to make a wrong financial decision | Low | Critical | Conservative defaults (no fuzzy auto-match above tolerance), decision traces, review queue for low-confidence matches, correctness test suite, clear disclaimer |
| R5 | Security incident in a self-hosted deployment (leaked financial data) | Low–medium | Critical | Secure defaults, threat model, no PAN storage, tenant isolation tests, signed releases, SECURITY.md process |
| R6 | Scope creep beyond the R1–R3 module list | High | High | Platform scope was accepted deliberately (Part 00 §9). Anything beyond §1.15 needs an ADR and user evidence; feature parity with incumbents is a non-goal |
| R7 | Single-maintainer bus factor | High | Medium | Documentation, design docs, ADRs, contributor onboarding; recruit a co-maintainer by v0.3 |
| R8 | Employer IP conflict | Low–medium | High | Clean-room policy; author confirms employment terms before publishing |
| R9 | Provider terms of service restrict API use or report redistribution | Low | Medium | Use official APIs and user-supplied exports only; never redistribute provider data; review provider ToS **[TO VERIFY]** |
| R10 | AI features erode trust (hallucinated numbers) | Medium | High | AI is optional, read-only, citation-verified, evaluated with a published dataset |
| R11 | The platform's breadth makes every module shallow | High | High | Release gates: a module ships only when its acceptance criteria (Part 03) and invariants (Part 05) pass; R1 is deliberately narrow |
| R12 | A checkout defect loses shoppers' money or oversells stock | Medium | Critical | Checkout saga with compensation; inventory reservations with an enforced no-oversell invariant; payment intents with idempotency keys; chaos tests on the buy path |
| R13 | PCI scope creeps (card data reaches CommerceOS) | Low | Critical | Hosted fields / hosted page only; CI check that no API accepts card-number-shaped fields; `payments` is the only money mover (ADR-003) |
| R14 | Shopper personal data (addresses, tickets) is leaked or retained too long | Medium | High | Per-field data classification; retention per module; GDPR export/erasure workflow across services; support text redaction |

## 1.14 Assumptions to validate with real users

Facts vs hypotheses for this part:

| Statement | Status |
|---|---|
| Merchants receive net settlements bundling multiple transaction types | **[FACT]** — standard provider behaviour (exact composition varies by provider) |
| Stripe provides per-payout breakdowns for automatic payouts | **[FACT, TO VERIFY report details]** |
| Multi-provider merchants reconcile manually in spreadsheets | **[HYPOTHESIS]** — V1 |
| Reconciliation consumes ≥4 h/month for the primary persona | **[HYPOTHESIS]** — V1 |
| Users can export the data needed | **[HYPOTHESIS]** — V2 |
| Self-hosting is an adoption driver | **[HYPOTHESIS]** — V3 |
| South Asian providers are poorly served by existing tools | **[HYPOTHESIS]** — V4 |
| Rule what-if replay is valued | **[HYPOTHESIS]** — V5 |
| Engineers would embed the engine | **[HYPOTHESIS]** — V6 |
| Open-source commerce platforms do not reconcile settlements to bank deposits | **[HYPOTHESIS, TO VERIFY]** — D-02 |
| New stores would choose a platform because it reconciles money | **[HYPOTHESIS]** — V7 |
| Support agents value money evidence in tickets | **[HYPOTHESIS]** — V8 |
| Explainable pricing matters to merchants | **[HYPOTHESIS]** — V9 |
| GMV band USD 0.5M–50M is the sweet spot | **[HYPOTHESIS]** — refine from interviews |
| Apache-2.0 maximises adoption for this audience | **[HYPOTHESIS, well supported by common practice]** |

### Discovery interview guide (summary — full script in Part 20, M1)

1. Walk me through the last time you reconciled payouts. What did you open first? (Observe; do not pitch.)
2. Which providers and bank accounts are involved? How many transactions per month?
3. What went wrong in the last three months that reconciliation caught — or failed to catch?
4. How long does it take, who does it, and what happens if it is late?
5. Can you show me (redacted) the exports and the spreadsheet you use?
6. What tools have you tried? Why did you stop?
7. Where are you allowed to process this data? Would you run software on your own machine or server?
8. If a rule change could be tested against last month before applying it, when would you have used that?

## 1.15 Module scope and releases

Modules map to services as in [ADR-002](../adr/002-module-to-service-mapping.md). Each release is complete and demonstrable on its own. Features listed are *product* scope; numbered requirements with acceptance criteria are in Part 03.

| Module (service) | R1 — buy flow and money trail | R2 — post-purchase and support | R3 — scale-out business models |
|---|---|---|---|
| **Catalog** (`catalog`) | Products, variants and options; categories and collections; attributes; media; drafts and publishing; CSV import/export | Scheduled publishing; bundles; SEO fields and sitemaps | Multi-store catalogs; per-channel availability |
| **Search** (`catalog-indexer`) | Full-text search, filters and facets, sorting | Typo tolerance, synonyms, merchandising rules | Semantic search (with `ai`) |
| **Pricing & promotions** (`pricing`) | Price lists; multi-currency presentment; discount codes; explainable quotes | Automatic discounts (buy X get Y, tiered, free shipping); usage limits; promotion preview; gift cards and store credit | Customer-group and B2B contract prices |
| **Tax** (`pricing`) | Tax rules by region; inclusive and exclusive pricing | Exemptions; plug-in port for external tax services | Marketplace facilitator rules **[TO VERIFY per jurisdiction]** |
| **Inventory** (`inventory`) | Stock per location; reservations with expiry; no oversell | Backorders and pre-orders; low-stock alerts; stock movement history | Multi-warehouse allocation; transfers |
| **Cart & checkout** (`checkout`) | Guest and signed-in carts; cart merge; shipping and tax quote; checkout saga | Saved carts; abandoned-cart signals | Quotes and purchase orders (B2B) |
| **Payments** (`payments`) | Stripe and SSLCommerz (sandbox); hosted fields / hosted page; authorise, capture, void; 3-D Secure; webhooks; idempotency | Partial capture on shipment; refunds to card; refund status for shoppers | Split payments for marketplaces; subscriptions billing; dispute tracking and evidence submission **[OPEN]** |
| **Orders** (`orders`) | Order lifecycle; cancellation before fulfilment; timeline; invoice PDF | Order edits; notes; tags | Marketplace sub-orders per seller |
| **Fulfilment** (`fulfilment`) | Shipping zones and flat/weight rates (computed by `pricing`); manual shipment of a whole order with a tracking number, without a carrier connector **[OPEN]** | Shipments, partial fulfilment, carrier connector (sandbox), labels, tracking, click-and-collect | Multi-warehouse routing |
| **Returns** (`orders`) | — | Return requests (RMA), reasons, restocking, exchanges, refund to original method, gift card or store credit; self-service returns portal | Return logistics integrations |
| **Customers** (`platform`) | Accounts, addresses, order history; GDPR export and erasure | Customer groups; wishlists; marketing consent | B2B company accounts |
| **Support** (`support`) | — | Email and form channels; tickets with statuses, priority, tags, assignment, merge/split, notes, macros; order and money evidence panel; refunds and returns from a ticket under approval rules; SLAs with business hours; routing rules; help centre; CSAT; reports | Chat widget; AI suggested replies, classification and thread summaries (agent-approved) |
| **Notifications** (`dispatcher`) | Order confirmation and payment emails; outgoing merchant webhooks | Shipping, return and refund messages; SMS port; template editor | Per-locale templates |
| **Reconciliation** (`ingestion`, `recon`, `exceptions`) | Everything in Parts 02 and 05 for the reconciliation core; first-party orders and payments as a source; `cos` CLI standalone | Exceptions linked to support tickets | Marketplace split-payout reconciliation |
| **AI** (`ai`) | — | Exception investigation (milestone M8) | Semantic search, recommendations, product-description drafts (human-approved), support suggested replies |
| **Analytics** (`analytics`) | Reconciliation reports; basic sales dashboard | Funnel, cohorts, AOV, inventory turnover, support metrics | Seller-level marketplace reports |
| **Storefront** (app) | Headless Next.js reference store: listing, product page, cart, checkout, account | Order tracking; returns portal; help centre pages | Multi-locale, multi-store |
| **Admin console** (app) | Catalog, prices, stock, orders, customers, reconciliation screens | Promotions, returns, support agent workspace | Marketplace seller portal |

## 1.16 Non-goals

- **Feature parity with mature commerce platforms**, or a theme or plugin marketplace.
- **A general ledger**, GL close, or accounting beyond journal-ready exports.
- **Payment routing or orchestration** across providers. A checkout offers the providers the merchant enables; it does not route for cost or authorisation rate.
- **Card data on CommerceOS servers:** no PAN and no sensitive authentication data, ever (ADR-003).
- **Acting as a payment processor**, payment facilitator or merchant of record.
- **Autonomous AI actions:** the AI never moves money, issues refunds or sends replies to shoppers without a human approving each one.

