-- pricing invariants (Part 05 §5.14.3, money rules M9). Fixtures run as superuser.
-- The tenant context is set because SECURITY DEFINER paths run as svc_owner, which is subject to RLS.
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());

-- ---------------------------------------------------------------------------
-- Price lists: published versions are frozen and never overlap (INV-P-6)
-- ---------------------------------------------------------------------------
INSERT INTO price_lists (tenant_id, id, merchant_id, name, currency, prices_include_tax)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000101',
        '00000000-0000-7000-8000-0000000000a1', 'BDT retail', 'BDT', true);
INSERT INTO price_list_versions (tenant_id, id, price_list_id, valid_during)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000111',
        '00000000-0000-7000-8000-000000000101', tstzrange('2027-01-01', '2027-07-01'));
INSERT INTO prices (tenant_id, version_id, variant_id, amount_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000111',
        '00000000-0000-7000-8000-000000000f11', 150000);

SELECT pg_temp.expect_fail('prices are never negative',
  $q$INSERT INTO prices (tenant_id, version_id, variant_id, amount_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000111',
       '00000000-0000-7000-8000-000000000f12', -1)$q$);

UPDATE price_list_versions SET status = 'published', published_at = now()
  WHERE id = '00000000-0000-7000-8000-000000000111';

SELECT pg_temp.expect_fail('INV-P-6 a price in a published version cannot change',
  $q$UPDATE prices SET amount_minor = 1 WHERE version_id = '00000000-0000-7000-8000-000000000111'$q$);
SELECT pg_temp.expect_fail('INV-P-6 no price can be added to a published version',
  $q$INSERT INTO prices (tenant_id, version_id, variant_id, amount_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000111',
       '00000000-0000-7000-8000-000000000f12', 100)$q$);
SELECT pg_temp.expect_fail('INV-P-6 a published version''s window cannot change',
  $q$UPDATE price_list_versions SET valid_during = tstzrange('2027-01-01', '2028-01-01')
     WHERE id = '00000000-0000-7000-8000-000000000111'$q$);

INSERT INTO price_list_versions (tenant_id, id, price_list_id, valid_during)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000112',
        '00000000-0000-7000-8000-000000000101', tstzrange('2027-06-01', '2027-12-01'));
SELECT pg_temp.expect_fail('two published versions of one list cannot overlap in time',
  $q$UPDATE price_list_versions SET status = 'published', published_at = now()
     WHERE id = '00000000-0000-7000-8000-000000000112'$q$);

UPDATE price_list_versions SET status = 'retired', retired_at = now() WHERE id = '00000000-0000-7000-8000-000000000111';
SELECT pg_temp.expect_eq('a published version can be retired',
  (SELECT count(*) FROM price_list_versions WHERE status = 'retired'), 1);

-- ---------------------------------------------------------------------------
-- Quotes: header equals lines; formulas hold; nothing negative (INV-P-1..3)
-- TV-9.2 inclusive tax: gross 1,000 at 15% -> net 870, tax 130.
-- ---------------------------------------------------------------------------
BEGIN;
INSERT INTO quotes (tenant_id, id, merchant_id, currency, tax_inclusive, inputs, explanation, engine_version, quote_hash,
  subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor, expires_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-0000000000a1',
  'BDT', true, '{"as_of": "2027-01-02T00:00:00Z"}', '[]', 'pricing@0.1.0', sha256('q201'),
  1000, 0, 0, 0, 130, 1000, now() + interval '15 minutes');
INSERT INTO quote_lines (tenant_id, quote_id, line_no, tax_inclusive, variant_id, quantity, unit_price_minor,
  subtotal_minor, line_discount_minor, allocated_discount_minor, tax_class, tax_minor, total_minor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', 1, true,
  '00000000-0000-7000-8000-000000000f11', 1, 1000, 1000, 0, 0, 'standard', 130, 1000);
COMMIT;
SELECT pg_temp.expect_eq('TV-9.2 inclusive quote stored with header matching lines',
  (SELECT total_minor FROM quotes WHERE id = '00000000-0000-7000-8000-000000000201'), 1000);

