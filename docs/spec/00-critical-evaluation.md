# 00 — Critical Evaluation of the Product Direction

> Status: **Draft v0.2** (batch A; scope widened in batch B1) · Owner: majhar-nayem · Last updated: 2026-12-20
> Evidence labels used throughout this spec:
> **[FACT]** verifiable now from public docs or first principles ·
> **[HYPOTHESIS]** believed true, must be validated with users or data ·
> **[TO VERIFY]** a factual claim about a third party that must be re-checked against its current docs before publication (author knowledge is current only to mid-2026).

---

> **Update 2026-12-20 — scope widened.** The project owner chose to build CommerceOS as a full open-source commerce platform (catalog through support) with reconciliation built in. §9 re-evaluates the direction for that scope. §§1–8 are kept unchanged as the record of the original reasoning; their analysis of reconciliation still governs the reconciliation core, which must remain usable on its own.

## 1. The question

The proposed first product is **CommerceOS Reconcile — an open-source payment reconciliation and exception investigation platform.** The broader CommerceOS vision (orders, orchestration, inventory, webhooks, analytics, AI operations) is deliberately *not* the first release.

This document decides three things:

1. Is reconciliation the right wedge, or does another starting point give substantially more user value, adoption potential, or portfolio strength?
2. If reconciliation, *which* reconciliation problem — the term covers several very different jobs.
3. What must be true for the project to be both a real product and a credible flagship portfolio piece, and where those two goals conflict.

## 2. Candidate starting points

Each candidate was scored on five criteria (1 = weak, 5 = strong). Scores are judgement, not data; the reasoning column is what matters.

| Candidate | User pain | OSS whitespace | Time to first value | Engineering depth | Usable without the rest of the platform | Reasoning |
|---|---|---|---|---|---|---|
| **Payout reconciliation (orders ↔ provider ↔ bank)** | 5 | 4 | 4 | 5 | 5 | Spreadsheet-driven today for most SMB and mid-market merchants **[HYPOTHESIS]**; correctness-critical; works on exported files, so no adoption of a new ledger is required. |
| Order ↔ payment matching only | 3 | 3 | 5 | 2 | 5 | Mostly solved by the provider's own dashboard once order IDs are passed as metadata. Shallow. |
| Open-source ledger | 4 | 1 | 2 | 5 | 2 | Crowded: TigerBeetle, Blnk, Formance **[TO VERIFY current state]**. Requires the user to re-platform their money movement — a high adoption barrier. |
| Payment orchestration / routing | 4 | 1 | 1 | 5 | 1 | Hyperswitch (Juspay) is far ahead **[TO VERIFY]**. Months before first value; needs live PSP contracts; PCI scope. |
| Webhook delivery infrastructure | 3 | 1 | 4 | 4 | 5 | Crowded: Svix, Hook0, Convoy **[TO VERIFY]**. Little commerce-specific differentiation. |
| Inventory reservation service | 3 | 3 | 3 | 4 | 3 | Real problem, but usually embedded in the commerce platform (Shopify, Medusa, Saleor); standalone demand is unclear. |
| Idempotency / outbox library | 2 | 2 | 5 | 3 | 5 | A good building block and a likely spin-off package, not a product. |

**Conclusion:** reconciliation remains the strongest wedge — but only the *payout* variant. Plain order↔payment matching is too shallow to differentiate or to carry the engineering story.

## 3. Why "payment reconciliation" must be narrowed

"Reconciliation" in commerce covers at least four distinct jobs:

| Job | Question it answers | Typical owner | Difficulty |
|---|---|---|---|
| R1 Order ↔ payment | "Was every order paid, and every payment tied to an order?" | Ops / engineering | Low–medium |
| R2 Payment ↔ provider settlement | "Did the provider settle every captured payment, net of fees, refunds, disputes?" | Finance ops | Medium–high |
| R3 Provider payout ↔ bank deposit | "Which provider activity makes up this bank credit?" | Finance / accounting | High |
| R4 Ledger ↔ external (GL close) | "Does our general ledger agree with all external statements at period end?" | Accounting | High; owned by ERP/close tools |

