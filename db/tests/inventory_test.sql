-- inventory invariants (Part 05 §5.14.4). Fixtures run as superuser.
-- The tenant context is set because SECURITY DEFINER paths run as svc_owner, which is subject to RLS.
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT ensure_monthly_partitions('stock_movements', 'timestamptz', date_trunc('month', now())::date, 2);
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());
INSERT INTO stock_locations (tenant_id, id, merchant_id, code, name, kind, country)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000101',
        '00000000-0000-7000-8000-0000000000a1', 'DHK-1', 'Dhaka warehouse', 'warehouse', 'BD');
-- Two stock items; item ...201 sorts before ...202 (lock order).
INSERT INTO stock_items (tenant_id, id, merchant_id, variant_id, location_id) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-0000000000a1',
   '00000000-0000-7000-8000-000000000f11', '00000000-0000-7000-8000-000000000101'),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000202', '00000000-0000-7000-8000-0000000000a1',
   '00000000-0000-7000-8000-000000000f12', '00000000-0000-7000-8000-000000000101');
INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reference, actor) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', 'receive', 5, 'PO-1', 'kamal'),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000202', 'receive', 2, 'PO-1', 'kamal');

SELECT pg_temp.expect_eq('receiving raises on_hand through the ledger',
  (SELECT on_hand FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000201'), 5);

-- Checkout c01 reserves 3 of item 201 and 2 of item 202 (lines given out of lock order on purpose).
SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'checkout:00000000-0000-7000-8000-000000000c01',
  '[{"stock_item_id": "00000000-0000-7000-8000-000000000202", "quantity": 2},
    {"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 3}]', now() + interval '15 minutes', 'checkout');
SELECT pg_temp.expect_eq('reservation raises reserved on both items',
  (SELECT sum(reserved)::bigint FROM stock_items), 5);

SELECT pg_temp.expect_eq('INV-STK-3 re-reserving the same owner is a no-op returning the same reservation',
  (SELECT count(*) FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c01'
     AND id = inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       'checkout:00000000-0000-7000-8000-000000000c01',
       '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 3}]', now() + interval '15 minutes', 'checkout')), 1);
SELECT pg_temp.expect_eq('the retry reserved nothing more', (SELECT sum(reserved)::bigint FROM stock_items), 5);

SELECT pg_temp.expect_fail('INV-STK-1 no oversell (item 201 has 2 left)',
  $q$SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       'checkout:00000000-0000-7000-8000-000000000c02',
       '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 3}]', now() + interval '15 minutes', 'checkout')$q$);

SELECT pg_temp.expect_fail('all or nothing: one short line rejects the whole reservation',
  $q$SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       'checkout:00000000-0000-7000-8000-000000000c03',
       '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 1},
         {"stock_item_id": "00000000-0000-7000-8000-000000000202", "quantity": 1}]', now() + interval '15 minutes', 'checkout')$q$);
SELECT pg_temp.expect_eq('the failed reservation left no trace',
  (SELECT count(*) FROM reservations WHERE owner LIKE 'checkout:%c03'), 0);

SELECT pg_temp.expect_fail('a checkout hold must expire',
  $q$SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       'checkout:00000000-0000-7000-8000-000000000c04',
       '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 1}]', NULL, 'checkout')$q$);

