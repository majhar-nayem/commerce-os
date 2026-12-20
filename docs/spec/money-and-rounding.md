# Money, Currency, Rounding and Time Rules

> Status: **Draft v0.2** (batch A; M9 added in batch B1) · **Normative.** These rules bind all three implementations (TypeScript, Go, Python), the database schema (Part 08) and the API (Part 09). A violation is a correctness bug, not a style issue.
> Terms: see [glossary.md](glossary.md).

---

## M1 Representation

| Rule | Statement | Rationale |
|---|---|---|
| M1.1 | Every amount is an **integer number of minor units** plus an **ISO 4217 alphabetic currency code**. | Exact arithmetic; no binary floating point. |
| M1.2 | The minor-unit exponent comes from a **versioned currency table** shipped with the code (e.g. USD 2, BDT 2, JPY 0, KWD 3), never a hard-coded `2`. | Zero- and three-decimal currencies exist and break naive code. |
| M1.3 | **Signed amounts, relative to an account.** Positive increases the balance of the account the record belongs to; negative decreases it. | One convention for sums; payout decomposition is a plain signed sum. |
| M1.4 | A payout appears **twice**: −X on the provider account (money leaves the provider balance) and +X as a bank statement line on the bank account. Matching compares magnitudes and requires opposite account perspectives. | Avoids the classic sign bugs when matching payouts to deposits. |
| M1.5 | Sign is **also** constrained by record kind: `capture ≥ 0`, `refund ≤ 0`, `refund_failure ≥ 0`, `fee ≤ 0` (a fee credit is an `adjustment`), `dispute ≤ 0`, `dispute_reversal ≥ 0`, `reserve_hold ≤ 0`, `reserve_release ≥ 0`, `payout_return ≥ 0`, `adjustment` any sign; payouts `≤ 0` on provider accounts; orders `≥ 0`; bank lines non-zero. Enforced by database CHECK constraints (validated in `db/tests`) and domain validation. | Sign errors are caught at ingestion, not during reconciliation. |
| M1.6 | Embedded fees are stored separately: a capture has `amount_minor` (gross), `fee_minor` (≤ 0) and `net_minor`, with the invariant `net = gross + fee`. | Providers report gross and net differently; storing all three makes discrepancies visible. |
| M1.7 | Range: amounts must fit in a signed 64-bit integer (±9.22 × 10¹⁸ minor units). Sums use **checked** arithmetic and fail loudly on overflow. | DB `BIGINT`, Go `int64`; TS `bigint` and Python `int` are unbounded, so the bound is enforced explicitly. |
| M1.8 | Zero amounts are allowed (e.g. a zero-value adjustment) but flagged in data-quality checks. | Real exports contain them; dropping them hides data. |

## M2 Language and transport

| Rule | Statement |
|---|---|
| M2.1 | **No floating-point type anywhere on a money path**: no JS `number`, Go `float64` or Python `float` for amounts, rates or tolerances. Enforced by lint rules (ESLint `no-restricted-syntax` on money modules; a Go analyzer in `tools/lint`; Ruff plus a custom check in Python) and by code review. |
| M2.2 | Each language has one money type with a shared contract: TypeScript `Money { minor: bigint; currency: CurrencyCode }`; Go `money.Amount { Minor int64; Currency Code }`; Python `Money(minor: int, currency: CurrencyCode)` (frozen dataclass). Arithmetic across different currencies is a type error at runtime (and at compile time where the language allows). |
| M2.3 | **JSON transport:** amounts are objects with the integer as a **string**: `{"amount_minor": "-125050", "currency": "BDT"}`. Strings avoid precision loss above 2⁵³ in JavaScript clients. The API rejects numeric JSON for amount fields with `400 invalid_amount_encoding`. |
| M2.4 | **Display formatting** is a presentation concern (`Intl.NumberFormat` in the UI); it never round-trips back into the domain. |
| M2.5 | **Shared golden vectors.** `spec/test-vectors/money.json` holds parsing, arithmetic, allocation and formatting cases. All three implementations run the same vectors in CI; a vector failure in any language blocks merge. This is a cross-language contract test. |

## M3 Parsing external data

| Rule | Statement |
|---|---|
| M3.1 | Decimal strings from files or APIs are parsed **as strings** using the currency exponent: `"1250.50" BDT → 125050`. Never `parseFloat`. |
| M3.2 | **Excess precision is rejected by default**: `"1250.505" BDT` fails the row with `excess_precision`. A CSV profile may declare `excess_precision: round_half_even` or `truncate` only if the provider is known to emit it; the raw string is retained as evidence. |
| M3.3 | Sign conventions vary between providers (separate debit/credit columns, parentheses, trailing minus, an "amount" that is always positive plus a "type" column). Each CSV profile declares its convention explicitly; there is no auto-guessing in the product. (A profile *authoring* assistant may suggest one; a human confirms.) |
| M3.4 | Thousands separators and locale-specific decimal marks are declared per profile (`decimal_mark: "." \| ","`). |
| M3.5 | Rows that fail parsing are **never dropped silently**. They are recorded as import errors with row number, raw content hash and reason, and surface as a data-quality exception. |
| M3.6 | Currency codes are validated against the table. Unknown codes fail the row. |