SELECT pg_temp.expect_fail('quote header must match its lines (deferred)',
  $q$INSERT INTO quotes (tenant_id, merchant_id, currency, tax_inclusive, inputs, explanation, engine_version, quote_hash,
       subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor, expires_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'BDT', false, '{}', '[]',
       'pricing@0.1.0', sha256('lonely'), 500, 0, 0, 0, 0, 500, now() + interval '1 hour')$q$);

SELECT pg_temp.expect_fail('exclusive quote total = subtotal + discount + shipping + tax',
  $q$INSERT INTO quotes (tenant_id, merchant_id, currency, tax_inclusive, inputs, explanation, engine_version, quote_hash,
       subtotal_minor, discount_minor, shipping_minor, shipping_tax_minor, tax_minor, total_minor, expires_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'BDT', false, '{}', '[]',
       'pricing@0.1.0', sha256('bad-total'), 666, 0, 0, 0, 50, 666, now() + interval '1 hour')$q$);

SELECT pg_temp.expect_fail('TV-9.5 a line can never go below zero (INV-P-3)',
  $q$INSERT INTO quote_lines (tenant_id, quote_id, line_no, tax_inclusive, variant_id, quantity, unit_price_minor,
       subtotal_minor, line_discount_minor, allocated_discount_minor, tax_class, tax_minor, total_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', 2, true,
       '00000000-0000-7000-8000-000000000f12', 1, 500, 500, -700, 0, 'standard', 0, -200)$q$);

SELECT pg_temp.expect_fail('line subtotal = unit price x quantity',
  $q$INSERT INTO quote_lines (tenant_id, quote_id, line_no, tax_inclusive, variant_id, quantity, unit_price_minor,
       subtotal_minor, line_discount_minor, allocated_discount_minor, tax_class, tax_minor, total_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', 3, true,
       '00000000-0000-7000-8000-000000000f12', 3, 333, 1000, 0, 0, 'standard', 0, 1000)$q$);

SELECT pg_temp.expect_fail('a line''s tax mode matches its quote',
  $q$INSERT INTO quote_lines (tenant_id, quote_id, line_no, tax_inclusive, variant_id, quantity, unit_price_minor,
       subtotal_minor, line_discount_minor, allocated_discount_minor, tax_class, tax_minor, total_minor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000201', 4, false,
       '00000000-0000-7000-8000-000000000f12', 1, 100, 100, 0, 0, 'standard', 0, 100)$q$);

-- ---------------------------------------------------------------------------
-- Promotions and codes (INV-P-4, INV-P-5)
-- ---------------------------------------------------------------------------
INSERT INTO promotions (tenant_id, id, merchant_id, name, stacking_class, total_usage_limit, per_customer_limit)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301',
        '00000000-0000-7000-8000-0000000000a1', 'Welcome 10%', 'exclusive', 3, 1);
INSERT INTO promotion_codes (tenant_id, id, promotion_id, merchant_id, code, single_use) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000311', '00000000-0000-7000-8000-000000000301',
   '00000000-0000-7000-8000-0000000000a1', 'WELCOME-RINA', true),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000312', '00000000-0000-7000-8000-000000000301',
   '00000000-0000-7000-8000-0000000000a1', 'WELCOME', false);

SELECT pg_temp.expect_fail('codes are unique per merchant, case-insensitive',
  $q$INSERT INTO promotion_codes (tenant_id, promotion_id, merchant_id, code)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301',
       '00000000-0000-7000-8000-0000000000a1', 'welcome')$q$);

SELECT pg_temp.expect_fail('a redemption cannot claim a single-use code is multi-use',
  $q$INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, single_use, checkout_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301',
       '00000000-0000-7000-8000-000000000311', false, '00000000-0000-7000-8000-000000000c99')$q$);

INSERT INTO promotion_redemptions (tenant_id, id, promotion_id, code_id, single_use, checkout_id, customer_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000321', '00000000-0000-7000-8000-000000000301',
        '00000000-0000-7000-8000-000000000311', true, '00000000-0000-7000-8000-000000000c01', '00000000-0000-7000-8000-000000000a11');

SELECT pg_temp.expect_fail('INV-P-4 a single-use code is held once',
  $q$INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, single_use, checkout_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301',
       '00000000-0000-7000-8000-000000000311', true, '00000000-0000-7000-8000-000000000c02')$q$);

