# 01 — Product Strategy

> Status: **Draft v0.1** (batch A) · Depends on: [00 — Critical evaluation](00-critical-evaluation.md), [Glossary](glossary.md)
> Evidence labels: **[FACT]**, **[HYPOTHESIS]**, **[TO VERIFY]** — see Part 00.

---

## 1.1 Product vision

**Long term (CommerceOS):** an open-source, self-hostable operations layer for commerce money flows — from order to payment to payout to bank — that any team can adopt one module at a time, without replacing the systems they already run.

**First product (CommerceOS Reconcile):** every unit of money a merchant expects is either *accounted for* or *explained as an open exception with evidence* — across every provider, every payout and every bank deposit.

Vision test: a finance lead can open any bank deposit and, within one minute, see exactly which orders, fees, refunds and disputes produced it, and which items are still unexplained and why.

## 1.2 Problem statement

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

## 1.6 Competitive differentiation

The four differentiators in Part 00 §5, restated as testable product claims:

| # | Claim | Test that proves it |
|---|---|---|
| D1 | Any payout from a supported provider can be decomposed to its components and linked to orders | For a sandbox dataset, 100% of payout amount attributed to typed components; sum of components = payout amount exactly |
| D2 | Runs are deterministic and replayable | Re-running with the same inputs, rule-set version and engine version yields an identical result hash; property test over randomised inputs |
| D3 | A proposed rule change can be replayed against history and diffed before adoption | What-if run produces a diff (newly matched, newly unmatched, changed matches) without mutating live state |
| D4 | Every decision is explainable | Every reconciliation item has a non-empty decision trace that references a rule version and evidence fields |
| D5 | Useful without a server | `cos reconcile` runs on CSV exports offline and writes a report |

## 1.7 Core value proposition

| For | Value |
|---|---|
| Finance/ops (P1) | "Know exactly what is in every bank deposit, and spend your time only on genuine exceptions." |
| Engineers (P2) | "A deterministic, auditable reconciliation engine you can self-host, extend with connectors, and trust in a security review." |
| Developers (P3) | "Add reconciliation to any client stack in an afternoon." |
| Auditors (P4) | "Every result reproducible; every resolution attributed and justified." |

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

Explicitly **not** a success metric on its own: GitHub stars.

## 1.13 Major product risks

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | Pain is real but not strong enough to change workflow | Medium | High | Discovery gate (V1); CLI prototype as cheap test |
| R2 | Data access: providers' exports are incomplete or inconsistent | High | High | Start with providers whose exports are known to be complete; design CSV profiles for messy data; surface gaps as exceptions rather than silently dropping rows |
| R3 | An open-source neighbour ships the same differentiators | Medium | Medium | Re-verify competition (D-02); differentiate on payout decomposition + replay + local providers |
| R4 | A false match causes a user to make a wrong financial decision | Low | Critical | Conservative defaults (no fuzzy auto-match above tolerance), decision traces, review queue for low-confidence matches, correctness test suite, clear disclaimer |
| R5 | Security incident in a self-hosted deployment (leaked financial data) | Low–medium | Critical | Secure defaults, threat model, no PAN storage, tenant isolation tests, signed releases, SECURITY.md process |
| R6 | Scope creep toward "platform" before the wedge works | High | High | This spec's non-goals; roadmap gates; every new module needs an ADR and user evidence |
| R7 | Single-maintainer bus factor | High | Medium | Documentation, design docs, ADRs, contributor onboarding; recruit a co-maintainer by v0.3 |
| R8 | Employer IP conflict | Low–medium | High | Clean-room policy; author confirms employment terms before publishing |
| R9 | Provider terms of service restrict API use or report redistribution | Low | Medium | Use official APIs and user-supplied exports only; never redistribute provider data; review provider ToS **[TO VERIFY]** |
| R10 | AI features erode trust (hallucinated numbers) | Medium | High | AI is optional, read-only, citation-verified, evaluated with a published dataset |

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
