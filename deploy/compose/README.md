# The stack on one machine

CommerceOS with everything it needs, to try it out and to test it as a whole: a shop that sells, the
people who look after its orders and customers, and the reconciliation of what it sold. **Not for production**: one broker, one database server, no TLS, a demo identity provider.

```
deploy/compose/up.sh                        # build, start or update, fill with demo data
docker compose -p commerceos down           # stop, keep the data
docker compose -p commerceos down -v        # stop and delete the data
```

Then open http://localhost:3001 for the shop and http://localhost:3000 for the console. A stack filled by an older version may lack
people or data that newer pages expect: start it with new data (`down -v`). The first run writes random secrets to `.env` here (ignored by git,
readable by you only); `DEMO_PASSWORD` in it is the password of the demo people: `amina`
(admin), `rahim` (reconciler) and `farida` (approver) of Demo Shop, `imran` (order manager),
`salma` (support agent), `nasrin` (merchandiser) and `jamal` (inventory manager) of Taant Ghar. Shoppers have accounts of their own: open one in
the shop with any address, and find its letter at http://localhost:8025, where all mail stays.

| | |
|---|---|
| Services | platform, ingestion, recon, exceptions, catalog, pricing, inventory, checkout, orders, payments, dispatcher, support, one tenancy replica per service that checks roles, and [edge](../../services/edge/README.md) with the [console](../../apps/console/README.md) |
| Shop | the [storefront](../../apps/storefront/README.md), for the demo shop Taant Ghar |
| With | PostgreSQL 18 (a database and two logins per service; row-level security forced; migrations applied at every start), Kafka, Redis, OpenSearch, Keycloak, a mail catcher (Mailpit) and a payment sandbox (below) |
| Open to this machine | 3000 (console and API), 3001 (shop), 8025 (the letters it sent), 8081 (staff sign-in) and 8082 (payment sandbox), on 127.0.0.1 only. Only the edge, the shop, the sandbox, the mail catcher and Keycloak are on a network that leads outside; the rest is on one without a way out. |
| Left out | fulfilment (so nothing ships), analytics, and ai (needs a model provider). Support answers tickets, but its replies are recorded and not mailed: it has only a sandbox mail provider yet. |

## The demo data

`seed/` acts through the public API only, as the demo people, so filling the stack is also a test of
it end to end. It sets up the shop (12 products in 26 variants, prices, stock, tax, delivery and the
discount code `WELCOME10`), its help desk (hours, time limits, macros and three questions), and a second merchant whose books are worth looking at: it registers
accounts, activates rules, sends four CSV files and waits for the run. The files are synthetic and the same on every machine but for their dates:
280 orders, their payments, 14 payouts and a bank statement, with these things wrong:

| | |
|---|---|
| `ORD-1064` | ordered, never captured |
| `ORD-1093` / `ch_1093` | captured 150.00 short of the order |
| `ORD-1037` / `ch_1037` | captured 0.50 short, which the rule allows |
| `ch_1151_b` | captured for an order the shop does not have |
| `po_506` | paid out, never arrived at the bank |
| `po_509` | paid out 250.00 less than its transactions, so its deposit is unexplained too |
| `TRANSFER IN` | 500.00 at the bank from nobody known |

The seed fails if the run finds anything else. An interrupted one goes on where it stopped if it
is started again the same day (the files are dated by it); only between creating the tenant and its
admin accepting it cannot, and says so.

## The payment sandbox

`sandbox/` stands in for the payment provider, so that nobody needs an account or a card to try the
shop, and no money moves. It answers the calls the payments service makes, sends signed webhooks,
and shows a form that asks how the bank should answer: paid, confirm first, or declined. It is
written from Stripe's documentation and **has not been compared with the real thing**; it keeps no
card data because it never asks for any.

What it took is settled and reported on request, in the files an import expects:

```
curl -X POST http://localhost:8082/sandbox/payouts
curl -O http://localhost:8082/sandbox/transactions.csv    # also payouts.csv and bank-statement.csv
```

Imported for the shop's accounts, they are reconciled with its orders by the scope "Online shop".
The storefront's [browser tests](../../apps/storefront/e2e/reconcile.spec.ts) do exactly that.
