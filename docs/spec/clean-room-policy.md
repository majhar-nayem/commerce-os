# Clean-Room Policy

> Status: **Draft v0.1** (batch A) · Applies to: every contributor, including the project founder.

CommerceOS works in a domain (payments, reconciliation, ledgers, AI investigation) where many contributors also work professionally. To keep the project legally clean and trustworthy, all contributions must be **independently created**.

## Rules

1. **No employer or client material.** Do not contribute code, schemas, migrations, prompts, test data, configuration, diagrams, documents or internal names taken from any employer, client or former employer — even if paraphrased or "rewritten from memory" line by line.
2. **General knowledge is fine.** Publicly documented techniques (transactional outbox, idempotency keys, double-entry concepts, published provider APIs, standards such as ISO 4217) and your own professional experience *as general know-how* are expected and welcome.
3. **Public sources only for third-party facts.** Provider behaviour must be derived from public documentation, sandbox accounts, or data the contributor is entitled to share. Cite the public source in the connector's README.
4. **No real personal or financial data.** Test fixtures are synthetic or generated. Real exports from design partners are never committed; they are used locally under the partner's permission and deleted afterwards.
5. **No card data.** No PAN, CVV, track data or PIN — real or realistic-looking — anywhere in the repository, including fixtures. Use provider-published test identifiers only.
6. **Check your employment terms.** Some employment contracts assign rights in work related to the employer's business, even work done in personal time. Contributors are responsible for confirming they may contribute. **The founder confirms this for themself before the repository is made public.**
7. **DCO sign-off.** Every commit carries `Signed-off-by:` (see `CONTRIBUTING.md`), certifying the contributor has the right to submit it under Apache-2.0.

## If a violation is found

The commit is reverted, the history rewritten if needed before release, and the incident recorded (without reproducing the material) in the maintainers' log.
