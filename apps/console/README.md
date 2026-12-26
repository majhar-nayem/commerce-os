# console

Where people work: what reconciliation found, why, and what to do about it. A React app of static
files that owns nothing. The [edge](../../services/edge/README.md) serves it, signs people in and
forwards its requests; every rule it seems to apply is applied again by the service behind it.

Spec: WF-04 (people, roles, keys), WF-12 (working an exception), WF-13 (resolutions), WF-15 (audit).
React 19, Vite, react-router, TanStack Query; no component library.

## What is in it

| Page | For |
|---|---|
| Exceptions | the queue, the most serious first; filters live in the address, so a view can be shared |
| An exception | the record beside what it was compared with and the check that failed; for a payout, how its amount was made up; assign, start, comment, propose, approve, reject, withdraw, reopen; the AI investigation where the installation has one |
| Reconciliation | the runs of each scope, running one now, each run's records by outcome with the reason for every one, and every payout from what was collected to what was paid out |
| Settings | merchants and accounts, people and roles, API keys, the audit log and its check |
| Invitation | `/invite#token`: the token stays out of server logs and leaves the address bar at once |

## Decisions

| Rule | How |
|---|---|
| No digit is lost | recon writes amounts as JSON integers up to 2^63 and JavaScript numbers are exact to 2^53 only, so every `*_minor` is read from its source text and stays a string or `bigint` until it is drawn. An amount that is not whole is an error, never a rounded figure. |
| Nothing is invented | A code the console has no words for is shown as it is. What a model wrote is marked as such, next to how many look-ups it rests on, and starts a proposal only when a person picks it up. |
| A retry is not a second decision | A proposal carries an idempotency key that stays the same while its content does. When the answer to a write is lost, the page says it may have been done and reads everything again. |
| Two people | The person who proposed is not offered the approval; the service would refuse it too. |
| What is on screen is current | Every write is followed by a fresh read, a conflict says that somebody else was faster, and a page that waits for an approver or a run asks again by itself. |
| No secrets in the page | The session is an HttpOnly cookie. `localStorage` holds the chosen workspace and merchant only. An invitation token waits in `sessionStorage` while its owner signs in. New keys and invitation links are shown once. |
| Usable without a mouse | Native controls and dialogs, visible focus, focus moved to the new page's content, arrow keys (or j and k) between rows once one has the focus. The browser tests scan every page with axe for WCAG 2.2 AA; that finds many faults, not all. |
| Dates are the merchant's | Times are shown in the merchant's time zone on its pages, and in the reader's own in Settings. |

## Running and testing

```
deploy/compose/up.sh                     # everything, with demo data, at http://localhost:3000
pnpm install && pnpm build                # once: the console uses the shared libraries as built
pnpm --filter @commerceos/console exec vite   # the source at :5173, with that stack's API
apps/console/scripts/e2e.sh              # browser tests; they need the stack fresh
```

`pnpm typecheck` and `pnpm test` cover the parts without a browser.

## Open

- Workspaces for orders, support and the catalog; analytics reports; uploading files and CSV
  profiles (the API is there); writing rule sets; bulk actions (WF-12 A1) and the export (A2).
- Closed exceptions have no list in the API, so they are reached by link only.
- exceptions, recon and ingestion do not send audit entries to platform yet. The audit page says
  what it covers; an exception's own page has who proposed and approved.
- One language. The words are in one file (`src/words.ts`) for the codes, but not for the pages.