SELECT pg_temp.expect_fail('INV-P-5 per-customer limit',
  $q$INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, checkout_id, customer_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301',
       '00000000-0000-7000-8000-000000000312', '00000000-0000-7000-8000-000000000c03', '00000000-0000-7000-8000-000000000a11')$q$);

UPDATE promotion_redemptions SET status = 'released' WHERE id = '00000000-0000-7000-8000-000000000321';
INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, single_use, checkout_id, customer_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301', '00000000-0000-7000-8000-000000000311',
        true, '00000000-0000-7000-8000-000000000c04', '00000000-0000-7000-8000-000000000a11');
SELECT pg_temp.expect_eq('a released reservation frees the code and the usage count',
  (SELECT used_count FROM promotions WHERE id = '00000000-0000-7000-8000-000000000301'), 1);

INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, checkout_id) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301', '00000000-0000-7000-8000-000000000312',
   '00000000-0000-7000-8000-000000000c05'),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301', '00000000-0000-7000-8000-000000000312',
   '00000000-0000-7000-8000-000000000c06');
SELECT pg_temp.expect_fail('INV-P-5 total usage limit',
  $q$INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, checkout_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301',
       '00000000-0000-7000-8000-000000000312', '00000000-0000-7000-8000-000000000c07')$q$);

SELECT pg_temp.expect_fail('a released redemption cannot be revived',
  $q$UPDATE promotion_redemptions SET status = 'reserved' WHERE id = '00000000-0000-7000-8000-000000000321'$q$);

-- ---------------------------------------------------------------------------
-- Stored value (M9.8, INV-P-7): gift card issued 5,000
-- ---------------------------------------------------------------------------
-- code_hmac is computed by the service with a KMS key; the fixture stands in with a fixed 32-byte value.
INSERT INTO stored_value_accounts (tenant_id, id, merchant_id, kind, currency, code_hmac, code_key_ref, code_last4)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401',
        '00000000-0000-7000-8000-0000000000a1', 'gift_card', 'BDT', sha256('fixture-hmac-0001'), 'kms://test/giftcard/v1', '0001');
SELECT pg_temp.expect_fail('a gift card code needs the key that keyed it',
  $q$INSERT INTO stored_value_accounts (tenant_id, merchant_id, kind, currency, code_hmac)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'gift_card', 'BDT',
       sha256('fixture-hmac-0002'))$q$);
INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'issue', 5000, 'purchase', 'ord-gc-1', 'system');
INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'reserve', 3000, 'checkout', 'c01', 'checkout');

SELECT pg_temp.expect_fail('INV-P-7 cannot reserve more than is available',
  $q$INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'reserve', 2001, 'checkout', 'c02', 'checkout')$q$);

SELECT pg_temp.expect_fail('INV-P-7 entries are idempotent by source (a retried issue cannot double the card)',
  $q$INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'issue', 5000, 'purchase', 'ord-gc-1', 'system')$q$);

SELECT pg_temp.expect_fail('entry amounts are positive except adjustments',
  $q$INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'issue', -10, 'support', 't1', 'agent')$q$);

INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'redeem', 3000, 'order', 'o01', 'orders');
SELECT pg_temp.expect_eq('redeem consumes the reservation and the balance (2000 left, 0 reserved)',
  (SELECT balance_minor * 10 + reserved_minor FROM stored_value_accounts WHERE id = '00000000-0000-7000-8000-000000000401'), 20000);
SELECT pg_temp.expect_eq('account balance equals the sum of its entries',
  (SELECT sum(CASE kind WHEN 'issue' THEN amount_minor WHEN 'refund_credit' THEN amount_minor
                        WHEN 'redeem' THEN -amount_minor WHEN 'expire' THEN -amount_minor
                        WHEN 'adjust' THEN amount_minor ELSE 0 END)::bigint
     FROM stored_value_entries WHERE account_id = '00000000-0000-7000-8000-000000000401'), 2000);

SELECT pg_temp.expect_fail('INV-P-7 an adjustment cannot overdraw',
  $q$INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor, note)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'adjust', -2001,
       'support', 't2', 'agent', 'goodwill reversal')$q$);

