# fulfilment

Picking, packing, carrier labels, shipping, tracking, and click and collect. Orders decides *what* was
bought; fulfilment gets it out of the building, once, and only after inventory agrees.

Spec: Part 05 §5.14.8 (INV-F-1..3), workflow WF-31, saga S7 (capture on shipment), §8.24.8 (schema
`db/fulfilment/`), contracts `contracts/proto/commerceos/fulfilment/v1/`.

## How it fits together

```
orders.v1 ──► orders_seen ──► worker: plan ──► one fulfilment order per stock location
                                │                 (inventory: the reservation's lines
                                │                  orders: is there an address?)
console ────/v1───────────► pack ──► carrier: label ──► ship ──► 1. inventory: ship the units
                            pickup: ready ──► collect ─────┘     2. orders: count them (S7 captures)
                                                                 3. ShipmentShipped / PickupCollected
carriers ───/webhooks/…───► verify ──► inbox ──► tracking history, status forward only
support, dispatcher ──/internal/v1──► shipments of an order, tracking; dispatcher: collection code
outbox ──► fulfilment.v1
```

- **Orders** (`internal/fulfilment/orders.go`). Every order event carries the whole order at a rising
  version, so the highest one wins: late, repeated and reordered events end in the same state. Planning
  waits until inventory says the reservation is confirmed.
- **Ship or collect** (`method` in `orders.go`, the only place that decides). The shopper's choice on the
  order decides; an order that does not say is shipped if it has an address. A pickup needs all its units at
  one store that offers pickup, which inventory says. What does not fit is held for staff, who can confirm
  that it is collected: no such store, no address to ship to, or an erased contact. No answer from orders or
  inventory decides nothing and is tried again. The decision is stored once, with who made it if staff did.
- **Handover** (`handover.go`, `shipments.go`, `pickups.go`). The wish to hand over is written first, then
  inventory is asked, then orders, then the event goes out with the status. Each step is recorded before
  the next, so a crash resumes where it stopped. The reference (`shipment:<id>`, `pickup:<id>`) is the same
  on every try.
- **An unknown outcome is never a refusal.** No answer, or an answer that makes no sense, is tried again
  with the same reference. Only inventory's clear no ends a handover, and staff see its reason. Once
  inventory has shipped the units there is no way back: orders is asked until it agrees.
- **Cancelling.** Orders asks inventory first, so inventory decides any race with a parcel. Fulfilment
  stops new work at once, gives labels back, and waits for the answer of a handover already in flight.
- **Labels** (`internal/carrier/`). The address is read from orders at the moment a label is made and goes
  to the carrier only. The label document is sealed before it is stored. If a void is asked for while a
  label's answer is unknown, the label is found first, then given back.
- **Tracking** (`tracking.go`). A webhook is verified, stored once, and applied. One that arrives before
  the parcel is known, or before the handover is finished, waits (up to 7 days for an unknown parcel).
  An older event is kept as history and moves nothing.
- **Click and collect.** `ready` sets the deadline and a code. Staff type the shopper's code or check an
  ID. A pickup whose deadline passes while it is being handed over is still collected.

Merchants and roles come from platform through `services/tenancy-replica`: run one instance next to this
service, with `TENANCY_REPLICA_SERVICE=fulfilment` and a `svc_maintenance` login to this database. Without it
nobody has a role here, and no order can be planned.

## What protects what

| Rule | Where |
|---|---|
| Never more packed than assigned (INV-F-1) | the fulfilment order is locked, then a deferred trigger checks at commit |
| Shipped or collected only after inventory (INV-F-2) | CHECK constraints on `shipments` and `pickups` |
| Webhooks verified and once (INV-F-3) | HMAC over the raw body with a time limit; inbox key; unverified ones are never applied, at most 100 an hour per account are recorded, and those go after 30 days; one account or tenant cannot use up the others' share of requests |
| A cancellation and a handover never both win | one lock on the fulfilment order (trigger `fulfilment_work_allowed`), raced in `db/concurrency.sh` |
| Guessing a collection code | 5 wrong tries, counted by the database, then ID check only; the code is an HMAC under a key outside the database |
| Personal data | no address, name or carrier text in any row, event, log line or error; labels and webhook bodies are sealed (AES-256-GCM, bound to tenant and object) |
| Tenants and merchants | forced RLS; another tenant's or merchant's ID answers 404 |
| Goods move on a person's decision | API keys and agents may only read |
| Every write is on record (WF-15) | each write of the console leaves one audit entry in its own transaction: `order.pickup_confirmed`, `shipment.packed`, `.void_requested`, `.ship_requested`, `pickup.made_ready`, `.collect_requested`, `carrier_account.connected`, `.status_changed`. A request to void, ship or collect is recorded when it is accepted; how it ended is on the parcel or pickup. A refused or repeated request leaves none, nor does a wrong collection code, a carrier's webhook or the worker. No entry has an address, a code or a secret's reference. Opening a label shows an address, so each look is on record too: `shipment.label_opened` |

## API

Console (`/v1`, gateway token and asserted identity):

