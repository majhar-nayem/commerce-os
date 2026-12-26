# console

Where people work: what reconciliation found, why, and what to do about it; the orders; what
shoppers ask; and what is sold, for how much and how many there are. A React app of static files that owns nothing. The [edge](../../services/edge/README.md)
serves it, signs people in and forwards its requests; every rule it seems to apply is applied again by
the service behind it.

Spec: WF-04 (people, roles, keys), WF-12 (working an exception), WF-13 (resolutions), WF-15 (audit),
WF-25, WF-26 and WF-32 (orders, returns, payment problems), WF-28 to WF-30
(products, prices and promotions, stock), WF-34 to WF-39 (support).
React 19, Vite, react-router, TanStack Query; no component library.

## What is in it

| Page | For |
|---|---|
| Exceptions | the queue, the most serious first; filters live in the address, so a view can be shared |
| An exception | the record beside what it was compared with and the check that failed; for a payout, how its amount was made up; assign, start, comment, propose, approve, reject, withdraw, reopen; the AI investigation where the installation has one |
| Reconciliation | the runs of each scope, running one now, each run's records by outcome with the reason for every one, and every payout from what was collected to what was paid out |
| Orders | every order, by status or number; the refunds that wait for a second person; the parcels that left unpaid |
| An order | what was ordered, paid, shipped, returned and given back; refund, return, cancel, and each step of a return for whoever may take it; who ordered, on request |
| Tickets | the queue, still to do first; found by ticket, order or email address; a new one for somebody on the phone |
| A ticket | the conversation, replies and notes, macros, help from AI where there is one; what the owning services say about its orders right now, and refunds, returns and cancellations asked of them; status, assignment, tags, time limits, merging |
| Macros and teams | for support leads; time limits, hours and routing are shown |
| Catalog | products by status, title, address or SKU; a new one with a SKU for every combination of its options; categories |
| A product | its variants with what each costs and how many there are; what the shop says about it; what keeps it from selling; on sale now or later, back to a draft, withdrawn |
| Prices | a list's prices by SKU, or only what has none; what is typed is looked over beside the old prices, then published together; the latest sets of prices |
| Promotions | what runs now and who gets it; a new one with a code or for everybody; its codes; ending it |
| Stock | what is there, held and can be sold, by level, place, SKU or product; for each item goods received, counts corrected with a reason, moves, limits, and its ledger; the places |
| Settings | merchants and accounts, people and roles, API keys, the audit log of every part of the system and its check |
| Invitation | `/invite#token`: the token stays out of server logs and leaves the address bar at once |

## Decisions

| Rule | How |
|---|---|
| No digit is lost | recon writes amounts as JSON integers up to 2^63 and JavaScript numbers are exact to 2^53 only, so every `*_minor` is read from its source text and stays a string or `bigint` until it is drawn. An amount that is not whole is an error, never a rounded figure. |
| Nothing is invented | A code the console has no words for is shown as it is. What a model wrote is marked as such, next to how many look-ups it rests on, and starts a proposal only when a person picks it up. |
| A retry is not a second decision, refund or reply | Each carries an idempotency key that stays the same while its content does and no answer has come, whatever a fresh read shows meanwhile. When the answer to a write is lost, the page says it may have been done and reads everything again. |
| Two people | The person who proposed a decision or asked for a refund is not offered its approval; the service would refuse it too. |
| Not knowing is said | A refund whose end the provider has not told is neither done nor failed: the page warns against refunding it another way. A part of a ticket's panel that could not be read says so, shows no older value and offers nothing to do. |
| A customer's name is asked for | Who ordered and who asked are behind a button, since each look is recorded. An email address that is searched for is sent in a request's body and never stands in a page's address. |
| Where somebody starts | is where their role has work: exceptions, tickets, orders, the catalog or stock. |
| A price is changed against what was on screen | Prices typed over one set are refused once another took over. They stay typed, now beside the new figures, and only a second try publishes them. What was not touched follows the newer prices. |
| A promotion is not everybody's by accident | One without a code applies to every order, so a new one gets its code before it starts, and the page warns where there is none. |
| Somebody else's edit is not undone | A form sends only what was changed in it. Products and limits have a version: a change based on an older one is refused, and the next try goes on from the newer. Places have none, so there the last one to change a field wins; a category is looked at again before it is moved. |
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

- Pictures are shown by their description only and added through the API, as there is nowhere to upload them yet;
  so are tax rules, delivery rates, gift cards, customer-group prices, and promotions for some variants or customers only.
- A promotion's smallest order is a number without a currency in pricing, so a shop with price lists in several
  can only set one for an amount off. Adding a second currency later leaves the minimums there are as they were.
- Drafts of price sets made through the API are shown, not published, here.
- A price change for a later date: it would need the prices in force to end when the new ones begin.
- Analytics reports; uploading files and CSV
  profiles (the API is there); writing rule sets; bulk actions (WF-12 A1) and the export (A2).
- Closed exceptions have no list in the API, so they are reached by link only.
- The audit log is filtered by part, person and merchant; by action, thing or period only through the API.
- Support's time limits, hours, routing, mailboxes and help articles are changed through the API only. The
  API has no way to load the older messages of a very long ticket.
- Orders' search is by number; by a customer's email it goes through their ticket.
- One language. The words are in one file (`src/words.ts`) for the codes, but not for the pages.