The real, recurring pain sits in **R2 + R3 together**, anchored by R1. A merchant using more than one provider receives net bank deposits that bundle captures, fees, refunds, chargebacks, reserves, FX conversion and adjustments, often across several days and time zones. The questions are *"bank received X — why X?"* and *"which of my orders are not yet in any payout?"* **[HYPOTHESIS — to validate in discovery, §7]**

**Decision:** the MVP core is **three-way payout reconciliation**:

```
orders (merchant's system) ↔ provider transactions (balance-affecting events) ↔ payouts / bank deposits
```

R4 (GL close) is out of scope. CommerceOS will *export* journal-ready summaries for accounting tools but will not attempt to be a general ledger or close-management system.

## 4. Honest competitive picture

### 4.1 What a merchant already has

- **Provider-native reports.** Stripe offers a payout reconciliation report and balance-transaction-level exports that break each automatic payout into its components **[TO VERIFY exact report names and coverage]**. Many other providers offer settlement CSVs of varying quality. *Implication:* for a single-provider Stripe merchant, CommerceOS adds limited value over Stripe's own report. Value starts at **two or more providers**, at **order-level** matching against the merchant's own system, and at **bank-side** matching.
- **Accounting tools** (Xero, QuickBooks) reconcile bank feeds at the deposit level; in the general case they do not decompose a provider payout into orders **[HYPOTHESIS]**. Add-on tools exist for specific provider–ledger pairs.
- **Spreadsheets** — the dominant tool for SMB and many mid-market finance teams **[HYPOTHESIS, commonly reported, not measured by us]**.

### 4.2 Commercial reconciliation products

Modern Treasury (reconciliation within payment operations), Simetrik, Numeral, and enterprise close suites (BlackLine, Trintech, ReconArt) **[TO VERIFY current offerings]**. They are typically priced for mid-market and enterprise, are SaaS-only, and require sending financial data to a third party. That is a real constraint for some fintech and regulated teams, and price-prohibitive for small merchants **[HYPOTHESIS]**.

### 4.3 Open-source neighbours

| Project | What it is | Overlap | How CommerceOS differs **[HYPOTHESIS]** |
|---|---|---|---|
| Blnk | Open-source ledger (Go) with balance monitoring and a reconciliation engine **[TO VERIFY]** | Matching external records against ledger entries | Blnk is ledger-first: reconciliation is against *Blnk's* ledger. CommerceOS is reconciliation-first and requires no ledger adoption. |
| Formance | Open-source financial stack: ledger, payment connectors, reconciliation module **[TO VERIFY]** | Provider connectors, reconciliation | Platform-first; best value when adopting the Formance stack. CommerceOS targets teams keeping their existing stack, with CLI-on-CSV as the entry point. |
| Hyperswitch | Open-source payments orchestrator (Rust) with reconciliation capabilities **[TO VERIFY licensing of the recon component]** | Recon for payments routed through it | Recon is tied to routing payments through Hyperswitch. |
| Midday and similar | Open-source finance tools for freelancers and small businesses **[TO VERIFY]** | Transaction ↔ invoice matching | Different persona (solo-business bookkeeping), not multi-provider payout decomposition. |

**Risk accepted:** one of these could ship exactly CommerceOS's differentiators. Discovery task D-02 (Part 20) re-verifies this table before any public announcement, and positioning is adjusted if the whitespace has closed.

## 5. Differentiation thesis

All four points are **[HYPOTHESIS]** until validated.

1. **Payout decomposition across providers.** For every bank deposit, a waterfall attributing each minor unit to captures, refunds, fees, disputes, reserves, FX and adjustments — and linking captures back to the merchant's orders. Answers "bank received X — why X?" across providers in one view.
2. **Deterministic, replayable, versioned matching.** Rule sets are versioned artifacts. A run is a pure function of *(input snapshot hashes, rule-set version, engine version)*; the run records all three plus its result hash. A user can **replay history under a proposed rule change and diff the outcome** before adopting it. No surveyed tool offers rule what-if replay as a first-class feature **[TO VERIFY]**.
3. **Explainable decisions.** Every match, partial match and non-match stores a decision trace: rule, tolerance applied, candidate set considered, evidence fields. Auditors, operators and the AI investigator all read the same trace. AI is a *consumer* of explanations, never their author.
4. **No re-platforming.** Entry points ordered by adoption cost:
   1. `cos` CLI — a single static binary; reconcile CSV exports locally, offline, with no server and no data leaving the machine.
   2. Evaluation install — `docker compose up` runs every service and dependency on one machine.
   3. Production install — Helm chart on Kubernetes (EKS reference environment via Terraform); every service scales horizontally and independently.

   Connectors cover global providers (Stripe first) **and** South Asian providers that existing tools serve poorly (SSLCommerz first) **[HYPOTHESIS: underserved]**.

