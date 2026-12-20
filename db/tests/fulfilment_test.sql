-- fulfilment invariants (Part 05 §5.14.8). Fixtures run as svc_owner with a tenant context.
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());
INSERT INTO carrier_accounts (tenant_id, id, merchant_id, carrier, mode, credentials_ref, webhook_secret_ref)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000901', '00000000-0000-7000-8000-0000000000a1',
        'sandbox', 'sandbox', 'vault://test/carrier/sandbox', 'vault://test/carrier/sandbox-webhook');
-- Fulfilment order 1: line 1 × 3, line 2 × 1.
INSERT INTO fulfilment_orders (tenant_id, id, merchant_id, order_id, location_id, method)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a01', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-000000000501', '00000000-0000-7000-8000-000000000101', 'ship');
INSERT INTO fulfilment_order_lines (tenant_id, fulfilment_order_id, order_line_no, variant_id, quantity)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a01', 1, '00000000-0000-7000-8000-000000000601', 3),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a01', 2, '00000000-0000-7000-8000-000000000602', 1);

SELECT pg_temp.expect_fail('carrier credentials are a secret-store reference, never the secret',
  $q$INSERT INTO carrier_accounts (tenant_id, merchant_id, carrier, mode, credentials_ref)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'sandbox', 'live', 'sk_live_abc123')$q$);
SELECT pg_temp.expect_fail('OrderPlaced is consumed once per order, location and method',
  $q$INSERT INTO fulfilment_orders (tenant_id, merchant_id, order_id, location_id, method)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
       '00000000-0000-7000-8000-000000000501', '00000000-0000-7000-8000-000000000101', 'ship')$q$);

-- Shipment 1: two of line 1.
BEGIN;
INSERT INTO shipments (tenant_id, id, fulfilment_order_id, carrier_account_id, service)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01',
        '00000000-0000-7000-8000-000000000a01', '00000000-0000-7000-8000-000000000901', 'standard');
INSERT INTO shipment_lines (tenant_id, shipment_id, fulfilment_order_id, order_line_no, quantity)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01',
        '00000000-0000-7000-8000-000000000a01', 1, 2);
COMMIT;
UPDATE fulfilment_orders SET status = 'in_progress' WHERE id = '00000000-0000-7000-8000-000000000a01';

SELECT pg_temp.expect_fail('INV-F-1 parcels cannot hold more of a line than is to be fulfilled',
  $q$WITH s AS (
       INSERT INTO shipments (tenant_id, fulfilment_order_id, carrier_account_id, service)
       VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a01',
         '00000000-0000-7000-8000-000000000901', 'standard') RETURNING id, fulfilment_order_id)
     INSERT INTO shipment_lines (tenant_id, shipment_id, fulfilment_order_id, order_line_no, quantity)
     SELECT '00000000-0000-7000-8000-00000000000a', id, fulfilment_order_id, 1, 2 FROM s$q$);
SELECT pg_temp.expect_fail('INV-F-1 cancelling cannot drop a line below what is already packed',
  $q$UPDATE fulfilment_order_lines SET cancelled_qty = 2
     WHERE fulfilment_order_id = '00000000-0000-7000-8000-000000000a01' AND order_line_no = 1$q$);
SELECT pg_temp.expect_fail('INV-F-2 a parcel ships only after inventory confirmed the ship movement',
  $q$UPDATE shipments SET status = 'shipped', tracking_number = 'SBX0001' WHERE id = '00000000-0000-7000-8000-000000000b01'$q$);
SELECT pg_temp.expect_fail('a shipped parcel has a tracking number',
  $q$UPDATE shipments SET status = 'shipped', inventory_ship_ref = 'shipment:b01' WHERE id = '00000000-0000-7000-8000-000000000b01'$q$);
UPDATE shipments SET status = 'shipped', tracking_number = 'SBX0001', inventory_ship_ref = 'shipment:b01'
 WHERE id = '00000000-0000-7000-8000-000000000b01';