## M4 Rounding

CommerceOS **does not recompute amounts that providers report**. Provider-reported amounts are facts; CommerceOS compares them. (This applies to provider data. Amounts CommerceOS itself computes, such as prices, discounts, tax and refund splits, follow M9.)

Rounding is permitted only in these places, each with a fixed mode:

| Where | Mode | Notes |
|---|---|---|
| Parsing with declared excess precision (M3.2) | As declared in the profile | Raw string kept |
| Allocating an aggregate across members (e.g. distributing a batch fee across N captures for a per-order margin report) | **Largest-remainder method**, ties broken by ascending stable record ID | Guarantees allocations sum exactly to the total; deterministic |
| Derived ratios for display (match rate %, basis points) | Half-even, display only | Never stored as money |
| Implied FX rate for explanations | Computed as an exact rational; displayed to 6 significant digits | Explanatory only — see M5 |

**Allocation example (normative test vector).** Allocate a fee of −100 minor units across 3 captures weighted 1:1:1:
exact shares −33.33…; floors −33, −33, −33 (sum −99); the remaining −1 goes to the largest remainder, tie → lowest record ID. Result: `[-34, -33, -33]`. The sum is always exactly −100.

## M5 Foreign exchange

| Rule | Statement |
|---|---|
| M5.1 | When a provider converts currency, CommerceOS stores **both** sides as reported (source amount + currency, settled amount + currency) and the provider's rate if given. |
| M5.2 | Rates are stored as exact decimals (`NUMERIC(38,18)` in Postgres; decimal strings in transport; `big.Rat` in Go, `decimal.Decimal` with an explicit context in Python, a decimal library in TS) with **base/quote direction, source and timestamp**. |
| M5.3 | CommerceOS never decides truth by recomputing a conversion. Differences between the expected amount (order currency) and the settled amount are recorded as an `fx` component in the payout decomposition, with the implied rate for explanation. |
| M5.4 | Match rules across currencies must name the FX evidence they rely on (a provider-reported conversion). Matching across currencies with no FX evidence is not allowed. |

## M6 Tolerances

| Rule | Statement |
|---|---|
| M6.1 | A tolerance is `{ absolute_minor?: integer ≥ 0, relative_bps?: integer ≥ 0 }`; when both are set, a variance must satisfy **both**. |
| M6.2 | Relative checks use integer arithmetic only: `|a − b| × 10000 ≤ relative_bps × |b|` (computed with checked 128-bit or big-integer intermediate values). |
| M6.3 | A per-tenant **tolerance ceiling** caps every rule (default: 0 — exact matching only — until an admin raises it). |
| M6.4 | Any accepted non-zero difference produces a `matched_with_variance` item and a `variance` component; it is never absorbed into the matched amount. |
| M6.5 | Variance above the merchant's review threshold opens an exception even when within tolerance. |

## M7 Time

| Rule | Statement |
|---|---|
| M7.1 | Instants are stored as `timestamptz` (UTC) and transported as RFC 3339 with offset. |
| M7.2 | Calendar dates with business meaning are stored as `DATE` **together with the time zone that defines them**: `settlement_date` + provider account's `settlement_tz`; `business_date` + merchant's `timezone`. |
| M7.3 | Period boundaries (daily, weekly, monthly reports; run windows) are evaluated in the merchant's time zone using IANA zone names, never fixed offsets. DST transitions are covered by golden vectors. |
| M7.4 | Provider cut-off times (e.g. "transactions before 23:59 provider time settle T+2") are modelled per provider account and used only to predict *expected* payout membership; actual membership comes from provider data. |
| M7.5 | Clocks: the system clock is injected (a `Clock` port) in all three languages so that time-dependent rules are deterministic in tests and replays. A replayed run uses the original run's `as_of` instant, never "now". |

## M8 Identity and duplicates (money-relevant)

| Rule | Statement |
|---|---|
| M8.1 | A provider record's natural key is *(tenant, provider_account, record_kind, external_id)*. A unique constraint enforces it. |
| M8.2 | A re-imported record with the same natural key and the **same content hash** is a no-op. With a **different** content hash it is a new **revision** (provider corrections happen); the earlier revision is kept, and the change raises a `record_revised` data-quality exception if the record was already reconciled. |
| M8.3 | A record lacking a stable external ID (some bank exports) gets a synthetic key: hash of *(account, date, amount, normalised description, occurrence index within identical rows of the same file)*. Such records are marked `identity = synthetic` and duplicate detection across files for them is probabilistic and is surfaced, not auto-resolved. |

## M9 Commerce pricing, tax and tenders

These rules govern amounts CommerceOS **computes** as the system of record: quotes, order totals, refunds and stored balances. They sit alongside M4, which governs amounts **reported** by providers.