**One-line positioning:**
> *The open-source, explainable reconciliation engine: decompose every payout across providers, match deterministically and replayably, and know why — as a CLI on CSVs or a self-hosted service, alongside the stack you already have.*

## 6. Tension between "real product" and "portfolio"

| Tension | Resolution |
|---|---|
| The portfolio wants breadth (TS, Go, Python, SQL, NoSQL, streaming, Kubernetes, AWS, AI). The product wants the smallest thing that works. | **Decision (2026-12-19): CommerceOS is built as a full event-driven service architecture from day one** (ADR-001). Every technology on the coverage map is built, tested and benchmarked — none is deferred. Judgement is shown *inside* that architecture: services follow bounded contexts, not technologies; each store is chosen by access pattern with the rejected alternatives documented; synchronous calls are limited to a few gRPC queries; and every distributed mechanism (saga, outbox, inbox, partitioning) exists because a named failure mode requires it. Adoption cost is contained by a one-command Compose install and a standalone CLI. |
| Three languages raise contributor friction. | Each language owns a self-contained directory with its own quickstart and CI job. Most contributions (connectors, rules, UI) touch one language. The Go engine and CLI are independently useful; the Python AI service is optional. |
| AI is fashionable; financial users distrust it. | The product is fully functional with AI disabled. AI is read-only, cites record IDs, is verified against the database before display, and never moves money without human approval (Part 12). |
| Portfolio pressure to claim scale and adoption. | Every number is labelled *measured* (with hardware, dataset and commit) or *target*. Adoption is reported as observed counts, never projections (Part 22). |
| Employer overlap: the author works on payment, ledger and AI-investigation systems professionally. | Clean-room policy (`clean-room-policy.md`): no code, schemas, prompts, data or documents from any employer. Public release is gated on the author confirming their employment terms permit it. |

## 7. What must be validated before heavy build

These assumptions, if false, change the product. Each maps to discovery work in Part 20, milestone M1.

| # | Assumption | Why it matters | How to validate | Kill / pivot signal |
|---|---|---|---|---|
| V1 | Merchants with ≥2 providers spend meaningful recurring time (target: ≥4 h/month) reconciling payouts | Core value | 8–12 interviews with finance/ops staff at multi-provider merchants; ask to walk through their actual spreadsheet | Fewer than 3 of 10 report recurring pain |
| V2 | They can and will export provider, order and bank data as files | CLI and CSV path viability | Ask interviewees for redacted exports; catalogue formats | Data reachable only via vendor-locked APIs |
| V3 | Self-hosting / local processing is an adoption driver | Positioning vs SaaS | Interview question; listen for objections to SaaS tools | Nobody cares where data is processed |
| V4 | South Asian provider coverage (SSLCommerz, bKash) is a real gap | Differentiator 4 | Interview BD merchants; obtain SSLCommerz/bKash settlement report samples | Existing local tools already cover it well |
| V5 | Rule what-if replay is valued, not just interesting | Differentiator 2 | Show a clickable mock to ops/finance leads | Users prefer a fixed rule set they never touch |
| V6 | Engineers at fintech/platform teams would embed the engine (library/CLI) | Contributor and adoption path | Publish the engine design for feedback; count qualified responses | No interest outside end-merchants |

## 8. Recommendation (original, 2026-12-19)

*Scope superseded by §9. The reconciliation recommendation below still stands for the reconciliation core; the non-goals "inventory" and "storefront" are withdrawn.*


**Proceed with CommerceOS Reconcile, narrowed to three-way payout reconciliation**, with:

