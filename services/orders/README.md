# orders

Orders, cancellations, returns and order refunds. Checkout places an order here once the money is held;
from then on orders decides *what* is charged, cancelled and given back, and payments, pricing and
inventory carry it out.

Spec: Part 05 §5.14.7 (INV-O-1..6), sagas S5 (cancellation), S6 (returns) and S7 (capture on shipment),
§8.24.7 (schema `db/orders/`), contracts `contracts/proto/commerceos/orders/v1/`.

## How it fits together

```
checkout ───/internal/v1──► PlaceOrder, GetOrderByCheckout      pricing.quote, payments.get ◄── checked first
fulfilment ─/internal/v1──► shipments ──► capture per parcel ─┐
console ────/v1───────────► cancel, returns, refunds, retries │
storefront ─/v1/storefront► own orders, cancel, return        ├─► payments.commands.v1
support, exceptions ──orders.commands.v1──► cancel, return,   │     capture, void, request_refund
                                            refund ───────────┘
payments.v1 ──► tender totals, refund and capture outcomes
catalog.products.v1 ──► SKU and title replica
worker ──► order_tasks: release stock, restock (inventory); gift-card and store credit (pricing)
           completes orders whose return window has closed
outbox ──► orders.v1: the whole order at a rising version, returns, refunds, refused commands
           platform.audit.v1: what staff did
```

- **Placing** (`src/placement.ts`). Amounts are copied from pricing's quote, never from the caller, and the
  payment must really hold the tender's amount. One order per checkout: a repeat gets the same order, a
  different request is refused. When checkout asks for an order that does not exist, the 404 is recorded,
  and that checkout can never place one afterwards, so checkout may safely let the money go.
- **What payments says** (`src/consumers.ts`). Every event carries the payment's running totals, which only
  grow, so orders keeps the highest seen. Late, repeated, reordered and early events (before the order
  exists) all end in the same state.
- **Money out** (`src/refunds.ts`). A refund is one decision, split over the tenders: the card first, then
  gift cards from the last one used (M9.9). Each part has its own ID, which payments and pricing use as the
  key, and its own attempt number. An unknown outcome is never a refusal: only a definite decline allows
  another attempt. Refunds above the merchant's threshold, and all goodwill, wait for a second person.
- **Cancelling** (`src/cancellation.ts`). Inventory releases the stock first and decides any race with a
  parcel. Then the authorisation is voided and captured money refunded. The database refuses `cancelled`
  while anything is held.
- **Shipping** (`src/shipments.ts`). Each parcel is charged once. Gift cards cover the first parcels.
  Amounts are cumulative, so the captures add up to exactly the card's share.
- **Returns** (`src/returns.ts`). No money before inspection. A line returned in pieces gives back exactly
  what it cost. A refund that moved nothing sends the return back for another decision. When a parcel was
  never paid for, or another refund still holds the money, a person names the amount.
- **One lock.** Every change locks the order row first, so one order's decisions take turns.
- **Calls to other services** (`src/worker.ts`) are tasks written with the decision, leased, repeated with
  the same key until there is a definite answer, and recorded together with their effect.

## What protects what

| Rule | Where |
|---|---|
| One order per checkout, and none after a recorded no (INV-CK-1) | unique `checkout_id`; triggers on `orders` and `closed_checkouts` under one lock |
| Totals and tenders add up (INV-O-1) | deferred trigger at commit |
| Never more back than was taken, per tender and per line (INV-O-3) | checked in the service, then again by the database at commit |
| No cancellation after shipping, none finished while money is held (INV-O-4) | inventory, then `orders_transition` |
| Four eyes (INV-O-5) | policy trigger and CHECKs: the threshold covers all of an order's refunds nobody approved, so splitting one changes nothing; the approver must hold the role and not be the requester |
| Payment status only from payments (INV-O-6) | the application role cannot write tender totals |
| Money moves on a person's decision | API keys and agents may only read; commands name a person who holds the role |
| Personal data | the contact is sealed (AES-256-GCM, bound to tenant and order), in no event, list or timeline; each look by staff is recorded |
| Every write is on record (WF-15) | Each write by staff leaves one audit entry in its own transaction: `refund.requested`, `.approved`, `.rejected`, `.retried`, `return.requested`, `.approved`, `.rejected`, `.received`, `.inspected`, `.settled` (with the refund it made), `order.cancellation_requested`, `capture.retried`, and `order.contact_viewed`, because that read is of personal data. A command from support or exceptions leaves the same entry, in the name of the person behind it, with the service and its source ID; the address they called from is not known here. Entries hold IDs, amounts and statuses, never a reason somebody typed: the log cannot be erased. Shoppers' own cancellations and returns are on the order's timeline and leave none; nor do refused and repeated requests, or what the system does next, such as the refund of a cancelled order. |

