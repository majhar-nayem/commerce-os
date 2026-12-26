# The stack on one machine

The reconciliation part of CommerceOS with everything it needs, to try it out and to test it as a
whole. **Not for production**: one broker, one database server, no TLS, a demo identity provider.

```
deploy/compose/up.sh                        # build, start or update, fill with demo data
docker compose -p commerceos down           # stop, keep the data
docker compose -p commerceos down -v        # stop and delete the data
```

Then open http://localhost:3000. The first run writes random secrets to `.env` here (ignored by git,
readable by you only); `DEMO_PASSWORD` in it is the password of the three demo people: `amina`
(admin), `rahim` (reconciler) and `farida` (approver).

| | |
|---|---|
| Services | platform, ingestion, recon, exceptions, [edge](../../services/edge/README.md) with the [console](../../apps/console/README.md), and one tenancy replica per service that checks roles |
| With | PostgreSQL 18 (a database and two logins per service; row-level security forced; migrations applied at every start), Kafka, Redis, Keycloak |
| Open to this machine | 3000 (console and API) and 8081 (sign-in), on 127.0.0.1 only. Only the edge and Keycloak are on a network that leads outside; the rest is on one without a way out. |
| Left out | ai (needs a model provider), and the commerce services |

## The demo data

`seed.mjs` acts through the public API only, as the demo people, so filling the stack is also a test
of it end to end: it invites and signs in, registers accounts, activates rules, sends four CSV files
and waits for the run. The files are synthetic and the same on every machine but for their dates:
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