- **Primary users:** finance/ops at multi-provider merchants (SMB to mid-market), and engineers at fintech/platform teams who own payment operations.
- **First connectors:** generic CSV (with mapping profiles), Stripe (sandbox API), SSLCommerz (settlement report import; API where available **[TO VERIFY]**).
- **Architecture:** event-driven services aligned to bounded contexts — API gateway + identity (TypeScript), ingestion (Go), reconciliation engine (Go), exceptions & workflow (TypeScript), webhook dispatcher (Go), AI investigation (Python), analytics projector (Python), web console (React). Postgres per service, Redpanda event backbone with transactional outbox, gRPC for synchronous queries, Redis, DynamoDB, ClickHouse, S3-compatible snapshot store; Kubernetes (EKS) via Helm, Terraform and GitOps. Details in Parts 05, 06 and 08.
- **Explicit non-goals for v0.x:** general ledger, payment routing/orchestration, card data handling (no PAN, ever), GL close, inventory, storefront.
- **Gate:** if V1 and V2 fail in discovery, stop and re-scope before building beyond the CLI prototype. The CLI prototype is cheap and doubles as the discovery demo.

## 9. Re-evaluation for the full commerce scope (2026-12-20)

### 9.1 The decision being evaluated

CommerceOS becomes an **open-source, self-hostable commerce platform with reconciliation built in**. The 18 modules (catalog, search, pricing & promotions, tax, inventory, cart & checkout, payments, orders, fulfilment, returns, customers, support, notifications, reconciliation, AI, analytics, storefront, admin) run as 15 services ([ADR-002](../adr/002-module-to-service-mapping.md)).

This section states honestly what the wider scope costs, what can still make the project distinctive, and the signals that would show the decision was wrong.

### 9.2 The commerce market is crowded

| Project / product | What it is | License / model **[TO VERIFY all]** |
|---|---|---|
| Medusa | Headless commerce, TypeScript/Node, modular | MIT |
| Saleor | Headless commerce, Python/Django, GraphQL | BSD-3-Clause |
| Vendure | Headless commerce, TypeScript/NestJS | GPL-3.0 core with a commercial licence option |
| Sylius | Commerce framework, PHP/Symfony | MIT |
| Spree / Solidus | Commerce frameworks, Ruby on Rails | BSD-3-Clause |
| Bagisto, WooCommerce | Laravel / WordPress commerce | MIT / GPL |
| Shopify, commercetools, BigCommerce | Hosted commerce platforms | Proprietary SaaS |
| Zammad, Chatwoot, FreeScout, osTicket | Open-source help desks (support module neighbours) | AGPL / MIT / AGPL / GPL |

**[FACT]** Each mature open-source platform above has years of catalog, checkout and plugin work, plus an existing community. **[HYPOTHESIS]** None ships three-way reconciliation of its own orders against provider settlements and bank deposits as a core feature. They stop at "payment captured" and leave settlement to accounting tools. Discovery task D-02 (Part 20) re-checks this before any public claim.

**Implication:** CommerceOS will not win on catalog depth, theme ecosystem or plugin count, and must not try. **Feature parity with mature platforms is an explicit non-goal.**

### 9.3 Differentiation thesis for the full scope

All points are **[HYPOTHESIS]** until validated.

| # | Differentiator | Why only an integrated platform can do it well |
|---|---|---|
| H1 | **Money-correct by construction.** Every order's money is traced from checkout → capture → payout → bank deposit, with an exception raised for anything that does not arrive. | The platform owns both the order and the payment, so each order matches its capture by ID instead of by heuristic rules |
| H2 | **Explainable money everywhere.** Price quotes, discounts and tax are deterministic and carry a stored explanation ("why did this customer pay 1,234.50?"), using the same trace discipline as reconciliation. | Pricing is computed in one service from versioned rules, so a quote can be replayed exactly like a reconciliation run |
| H3 | **Support with money evidence.** A ticket such as "charged but not refunded" links to the order, the payment intent, the refund and the reconciliation exception: one evidence chain from complaint to bank. | The help desk lives on the same event backbone as payments and reconciliation |
| H4 | **Adopt one module at a time.** Reconciliation runs standalone on Shopify, WooCommerce or any CSV export, without the store. The store runs without reconciliation. | Bounded contexts communicate only through published events and contracts (ADR-001) |
| H5 | **South Asian payments first-class.** SSLCommerz (and later bKash) supported in checkout *and* in reconciliation. | Most global open-source platforms treat these as third-party plugins **[TO VERIFY]** |