| Route | Who |
|---|---|
| `GET merchants/{m}/fulfilment-orders` (`status`, `location_id`, `after`, `limit`) | any role for the merchant |
| `GET merchants/{m}/fulfilment-problems` (what is stuck, and why) | any role |
| `GET fulfilment-orders/{id}`, `GET shipments/{id}` | any role |
| `POST orders/{id}/confirm-pickup` (a held order is collected; 200 planned, 202 not yet, 409 `not_held`) | `fulfilment_operator`, `admin` |
| `POST fulfilment-orders/{id}/shipments` (pack; `Idempotency-Key`) | `fulfilment_operator`, `admin` |
| `GET shipments/{id}/label`, `POST shipments/{id}/void`, `POST shipments/{id}/ship` | `fulfilment_operator`, `admin` |
| `POST pickups/{id}/ready`, `POST pickups/{id}/collect` | `fulfilment_operator`, `admin` |
| `GET merchants/{m}/carrier-accounts` | any role |
| `POST merchants/{m}/carrier-accounts` (`Idempotency-Key`), `PATCH carrier-accounts/{id}` | `admin` |

`ship`, `void` and `collect` answer 200 when done, 202 when a neighbour has not answered yet (the worker
goes on), and 409 `refused` on a clear no.

Internal (`/internal/v1`, service token and `X-Caller-Service`):

| Route | Who |
|---|---|
| `GET orders/{id}/shipments`, `GET shipments/{id}` (with tracking) | `support`, `dispatcher` |
| `GET pickups/{id}/code` (the code to send to the shopper, while the pickup is ready) | `dispatcher` |

Support must send `X-Merchant-Id`; for dispatcher it is optional, and binding when sent.

Carriers (their own port): `POST /webhooks/carriers/{account}`.

## Configuration

| Variable | Meaning |
|---|---|
| `FULFILMENT_DATABASE_URL` / `FULFILMENT_MAINT_DATABASE_URL` | logins in `app_rw` and `svc_maintenance` |
| `FULFILMENT_KAFKA_BROKERS` | empty: no relay and no consumer |
| `FULFILMENT_GATEWAY_TOKEN` / `FULFILMENT_SERVICE_TOKEN` | at least 32 characters |
| `FULFILMENT_{INVENTORY,ORDERS}_URL` / `_TOKEN` | the neighbours; all four tokens differ |
| `FULFILMENT_PII_KEYS` | `ref=key,…`: 32 random bytes each (base64), the current key first |
| `FULFILMENT_PICKUP_CODE_KEY` | 32 random bytes (base64); changing it makes the codes already sent invalid |
| `FULFILMENT_SECRETS_FILE` | JSON list of `{tenant_id, merchant_id, ref, value}`: carrier credentials and webhook secrets |
| `FULFILMENT_OBJECT_DIR` | sealed labels and webhook bodies |
| `FULFILMENT_HTTP_ADDR` / `FULFILMENT_WEBHOOK_ADDR` | `:8080`, `:8081`; only the second may face the internet |
| `FULFILMENT_CALL_TIMEOUT`, `_CARRIER_TIMEOUT`, `_WORK_INTERVAL` | `5s`, `10s`, `2s` |
| `FULFILMENT_COLLECT_FOR` | `168h` **[TARGET: a setting per merchant]** |

## Tests

```bash
go test ./services/fulfilment/...
```

```bash
services/fulfilment/scripts/integration.sh
```

The integration suite runs against PostgreSQL 18 with the real migrations: lost answers at every step,
crashes between steps, cancellations racing handovers, packers racing for the last unit, early, forged and
repeated webhooks, collections and access. Inventory, orders and the carrier are fakes, written from the
real services' code. The [stack](../../deploy/compose/README.md) runs it with Kafka and the real ones: a
[browser test](../../apps/console/e2e/parcels.spec.ts) takes one order from payment to delivery. Pickups, cancellations
and a real carrier have not been run that way.

## Deploying a change to the order event

Consumers go first. This service skips what it does not know and never reads an event twice, so a choice it
missed is lost: deploy inventory, then fulfilment (schema first, every old instance stopped), then orders, then
checkout. Without inventory's location route, single-place collections are retried rather than held, and staff
cannot confirm them until inventory is there. An unknown `fulfilment_method` is refused like an unknown status.

## Open

- **The shopper does not choose the store.** Inventory reserves wherever there is stock, also for a pickup, so
  an order can be reserved at a warehouse or in two places. Staff can confirm it, but the collection is then
  recorded where the goods are reserved, one per place: nothing moves a reservation to a store. Checkout
  should ask for the store and reserve there.
- **A held order cannot be switched to shipping**, even if it has an address. Staff confirm the collection, or
  cancel the order in orders.
- **Capture on collection.** Collected units are reported to orders like a parcel, so S7 charges them then.
  The spec leaves this open.
- **Only the sandbox carrier exists.** No real carrier, and no polling for carriers without webhooks.
- **An expired pickup** keeps its stock until staff cancel the order; nothing puts it back by itself.
- **Cancelling single lines** after planning is not handled; orders cannot do it yet either.
- **If orders keeps refusing** units that inventory has shipped, the parcel stays in the problem list and is
  tried for ever. There is no way to settle it by hand.
- **Sealed objects are never deleted**, because the object store library cannot delete. Retention and erasure
  of labels need it, and an S3 adapter.
- **A carrier that refuses to void a label of a cancelled order** means the goods may be travelling. It is
  logged as an error and stays in the problem list; tracking of such a parcel is kept but moves nothing.
- **A returned parcel** (`returned_to_sender`) is only shown; restocking it is a person's job.
- **One service token for all callers**, and HTTP instead of gRPC as Part 05 states.
