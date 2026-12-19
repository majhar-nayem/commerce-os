# Money, Currency, Rounding and Time Rules

> Status: **Draft v0.1** (batch A) · **Normative.** These rules bind all three implementations (TypeScript, Go, Python), the database schema (Part 08) and the API (Part 09). A violation is a correctness bug, not a style issue.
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

CommerceOS **does not recompute amounts that providers report**. Provider-reported amounts are facts; CommerceOS compares them.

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

## Conformance checklist (for code review)

- [ ] No float types on money paths (lint passes).
- [ ] Amounts in JSON are strings.
- [ ] Every new amount column is `BIGINT` with a sign CHECK appropriate to its kind.
- [ ] Currency exponent read from the table.
- [ ] Any rounding uses one of the modes in M4, with a golden vector added.
- [ ] Any new date field states its defining time zone.
- [ ] New parsing paths record failures instead of dropping rows.