**One-line positioning (revised):**
> *The open-source commerce platform that can prove where every unit of money went: from checkout to bank deposit, explained, replayable and auditable. Adopt the whole store, or just the reconciliation engine alongside the store you already run.*

### 9.4 Two adoption paths, ranked honestly

| Path | Who | Realistic adoption **[HYPOTHESIS]** |
|---|---|---|
| **A. Reconciliation standalone** (`cos` CLI, or reconciliation services next to an existing store) | Existing multi-provider merchants, fintech and platform teams | **Most likely source of real users.** No re-platforming; the original wedge from §§1–8 is unchanged |
| **B. Full platform** | New stores, agencies starting new builds, developers studying the reference architecture | Smaller and slower. Moving a store to a new platform is expensive, and incumbents are strong |

Path A stays the primary route to real-world validation. Path B is built fully and is the main showcase of the architecture, but its success is not measured by migrations from incumbents.

### 9.5 Costs of the wider scope

| Cost | Size | Mitigation |
|---|---|---|
| Specification and build effort | Roughly 3× the reconciliation-only scope **[estimate, not measured]** | Releases R1–R3 (Part 01 §1.15); each release is complete and demonstrable on its own |
| Single-maintainer bus factor | Worse: 15 services | Hexagonal layout and one template per language; contributor docs per service; recruit a co-maintainer for the commerce modules |
| PCI and security surface | Checkout handles payments | Hosted fields / hosted page only; no card data on CommerceOS servers; `payments` is the only money mover (ADR-003) |
| Shopper-facing quality expectations (performance, accessibility, SEO) | New compared with the reconciliation-only scope | The reference storefront is deliberately minimal and headless. Core Web Vitals and WCAG 2.2 AA targets in Part 04 |
| Focus dilution away from the differentiator | High | Reconciliation stays the core subdomain (Part 05 §5.1); every commerce module must publish the events reconciliation needs |

### 9.6 Additional assumptions to validate

| # | Assumption | How to validate | Kill / pivot signal |
|---|---|---|---|
| V7 | Merchants or agencies would start a *new* store on an open-source platform because it reconciles money | 6–8 interviews with agencies and new merchants; show the money-trail demo | Nobody ranks reconciliation in their top three platform-choice criteria |
| V8 | Support agents value order-and-money evidence inside the ticket | Show the evidence-panel mock to 3–5 support leads | They already get it from their store admin and would not switch tools |
| V9 | Deterministic, explainable pricing matters to merchants (disputes about promotion stacking, tax) | Ask merchants about the last pricing complaint they could not explain | No recurring pricing disputes reported |
| V10 | The integrated platform does not slow the reconciliation-standalone path | Track time-to-first-reconciliation for the CLI path across releases | The CLI quickstart regresses because of platform coupling |

**If V7 fails**, the commerce modules continue as a reference implementation and showcase, and positioning puts path A first. **If V10 fails**, that is a defect: fix it before shipping any further commerce module.

### 9.7 Recommendation (current)

**Proceed with the full CommerceOS platform**, with these constraints:

- **Core subdomain:** reconciliation and money correctness remain the core subdomain and get the most design rigour. Commerce modules are supporting subdomains that *feed* it (Part 05 §5.1).
- **Release order:**
  - **R1:** the buy flow, payments and reconciliation of its own orders.
  - **R2:** post-purchase operations and support.
  - **R3:** marketplace, B2B, subscriptions and the AI additions.
- **Non-goals:**
  - feature parity with mature commerce platforms;
  - a theme or plugin marketplace;
  - a general ledger;
  - payment routing or orchestration across providers;
  - storing card data (no PAN, ever);
  - acting as a payment processor;
  - GL close.
- **Gate:** V1, V2 and V10 still gate path A exactly as in §7. V7 decides how prominently path B is positioned, not whether it is built.