-- ---------------------------------------------------------------------------
-- Runtime additions (0002): what quotes cite stays put; one store-credit account per customer
-- ---------------------------------------------------------------------------
SELECT pg_temp.expect_fail('INV-P-6 a price list''s currency cannot change',
  $q$UPDATE price_lists SET currency = 'USD' WHERE id = '00000000-0000-7000-8000-000000000101'$q$);
SELECT pg_temp.expect_fail('INV-P-6 a price list cannot switch between tax-inclusive and exclusive prices',
  $q$UPDATE price_lists SET prices_include_tax = false WHERE id = '00000000-0000-7000-8000-000000000101'$q$);
UPDATE price_lists SET name = 'BDT retail (main)', priority = 5 WHERE id = '00000000-0000-7000-8000-000000000101';
SELECT pg_temp.expect_eq('a price list''s name and priority stay editable',
  (SELECT priority FROM price_lists WHERE id = '00000000-0000-7000-8000-000000000101'), 5);
SELECT pg_temp.expect_fail('a code''s text cannot change',
  $q$UPDATE promotion_codes SET code = 'WELCOME-RINA2' WHERE id = '00000000-0000-7000-8000-000000000311'$q$);
SELECT pg_temp.expect_eq('a code is looked up by its lowercase key',
  (SELECT count(*) FROM promotion_codes WHERE code_key = 'welcome-rina'), 1);
SELECT pg_temp.expect_fail('a code cannot stop being single-use',
  $q$UPDATE promotion_codes SET single_use = false WHERE id = '00000000-0000-7000-8000-000000000311'$q$);

-- A BEFORE trigger runs before the unique check, so ON CONFLICT DO NOTHING used to keep the
-- trigger's effect while skipping the row. Replays must now fail, leaving balances and counts alone.
SELECT pg_temp.expect_fail('a replayed credit cannot slip past the trigger with ON CONFLICT DO NOTHING',
  $q$INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'issue', 5000, 'purchase', 'ord-gc-1', 'system')
     ON CONFLICT DO NOTHING$q$);
SELECT pg_temp.expect_eq('the refused replay left the balance alone',
  (SELECT balance_minor FROM stored_value_accounts WHERE id = '00000000-0000-7000-8000-000000000401'), 2000);
SELECT pg_temp.expect_fail('a replayed reservation cannot slip past the usage count with ON CONFLICT DO NOTHING',
  $q$INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, checkout_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301',
       '00000000-0000-7000-8000-000000000312', '00000000-0000-7000-8000-000000000c05')
     ON CONFLICT DO NOTHING$q$);
SELECT pg_temp.expect_eq('the refused replay left the usage count alone',
  (SELECT used_count FROM promotions WHERE id = '00000000-0000-7000-8000-000000000301'), 3);

-- A checkout that dropped a promotion (the cart fell below a threshold) can take it again.
UPDATE promotion_redemptions SET status = 'released'
 WHERE checkout_id = '00000000-0000-7000-8000-000000000c05' AND promotion_id = '00000000-0000-7000-8000-000000000301';
INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, checkout_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301', '00000000-0000-7000-8000-000000000312',
        '00000000-0000-7000-8000-000000000c05');
SELECT pg_temp.expect_eq('a checkout takes a released promotion again, counted once',
  (SELECT used_count FROM promotions WHERE id = '00000000-0000-7000-8000-000000000301'), 3);
SELECT pg_temp.expect_fail('but holds it at most once at a time',
  $q$INSERT INTO promotion_redemptions (tenant_id, promotion_id, code_id, checkout_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000301',
       '00000000-0000-7000-8000-000000000312', '00000000-0000-7000-8000-000000000c05')$q$);

INSERT INTO tax_regions (tenant_id, id, merchant_id, country, rounding_level)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a21',
        '00000000-0000-7000-8000-0000000000a1', 'NP', 'line');
INSERT INTO tax_rule_versions (tenant_id, id, tax_region_id, valid_during, source_note)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a22',
        '00000000-0000-7000-8000-000000000a21', tstzrange('2027-01-01', NULL), 'merchant-supplied fixture');