| Rule | Statement |
|---|---|
| M9.1 | Prices, discounts, shipping and tax are integers in minor units of the **presentment currency**. Percentages and tax rates are exact decimals (`NUMERIC(9,6)`; decimal strings in transport), never floats. |
| M9.2 | **A quote is a pure function** of *(cart lines, price-list versions, promotion versions, tax-rule versions and the tax region's rounding level and mode, shipping-rate version, customer group, presentment currency, FX snapshot if any, `as_of`)*. It is stored with its inputs and a `quote_hash`. Re-pricing the stored inputs MUST reproduce the same totals and hash (claim D7). The clock is injected (M7.5). |
| M9.3 | **An order freezes its accepted quote.** It is never re-priced after placement; later price, promotion or tax changes affect only new quotes. Order edits create a new quote and record the difference explicitly. |
| M9.4 | **Order of operations:** (1) unit price × quantity → line subtotal; (2) line-level promotions; (3) order-level promotions **allocated to lines** by largest remainder (M4) weighted by line subtotal after step 2, ties by ascending line ID; (4) shipping; (5) tax on each line's post-discount amount, and on shipping where the tax rule says so; (6) totals. Every step is recorded in the quote explanation. |
| M9.5 | **Promotion stacking** is decided by each promotion's stacking class (`exclusive`, `stackable`, `best_of`) and priority, evaluated in a total order (priority, then promotion ID). Discounts never make a line negative, and an order total is never below zero. |
| M9.6 | **Tax rounding level** is set per tax region: `line` (round each line's tax, then sum) or `order` (sum exact line taxes, round once, then allocate to lines by largest remainder). The rounding mode is **half-up (away from zero)** unless the region's rule states otherwise **[TO VERIFY per jurisdiction before production use]**. |
| M9.7 | **Tax-inclusive prices:** `net = round(gross ÷ (1 + rate))` computed as an exact rational, then `tax = gross − net`. This guarantees `net + tax = gross` exactly. Tax-exclusive: `tax = round(net × rate)`. |
| M9.8 | **Gift cards and store credit are liabilities**, stored as an append-only balance ledger (`issue`, `reserve`, `redeem`, `release`, `refund_credit`, `expire`, `adjust`) per instrument. Balance = sum of entries, and is ≥ 0 at all times, enforced in the database. A checkout *reserves* the amount and placement *redeems* it, in the same saga as stock. These tenders never pass through a provider, so reconciliation sees them as tender records, not provider transactions. |
| M9.9 | **Multiple tenders:** an order's total equals the sum of its tender amounts exactly. **Refunds are allocated to tenders** in reverse order of capture (the last tender paid is refunded first), unless the merchant or shopper chooses store credit. For each tender, refunded ≤ captured (INV-O-3). |
| M9.10 | **Multi-currency presentment:** by default, prices come from a price list in the presentment currency, with no conversion. If converted pricing is enabled, the FX rate snapshot (source, timestamp, direction) is part of the quote inputs. Conversion rounds **half-even** to the presentment currency's exponent, and the shopper is charged in the presentment currency. Any difference to the settlement currency is reconciled under M5. |
| M9.11 | **Partial capture and partial refund** amounts are computed from frozen order-line amounts, never from current prices. |

**Normative test vectors** (added to the golden-vector suite in all three languages):

| # | Case | Input | Expected |
|---|---|---|---|
| TV-9.1 | Order-level discount allocation (M9.4) | Lines 3,333 / 3,333 / 3,334 (IDs ascending); order discount −1,000 | Exact shares −333.3 / −333.3 / −333.4 → floors −333 / −333 / −333 (sum −999) → remainder −1 to the largest remainder (line 3) → **[−333, −333, −334]** |
| TV-9.2 | Inclusive tax extraction (M9.7) | Gross 1,000; rate 15% | net = round(1000 ÷ 1.15 = 869.565…) = **870**; tax = **130**; 870 + 130 = 1,000 |
| TV-9.3 | Exclusive tax, line rounding (M9.6) | Two lines of net 333 each; rate 7.5% | 333 × 0.075 = 24.975 → **25** per line; tax total **50** |
| TV-9.4 | Exclusive tax, order rounding (M9.6) | Same lines | exact 24.975 + 24.975 = 49.95 → **50**; allocated **[25, 25]** |
| TV-9.5 | Discount floor (M9.5) | Line subtotal 500; stacked discounts −300 and −400 | Line discount capped at **−500**; line total **0**; the second discount's unused amount is recorded as "not applied" in the explanation |
| TV-9.6 | Refund allocation across tenders (M9.9) | Paid: gift card 2,000 (captured first), card 8,000 (captured second); refund 9,000 | Card **−8,000**, gift card **−1,000** |

## Conformance checklist (for code review)

- [ ] No float types on money paths (lint passes).
- [ ] Amounts in JSON are strings.
- [ ] Every new amount column is `BIGINT` with a sign CHECK appropriate to its kind.
- [ ] Currency exponent read from the table.
- [ ] Any rounding uses one of the modes in M4, with a golden vector added.
- [ ] Any new date field states its defining time zone.
- [ ] New parsing paths record failures instead of dropping rows.
- [ ] Any computed price, discount, tax or refund split follows M9 and has a golden vector.
- [ ] Quotes store their inputs and `quote_hash`; nothing re-prices a placed order.