SELECT pg_temp.expect_fail('stock cannot be shipped while only held',
  $q$SELECT inventory_ship('00000000-0000-7000-8000-00000000000a',
       (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c01'),
       '00000000-0000-7000-8000-000000000201', 1, 'SHP-1', 'fulfilment')$q$);

-- Release returns exactly the quantities (INV-STK-4), once.
SELECT inventory_release('00000000-0000-7000-8000-00000000000a',
  (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c01'), 'expired', 'sweeper');
SELECT inventory_release('00000000-0000-7000-8000-00000000000a',
  (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c01'), 'released', 'checkout');
SELECT pg_temp.expect_eq('INV-STK-4 expiry returns exactly the reserved quantities, once',
  (SELECT sum(reserved)::bigint FROM stock_items), 0);

-- Order path: reserve, confirm at placement, ship in two parts.
SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'checkout:00000000-0000-7000-8000-000000000c05',
  '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 4}]', now() + interval '15 minutes', 'checkout');
SELECT inventory_confirm('00000000-0000-7000-8000-00000000000a',
  (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c05'), '00000000-0000-7000-8000-000000000d05');
SELECT pg_temp.expect_eq('a confirmed reservation is not released by the expiry sweeper',
  (SELECT inventory_release('00000000-0000-7000-8000-00000000000a',
     (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c05'), 'expired', 'sweeper')::int), 0);
SELECT inventory_ship('00000000-0000-7000-8000-00000000000a',
  (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c05'),
  '00000000-0000-7000-8000-000000000201', 1, 'SHP-1', 'fulfilment');
SELECT inventory_ship('00000000-0000-7000-8000-00000000000a',
  (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c05'),
  '00000000-0000-7000-8000-000000000201', 1, 'SHP-1', 'fulfilment');          -- retry of the same shipment
SELECT pg_temp.expect_eq('a shipment applies once (on_hand 5-1, reserved 4-1)',
  (SELECT on_hand * 10 + reserved FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000201'), 43);
SELECT pg_temp.expect_fail('cannot ship more than was reserved',
  $q$SELECT inventory_ship('00000000-0000-7000-8000-00000000000a',
       (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c05'),
       '00000000-0000-7000-8000-000000000201', 4, 'SHP-2', 'fulfilment')$q$);
SELECT inventory_ship('00000000-0000-7000-8000-00000000000a',
  (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c05'),
  '00000000-0000-7000-8000-000000000201', 3, 'SHP-2', 'fulfilment');
SELECT pg_temp.expect_eq('shipping every line fulfils the reservation',
  (SELECT count(*) FROM reservations WHERE status = 'fulfilled'), 1);

SELECT pg_temp.expect_fail('an adjustment cannot remove stock that is not there',
  $q$INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reason, actor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', 'adjust', -2, 'count fix', 'kamal')$q$);
SELECT pg_temp.expect_fail('an adjustment needs a reason',
  $q$INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, actor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', 'adjust', -1, 'kamal')$q$);

SELECT pg_temp.expect_eq('INV-STK-2 on_hand equals the sum of ledger deltas for every item',
  (SELECT count(*) FROM stock_items i
    WHERE i.on_hand <> (SELECT coalesce(sum(delta_on_hand), 0) FROM stock_movements m WHERE m.stock_item_id = i.id)
       OR i.reserved <> (SELECT coalesce(sum(delta_reserved), 0) FROM stock_movements m WHERE m.stock_item_id = i.id)), 0);

-- Backorder: item 202 allows 3 on backorder, so 2 on hand + 3 = 5 can be reserved.
UPDATE stock_items SET backorder_limit = 3 WHERE id = '00000000-0000-7000-8000-000000000202';
SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'order:00000000-0000-7000-8000-000000000d06',
  '[{"stock_item_id": "00000000-0000-7000-8000-000000000202", "quantity": 5}]', NULL, 'orders');
SELECT pg_temp.expect_eq('backorder limit extends what can be reserved',
  (SELECT reserved FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000202'), 5);
SELECT pg_temp.expect_fail('lowering the backorder limit below what is reserved is rejected',
  $q$UPDATE stock_items SET backorder_limit = 0 WHERE id = '00000000-0000-7000-8000-000000000202'$q$);

-- Application role
SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_fail('INV-STK-2 the app role cannot set quantities directly',
  $q$UPDATE stock_items SET on_hand = 100 WHERE true$q$);
SELECT pg_temp.expect_fail('the app role cannot write a release movement directly',
  $q$INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reservation_id, actor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000202', 'release', 5,
       (SELECT id FROM reservations WHERE owner = 'order:00000000-0000-7000-8000-000000000d06'), 'x')$q$);
SELECT pg_temp.expect_fail('the app role cannot edit reservations directly',
  $q$UPDATE reservations SET status = 'released' WHERE true$q$);
SELECT pg_temp.expect_fail('movements are append-only for the app role',
  $q$DELETE FROM stock_movements WHERE true$q$);
INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reference, actor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', 'receive', 10, 'PO-2', 'kamal');
SELECT pg_temp.expect_eq('the app role receives stock through the ledger',
  (SELECT on_hand FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000201'), 11);
SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'checkout:00000000-0000-7000-8000-000000000c09',
  '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 1}]', now() + interval '15 minutes', 'checkout');
SELECT pg_temp.expect_eq('the app role reserves through the function',
  (SELECT reserved FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000201'), 1);
SELECT pg_temp.expect_fail('a reservation function refuses another tenant''s ID (RLS applies inside SECURITY DEFINER)',
  $q$SELECT inventory_reserve('00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000000a1',
       'checkout:00000000-0000-7000-8000-000000000c10',
       '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 1}]', now() + interval '15 minutes', 'x')$q$);
SELECT pg_temp.expect_eq('release of an invisible reservation changes nothing',
  (SELECT inventory_release('00000000-0000-7000-8000-00000000000b',
     (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c09'), 'released', 'x')::int), 0);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
-- Cancelling an order (S5) gives back its confirmed stock: c11 confirms 2 for order d11, then the order is cancelled.
SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'checkout:00000000-0000-7000-8000-000000000c11',
  '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 2}]', now() + interval '15 minutes', 'checkout');
SELECT inventory_confirm('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c11'), '00000000-0000-7000-8000-000000000d11');
SELECT pg_temp.expect_fail('a cancellation names the order the stock was confirmed for',
  $q$SELECT inventory_cancel('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c11'), '00000000-0000-7000-8000-000000000d99', 'orders')$q$);
SELECT pg_temp.expect_eq('S5 cancelling an order releases its confirmed stock',
  (SELECT inventory_cancel('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c11'), '00000000-0000-7000-8000-000000000d11', 'orders')::int), 1);
SELECT pg_temp.expect_eq('S5 cancelling an order releases its confirmed stock: reserved back to the other hold only',
  (SELECT reserved FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000201'), 1);
SELECT pg_temp.expect_eq('cancelling twice releases the stock once',
  (SELECT inventory_cancel('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c11'), '00000000-0000-7000-8000-000000000d11', 'orders')::int), 0);
SELECT pg_temp.expect_eq('cancelling twice releases the stock once: reserved back to the other hold only',
  (SELECT reserved FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000201'), 1);
-- c12 confirms 2 for order d12 and one unit ships before the cancellation arrives.
SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'checkout:00000000-0000-7000-8000-000000000c12',
  '[{"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 2}]', now() + interval '15 minutes', 'checkout');
SELECT inventory_confirm('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c12'), '00000000-0000-7000-8000-000000000d12');
SELECT inventory_ship('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c12'), '00000000-0000-7000-8000-000000000201', 1, 'SHP-12', 'fulfilment');
SELECT pg_temp.expect_fail('INV-O-4 a cancellation is refused once any of the stock has shipped',
  $q$SELECT inventory_cancel('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c12'), '00000000-0000-7000-8000-000000000d12', 'orders')$q$);
SELECT pg_temp.expect_fail('a held checkout reservation is released, not cancelled',
  $q$SELECT inventory_cancel('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c09'),
       NULL, 'orders')$q$);
SELECT pg_temp.expect_fail('a reservation that expired before it was ever confirmed cannot be cancelled',
  $q$SELECT inventory_cancel('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c01'),
       '00000000-0000-7000-8000-000000000d11', 'orders')$q$);
SELECT pg_temp.expect_fail('INV-O-4 a fully shipped order''s stock cannot be cancelled',
  $q$SELECT inventory_cancel('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c05'),
       '00000000-0000-7000-8000-000000000d05', 'orders')$q$);
-- c13 confirms one unit of each item for order d13; cancelling gives back every line.
INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reference, actor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000202', 'receive', 2, 'PO-3', 'kamal');
SELECT inventory_confirm('00000000-0000-7000-8000-00000000000a', inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'checkout:00000000-0000-7000-8000-000000000c13',
  '[{"stock_item_id": "00000000-0000-7000-8000-000000000202", "quantity": 1},
    {"stock_item_id": "00000000-0000-7000-8000-000000000201", "quantity": 1}]', now() + interval '15 minutes', 'checkout'),
  '00000000-0000-7000-8000-000000000d13');
SELECT inventory_cancel('00000000-0000-7000-8000-00000000000a', (SELECT id FROM reservations WHERE owner = 'checkout:00000000-0000-7000-8000-000000000c13'),
  '00000000-0000-7000-8000-000000000d13', 'orders');
SELECT pg_temp.expect_eq('cancelling a two-line order releases every line (reserved 2 and 5 again)',
  (SELECT sum(reserved * CASE id WHEN '00000000-0000-7000-8000-000000000201' THEN 10 ELSE 1 END)::bigint FROM stock_items), 25);
SELECT pg_temp.expect_eq('one release movement per line, naming the order',
  (SELECT count(*) FROM stock_movements WHERE kind = 'release' AND reference = 'order:00000000-0000-7000-8000-000000000d13'), 2);
RESET ROLE;
-- A per-service login role that is a member of app_rw is guarded exactly like app_rw.
CREATE ROLE inventory_svc_login NOLOGIN IN ROLE app_rw;
SET ROLE inventory_svc_login;
SELECT pg_temp.expect_fail('a member of app_rw cannot set quantities directly either',
  $q$UPDATE stock_items SET on_hand = 100 WHERE true$q$);
SELECT pg_temp.expect_fail('a member of app_rw cannot write a release movement either',
  $q$INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reservation_id, actor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000202', 'release', 5,
       (SELECT id FROM reservations WHERE owner = 'order:00000000-0000-7000-8000-000000000d06'), 'x')$q$);
RESET ROLE;
SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no stock, reservations or movements',
  (SELECT count(*) FROM stock_items) + (SELECT count(*) FROM reservations) + (SELECT count(*) FROM stock_movements), 0);
RESET app.tenant_id;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Runtime additions (0002).
-- ---------------------------------------------------------------------------
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e2', now());
INSERT INTO stock_locations (tenant_id, id, merchant_id, code, name, kind, country)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000102',
        '00000000-0000-7000-8000-0000000000a2', 'CTG-1', 'Chattogram warehouse', 'warehouse', 'BD');
INSERT INTO stock_items (tenant_id, id, merchant_id, variant_id, location_id) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000203', '00000000-0000-7000-8000-0000000000a2',
   '00000000-0000-7000-8000-000000000f13', '00000000-0000-7000-8000-000000000102');
INSERT INTO stock_movements (tenant_id, stock_item_id, kind, quantity, reference, actor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000203', 'receive', 4, 'PO-9', 'kamal');

SELECT pg_temp.expect_fail('a stock item cannot sit at another merchant''s location',
  $q$INSERT INTO stock_items (tenant_id, merchant_id, variant_id, location_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
             '00000000-0000-7000-8000-000000000f14', '00000000-0000-7000-8000-000000000102')$q$);
SELECT pg_temp.expect_fail('a location''s merchant never changes',
  $q$UPDATE stock_locations SET merchant_id = '00000000-0000-7000-8000-0000000000a1'
      WHERE id = '00000000-0000-7000-8000-000000000102'$q$);
SELECT pg_temp.expect_fail('a reservation cannot hold another merchant''s stock',
  $q$SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       'checkout:00000000-0000-7000-8000-000000000c21',
       '[{"stock_item_id": "00000000-0000-7000-8000-000000000203", "quantity": 1}]', now() + interval '15 minutes', 'checkout')$q$);
SELECT pg_temp.expect_eq('the refused cross-merchant reservation left no hold and no trace',
  (SELECT reserved FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000203')
  + (SELECT count(*) FROM reservations WHERE owner LIKE 'checkout:%c21'), 0);
SELECT inventory_reserve('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2',
  'checkout:00000000-0000-7000-8000-000000000c22',
  '[{"stock_item_id": "00000000-0000-7000-8000-000000000203", "quantity": 1}]', now() - interval '1 minute', 'checkout');
SELECT pg_temp.expect_eq('the merchant''s own checkout can still reserve it',
  (SELECT reserved FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000203'), 1);

RESET app.tenant_id;
SET ROLE svc_maintenance;
SELECT pg_temp.expect_eq('the sweeper sees held reservations past expiry across tenants',
  (SELECT count(*) FROM reservations WHERE status = 'held' AND expires_at <= now()
     AND tenant_id = '00000000-0000-7000-8000-00000000000a'), 1);
SELECT pg_temp.expect_fail('the sweeper cannot read a reservation''s owner or lines',
  $q$SELECT owner FROM reservations LIMIT 1$q$);
SELECT pg_temp.expect_fail('the sweeper cannot expire a reservation itself',
  $q$UPDATE reservations SET status = 'expired' WHERE true$q$);
RESET ROLE;

-- The migration already created them: drop the furthest (empty) one so the call has to create it.
DO $$ BEGIN
  EXECUTE format('DROP TABLE stock_movements_p%s', to_char(now() AT TIME ZONE 'UTC' + interval '2 months', 'YYYYMM'));
END $$;
SET ROLE app_rw;
SELECT pg_temp.expect_eq('the app role creates the missing movement partition', ensure_stock_movement_partitions(), 1);
SELECT pg_temp.expect_eq('and it is attached as next-but-one month''s partition',
  (SELECT count(*) FROM pg_inherits WHERE inhparent = 'stock_movements'::regclass AND inhrelid::regclass::text
       = 'stock_movements_p' || to_char(now() AT TIME ZONE 'UTC' + interval '2 months', 'YYYYMM')), 1);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_eq('movements move the ledger version, never the settings version',
  (SELECT (version > 1 AND settings_version = 1)::int FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000203'), 1);
UPDATE stock_items SET backorder_limit = 1, settings_version = settings_version + 1
 WHERE id = '00000000-0000-7000-8000-000000000203';
SELECT pg_temp.expect_eq('the app role can move the settings version with a settings change',
  (SELECT settings_version FROM stock_items WHERE id = '00000000-0000-7000-8000-000000000203'), 2);
SELECT pg_temp.expect_fail('the app role cannot write the catalog replica for another tenant',
  $q$INSERT INTO catalog_products (tenant_id, id, merchant_id, status, version)
     VALUES ('00000000-0000-7000-8000-00000000000b', uuidv7(), '00000000-0000-7000-8000-0000000000a1', 'published', 1)$q$);
INSERT INTO catalog_products (tenant_id, id, merchant_id, status, version)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000e01', '00000000-0000-7000-8000-0000000000a1', 'published', 1);
INSERT INTO catalog_variants (tenant_id, id, product_id, merchant_id, sku, status)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f11', '00000000-0000-7000-8000-000000000e01',
        '00000000-0000-7000-8000-0000000000a1', 'TEE-S', 'active');
SELECT pg_temp.expect_fail('a replicated variant never changes merchant',
  $q$UPDATE catalog_variants SET merchant_id = '00000000-0000-7000-8000-0000000000a2'
      WHERE id = '00000000-0000-7000-8000-000000000f11'$q$);
RESET app.tenant_id;
RESET ROLE;