INSERT INTO tax_rates (tenant_id, version_id, tax_class, rate, applies_to_shipping)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a22', 'standard', 0.13, true);
SELECT pg_temp.expect_fail('a tax rule version taxes shipping at one rate at most',
  $q$INSERT INTO tax_rates (tenant_id, version_id, tax_class, rate, applies_to_shipping)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a22', 'reduced', 0.05, true)$q$);
SELECT pg_temp.expect_fail('a tax region cannot move to another country',
  $q$UPDATE tax_regions SET country = 'IN' WHERE id = '00000000-0000-7000-8000-000000000a21'$q$);
UPDATE tax_regions SET rounding_level = 'order' WHERE id = '00000000-0000-7000-8000-000000000a21';

INSERT INTO stored_value_accounts (tenant_id, id, merchant_id, kind, currency, customer_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a31',
        '00000000-0000-7000-8000-0000000000a1', 'store_credit', 'BDT', '00000000-0000-7000-8000-000000000c31');
SELECT pg_temp.expect_fail('one store-credit account per customer and currency',
  $q$INSERT INTO stored_value_accounts (tenant_id, merchant_id, kind, currency, customer_id)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'store_credit', 'BDT',
       '00000000-0000-7000-8000-000000000c31')$q$);
INSERT INTO stored_value_accounts (tenant_id, merchant_id, kind, currency, customer_id)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'store_credit', 'USD',
        '00000000-0000-7000-8000-000000000c31');
SELECT pg_temp.expect_eq('the same customer may hold credit in another currency',
  (SELECT count(*) FROM stored_value_accounts WHERE customer_id = '00000000-0000-7000-8000-000000000c31'), 2);

INSERT INTO catalog_products (tenant_id, id, merchant_id, status, version)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a41',
        '00000000-0000-7000-8000-0000000000a1', 'published', 3),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000a42',
        '00000000-0000-7000-8000-0000000000a1', 'draft', 1);
INSERT INTO catalog_variants (tenant_id, id, product_id, merchant_id, sku, tax_class, weight_grams, status)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f11',
        '00000000-0000-7000-8000-000000000a41', '00000000-0000-7000-8000-0000000000a1', 'LS-1', 'standard', 300, 'active');
SELECT pg_temp.expect_fail('a replicated variant never moves to another product',
  $q$UPDATE catalog_variants SET product_id = '00000000-0000-7000-8000-000000000a42'
     WHERE id = '00000000-0000-7000-8000-000000000f11'$q$);
SELECT pg_temp.expect_fail('a replicated variant cannot name a tax class the catalog would refuse',
  $q$UPDATE catalog_variants SET tax_class = 'Standard Rate' WHERE id = '00000000-0000-7000-8000-000000000f11'$q$);

-- ---------------------------------------------------------------------------
-- Application role
-- ---------------------------------------------------------------------------
SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_fail('quotes are immutable for the app role (INV-P-1)',
  $q$UPDATE quotes SET total_minor = 1 WHERE true$q$);
SELECT pg_temp.expect_fail('stored-value balances move only through entries',
  $q$UPDATE stored_value_accounts SET balance_minor = 999999 WHERE true$q$);
SELECT pg_temp.expect_fail('promotion usage moves only through redemptions',
  $q$UPDATE promotions SET used_count = 0 WHERE true$q$);
INSERT INTO stored_value_entries (tenant_id, account_id, kind, amount_minor, source_kind, source_id, actor)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000401', 'reserve', 500, 'checkout', 'c08', 'checkout');
SELECT pg_temp.expect_eq('the app role reserves through the ledger',
  (SELECT reserved_minor FROM stored_value_accounts WHERE id = '00000000-0000-7000-8000-000000000401'), 500);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no prices, quotes or gift cards',
  (SELECT count(*) FROM prices) + (SELECT count(*) FROM quotes) + (SELECT count(*) FROM stored_value_accounts), 0);
SELECT pg_temp.expect_eq('tenant B sees no replicated catalog rows',
  (SELECT count(*) FROM catalog_products) + (SELECT count(*) FROM catalog_variants), 0);
RESET app.tenant_id;
RESET ROLE;