## API

Console (`/v1`, gateway token and asserted identity):

| Route | Who |
|---|---|
| `GET merchants/{m}/orders` (`?status=`, `?order_number=`), `GET orders/{id}` | any role for the merchant |
| `GET orders/{id}/contact` | order, support and fulfilment roles |
| `POST orders/{id}/cancel` (202) | `order_manager`, `admin` |
| `POST orders/{id}/returns`, `returns/{id}/approve`, `reject`, `settle` | `order_manager`, `admin` |
| `POST returns/{id}/receive`, `inspect` | also `fulfilment_operator`, `inventory_manager` |
| `POST orders/{id}/refunds`, `refunds/{id}/retry` | also `support_agent`, `support_lead` |
| `GET merchants/{m}/refunds/pending`, `POST refunds/{id}/approve`, `reject` | reading: any role; deciding: `approver`, `admin` |
| `GET merchants/{m}/captures/failed`, `POST captures/{id}/retry` | reading: any role; retrying: `order_manager`, `admin` |

Storefront (`/v1/storefront`, signed-in shoppers): `GET orders`, `GET orders/{id}`,
`POST orders/{id}/cancel`, `POST orders/{id}/returns`.

Internal (`/internal/v1`, service token and `X-Caller-Service`): `POST orders` and
`GET orders/by-checkout/{id}` (checkout), `GET orders/{id}` and `GET orders/{id}/contact` (fulfilment,
dispatcher, support), `POST orders/{id}/shipments` (fulfilment). Support also sends `X-Merchant-Id`, and
sees only that merchant's orders, each with its refunds per tender, returns and
cancellation, as codes, amounts and dates: nobody's typed reasons.

PlaceOrder takes `fulfilment_method` (`ship` or `pickup`) as the shopper chose it; the order shows it and every
`orders.v1` event carries it, empty when checkout did not say. Unknown fields are refused, so deploy orders
before a checkout that sends a new one, and [fulfilment before orders](../fulfilment/README.md).

Creating a return or a refund needs an `Idempotency-Key`.

## Configuration

| Variable | Meaning |
|---|---|
| `ORDERS_MODE` | `api`, `worker` or `all` (default) |
| `ORDERS_DATABASE_URL` / `ORDERS_MAINT_DATABASE_URL` | logins in `app_rw` and `svc_maintenance` |
| `ORDERS_KAFKA_BROKERS` | empty: no relay and no consumers |
| `ORDERS_GATEWAY_TOKEN` / `ORDERS_SERVICE_TOKEN` | at least 32 characters, different |
| `ORDERS_{PRICING,INVENTORY,PAYMENTS}_URL` / `_TOKEN` | the dependencies |
| `ORDERS_PII_KEYS` | `ref=key,…`: 32 random bytes each, the current key first |
| `ORDERS_RETURN_WINDOW` | default `30d` **[TARGET: a setting per merchant]** |
| `ORDERS_CALL_TIMEOUT`, `ORDERS_WORK_INTERVAL`, `ORDERS_RETRY_BASE` | `5s`, `1s`, `2s` |

## Tests

```bash
pnpm --filter "@commerceos/orders" test
```

```bash
services/orders/scripts/integration.sh
```

The integration suite runs against PostgreSQL 18 with the real migrations. Pricing, inventory and payments
are fakes that keep the idempotency the real services promise, and payments' events are fed to the
consumers directly. It has not run against a Kafka broker or the real neighbours.

## Open

- **Fulfilment is not built yet.** `POST orders/{id}/shipments` is what orders needs from it.
- **Not built:** exchanges, order edits (`order_adjustments`), cancelling single lines, invoices, guests
  looking up an order.
- **Restocking** puts units back on the first stock item of the order's reservation for that variant. If
  inventory refuses, the timeline says so and the stock is corrected by hand.
- **Customer erasure (S8)** waits for platform's events; the contact can already be cleared.
- **Alerts** for failed captures and refunds are a list and a log line until dispatcher exists.
- **Authorisation expiry.** A parcel shipped after the authorisation ended shows up as a failed capture.
  There is no write-off yet, so such an order never becomes `completed`.
- **Refunds that can never succeed** (a closed card, or a gift card checkout never managed to redeem) stay
  `failed`, and a cancellation waiting for one stays `cancellation_pending`. Recording that the money was
  settled by hand is not built.
- **The internal calls are HTTP, not gRPC** as Part 05 states.