SELECT pg_temp.expect_eq('shipping stamps the time',
  (SELECT count(*) FROM shipments WHERE id = '00000000-0000-7000-8000-000000000b01' AND shipped_at IS NOT NULL), 1);
SELECT pg_temp.expect_fail('a shipped parcel cannot go back to label_created',
  $q$UPDATE shipments SET status = 'label_created' WHERE id = '00000000-0000-7000-8000-000000000b01'$q$);
SELECT pg_temp.expect_fail('the confirmed inventory reference is fixed',
  $q$UPDATE shipments SET inventory_ship_ref = 'shipment:other' WHERE id = '00000000-0000-7000-8000-000000000b01'$q$);
SELECT pg_temp.expect_fail('a fulfilment order is fulfilled only when every line has shipped',
  $q$UPDATE fulfilment_orders SET status = 'fulfilled' WHERE id = '00000000-0000-7000-8000-000000000a01'$q$);
SELECT pg_temp.expect_fail('a fulfilment order with shipped parcels cannot be cancelled',
  $q$UPDATE fulfilment_orders SET status = 'cancelled' WHERE id = '00000000-0000-7000-8000-000000000a01'$q$);

-- Tracking (out of order) and the carrier inbox (INV-F-3)
INSERT INTO tracking_events (tenant_id, shipment_id, carrier_event_id, carrier_status, mapped_status, occurred_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01', 'trk-2', 'DELIVERED', 'delivered', '2026-12-20 10:00+00');
UPDATE shipments SET status = 'delivered' WHERE id = '00000000-0000-7000-8000-000000000b01';
INSERT INTO tracking_events (tenant_id, shipment_id, carrier_event_id, carrier_status, mapped_status, occurred_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01', 'trk-1', 'IN_TRANSIT', 'in_transit', '2026-12-19 18:00+00');
SELECT pg_temp.expect_eq('a late tracking event is kept in the history',
  (SELECT count(*) FROM tracking_events WHERE shipment_id = '00000000-0000-7000-8000-000000000b01'), 2);
SELECT pg_temp.expect_fail('a late tracking event does not move a delivered parcel back',
  $q$UPDATE shipments SET status = 'in_transit' WHERE id = '00000000-0000-7000-8000-000000000b01'$q$);
SELECT pg_temp.expect_fail('tracking events are recorded once',
  $q$INSERT INTO tracking_events (tenant_id, shipment_id, carrier_event_id, carrier_status, occurred_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01', 'trk-1', 'IN_TRANSIT', now())$q$);
INSERT INTO carrier_webhook_inbox (tenant_id, carrier_account_id, carrier_event_id, event_type, signature_verified,
                                   payload_sha256, payload_object_key)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000901', 'wh-1', 'tracking', false,
        sha256('payload'), 's3://inbox/carrier/wh-1.json');
SELECT pg_temp.expect_fail('INV-F-3 carrier webhooks are recorded once',
  $q$INSERT INTO carrier_webhook_inbox (tenant_id, carrier_account_id, carrier_event_id, event_type, signature_verified,
       payload_sha256, payload_object_key)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000901', 'wh-1', 'tracking', true,
       sha256('payload'), 's3://inbox/carrier/wh-1.json')$q$);
SELECT pg_temp.expect_fail('INV-F-3 an unverified carrier webhook is never processed',
  $q$UPDATE carrier_webhook_inbox SET status = 'processed' WHERE carrier_event_id = 'wh-1'$q$);

-- The rest of the order ships; the fulfilment order completes.
BEGIN;
INSERT INTO shipments (tenant_id, id, fulfilment_order_id, carrier_account_id, service)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b02',
        '00000000-0000-7000-8000-000000000a01', '00000000-0000-7000-8000-000000000901', 'standard');
INSERT INTO shipment_lines (tenant_id, shipment_id, fulfilment_order_id, order_line_no, quantity)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b02', '00000000-0000-7000-8000-000000000a01', 1, 1),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b02', '00000000-0000-7000-8000-000000000a01', 2, 1);
COMMIT;
UPDATE shipments SET status = 'shipped', tracking_number = 'SBX0002', inventory_ship_ref = 'shipment:b02'
 WHERE id = '00000000-0000-7000-8000-000000000b02';
UPDATE fulfilment_orders SET status = 'fulfilled' WHERE id = '00000000-0000-7000-8000-000000000a01';
SELECT pg_temp.expect_eq('a fully shipped fulfilment order is fulfilled',
  (SELECT count(*) FROM fulfilment_orders WHERE id = '00000000-0000-7000-8000-000000000a01' AND status = 'fulfilled'), 1);
SELECT pg_temp.expect_fail('tracking numbers are unique per carrier account',
  $q$INSERT INTO shipments (tenant_id, fulfilment_order_id, carrier_account_id, service, tracking_number)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a01',
       '00000000-0000-7000-8000-000000000901', 'standard', 'SBX0002')$q$);

-- Click and collect
INSERT INTO fulfilment_orders (tenant_id, id, merchant_id, order_id, location_id, method)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a02', '00000000-0000-7000-8000-0000000000a1',
        '00000000-0000-7000-8000-000000000502', '00000000-0000-7000-8000-000000000102', 'pickup');
INSERT INTO pickups (tenant_id, id, fulfilment_order_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c11', '00000000-0000-7000-8000-000000000a02');
SELECT pg_temp.expect_fail('a pickup is ready only with a collection code and a deadline',
  $q$UPDATE pickups SET status = 'ready', ready_at = now() WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);
SELECT pg_temp.expect_fail('the collection deadline is after the ready time',
  $q$UPDATE pickups SET status = 'ready', ready_at = now(), collect_by = now() - interval '1 day', code_hash = sha256('482913')
     WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);
UPDATE pickups SET status = 'ready', ready_at = now(), collect_by = now() + interval '3 days', code_hash = sha256('482913')
 WHERE id = '00000000-0000-7000-8000-000000000c11';
SELECT pg_temp.expect_fail('a collection is verified by a member of staff',
  $q$UPDATE pickups SET status = 'collected', collected_at = now(), verified_by = 'code'
     WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);
SELECT pg_temp.expect_fail('a ready pickup does not go back to preparing',
  $q$UPDATE pickups SET status = 'preparing' WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);
SELECT pg_temp.expect_fail('INV-F-2 a pickup is collected only once inventory has shipped its stock',
  $q$UPDATE pickups SET status = 'collected', collected_at = now(), verified_by = 'code',
            verified_by_staff = '00000000-0000-7000-8000-0000000000b1'
      WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);
UPDATE pickups SET status = 'collected', collected_at = now(), verified_by = 'code',
       verified_by_staff = '00000000-0000-7000-8000-0000000000b1', inventory_ship_ref = 'pickup:c11'
 WHERE id = '00000000-0000-7000-8000-000000000c11';
SELECT pg_temp.expect_fail('INV-F-2 a pickup''s inventory reference never changes once set',
  $q$UPDATE pickups SET inventory_ship_ref = 'pickup:other' WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);
SELECT pg_temp.expect_fail('a collected pickup stays collected',
  $q$UPDATE pickups SET status = 'ready', collected_at = NULL, verified_by = NULL, verified_by_staff = NULL
     WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);

-- Application role
SET ROLE app_rw;
SELECT pg_temp.expect_fail('packed lines are never deleted',
  $q$DELETE FROM shipment_lines WHERE true$q$);
SELECT pg_temp.expect_fail('tracking history is never edited',
  $q$UPDATE tracking_events SET carrier_status = 'LOST' WHERE true$q$);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no fulfilment orders, shipments or carrier accounts',
  (SELECT count(*) FROM fulfilment_orders) + (SELECT count(*) FROM shipments) + (SELECT count(*) FROM carrier_accounts), 0);
RESET app.tenant_id;
RESET ROLE;
