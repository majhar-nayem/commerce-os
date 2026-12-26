-- catalog invariants (Part 05 §5.14.2). Fixtures run as superuser.
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e1', now());
INSERT INTO replica_merchants VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2',
  'Asia/Dhaka', 'BDT', 0, 0, 'active', 1, '00000000-0000-7000-8000-0000000000e3', now());

-- A product and its first variant, created and published in one transaction (INV-CAT-3 is deferred).
BEGIN;
INSERT INTO products (tenant_id, id, merchant_id, handle, title, status)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', '00000000-0000-7000-8000-0000000000a1',
        'linen-shirt', 'Linen shirt', 'published');
INSERT INTO product_options (tenant_id, product_id, position, name) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', 1, 'Colour'),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', 2, 'Size');
INSERT INTO variants (tenant_id, id, product_id, merchant_id, sku, option_values)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f11', '00000000-0000-7000-8000-000000000f01',
        '00000000-0000-7000-8000-0000000000a1', 'LS-RED-M', ARRAY['Red', 'M']);
COMMIT;
SELECT pg_temp.expect_eq('product and first variant published together', (SELECT count(*) FROM products WHERE status = 'published'), 1);

SELECT pg_temp.expect_fail('INV-CAT-3 cannot publish a product without an active variant',
  $q$INSERT INTO products (tenant_id, merchant_id, handle, title, status)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'empty', 'Empty', 'published')$q$);

SELECT pg_temp.expect_fail('INV-CAT-3 cannot archive the last active variant of a published product',
  $q$UPDATE variants SET status = 'archived' WHERE id = '00000000-0000-7000-8000-000000000f11'$q$);

SELECT pg_temp.expect_fail('INV-CAT-1 SKU unique per merchant, case-insensitive',
  $q$INSERT INTO variants (tenant_id, product_id, merchant_id, sku, option_values)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01',
       '00000000-0000-7000-8000-0000000000a1', 'ls-red-m', ARRAY['Red', 'L'])$q$);

SELECT pg_temp.expect_fail('INV-CAT-2 an option combination occurs once per product',
  $q$INSERT INTO variants (tenant_id, product_id, merchant_id, sku, option_values)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01',
       '00000000-0000-7000-8000-0000000000a1', 'LS-RED-M-2', ARRAY['Red', 'M'])$q$);

SELECT pg_temp.expect_fail('option values cannot contain the key separator',
  $q$INSERT INTO variants (tenant_id, product_id, merchant_id, sku, option_values)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01',
       '00000000-0000-7000-8000-0000000000a1', 'LS-X', ARRAY[E'Red\x1fM', 'S'])$q$);

SELECT pg_temp.expect_fail('a variant belongs to its product''s merchant',
  $q$INSERT INTO variants (tenant_id, product_id, merchant_id, sku, option_values)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01',
       '00000000-0000-7000-8000-0000000000a2', 'OTHER-1', ARRAY['Blue', 'S'])$q$);

SELECT pg_temp.expect_fail('a variant cannot move to another product',
  $q$UPDATE variants SET product_id = '00000000-0000-7000-8000-000000000f02' WHERE id = '00000000-0000-7000-8000-000000000f11'$q$);

INSERT INTO variants (tenant_id, product_id, merchant_id, sku, option_values)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01',
        '00000000-0000-7000-8000-0000000000a1', 'LS-RED-L', ARRAY['Red', 'L']);
UPDATE variants SET status = 'archived' WHERE id = '00000000-0000-7000-8000-000000000f11';
SELECT pg_temp.expect_eq('archiving is allowed while another variant stays active',
  (SELECT count(*) FROM variants WHERE status = 'active'), 1);

-- Categories: ltree paths with parents.
INSERT INTO categories (tenant_id, merchant_id, path, name) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'clothing', 'Clothing'),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'clothing.shirts', 'Shirts'),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'clothing.shirts.linen', 'Linen');
SELECT pg_temp.expect_fail('a category needs its parent',
  $q$INSERT INTO categories (tenant_id, merchant_id, path, name)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'home.kitchen', 'Kitchen')$q$);
SELECT pg_temp.expect_eq('subtree query finds every descendant',
  (SELECT count(*) FROM categories WHERE path <@ 'clothing'), 3);

-- 0002: rules the API relies on.
SELECT pg_temp.expect_fail('a variant has one value per product option',
  $q$INSERT INTO variants (tenant_id, product_id, merchant_id, sku, option_values)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01',
       '00000000-0000-7000-8000-0000000000a1', 'LS-RED', ARRAY['Red'])$q$);
SELECT pg_temp.expect_fail('options are fixed once the product has a variant',
  $q$INSERT INTO product_options (tenant_id, product_id, position, name)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', 3, 'Fit')$q$);
SELECT pg_temp.expect_fail('an option cannot be renamed under existing variants',
  $q$UPDATE product_options SET name = 'Color' WHERE product_id = '00000000-0000-7000-8000-000000000f01' AND position = 1$q$);
INSERT INTO products (tenant_id, id, merchant_id, handle, title)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f03', '00000000-0000-7000-8000-0000000000a1',
        'tote', 'Tote'),
       ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f04', '00000000-0000-7000-8000-0000000000a2',
        'mug', 'Mug');
INSERT INTO categories (tenant_id, merchant_id, path, name) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a2', 'kitchen', 'Kitchen');
SELECT pg_temp.expect_fail('a product''s category belongs to its merchant',
  $q$INSERT INTO product_categories (tenant_id, product_id, category_id)
     SELECT '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f04', id
       FROM categories WHERE path = 'clothing'$q$);
INSERT INTO product_categories (tenant_id, product_id, category_id)
SELECT '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f04', id FROM categories WHERE path = 'kitchen';
SELECT pg_temp.expect_fail('media of a variant belongs to that variant''s product',
  $q$INSERT INTO media (tenant_id, product_id, variant_id, object_key, content_type, position)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f03',
       '00000000-0000-7000-8000-000000000f11', 'm/1.jpg', 'image/jpeg', 1)$q$);
SELECT pg_temp.expect_fail('a category with children cannot be deleted',
  $q$DELETE FROM categories WHERE path = 'clothing.shirts'$q$);
DELETE FROM categories WHERE path = 'clothing.shirts.linen';
SELECT pg_temp.expect_eq('a leaf category can be deleted', (SELECT count(*) FROM categories WHERE path <@ 'clothing'), 2);
SELECT pg_temp.expect_fail('a product''s merchant never changes',
  $q$UPDATE products SET merchant_id = '00000000-0000-7000-8000-0000000000a1'
      WHERE id = '00000000-0000-7000-8000-000000000f04'$q$);
SELECT pg_temp.expect_fail('a category''s merchant never changes',
  $q$UPDATE categories SET merchant_id = '00000000-0000-7000-8000-0000000000a1' WHERE path = 'kitchen'$q$);
SELECT pg_temp.expect_eq('the storefront handle key is the lower-cased handle',
  (SELECT count(*) FROM products WHERE id = '00000000-0000-7000-8000-000000000f04' AND handle_key = 'mug'), 1);
SET ROLE svc_maintenance;
SELECT pg_temp.expect_eq('the scheduler reads the scheduling columns across tenants',
  (SELECT count(*) FROM products WHERE status IN ('draft', 'published')), 3);
SELECT pg_temp.expect_eq('the scheduler joins due products to their merchant',
  (SELECT count(*) FROM products p JOIN replica_merchants r ON r.tenant_id = p.tenant_id AND r.id = p.merchant_id), 3);
SELECT pg_temp.expect_fail('the scheduler reads nothing else', $q$SELECT title FROM products$q$);
RESET ROLE;

-- What the search index shows of pricing and inventory (0003).
SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
INSERT INTO replica_price_list_versions (tenant_id, id, price_list_id, merchant_id, currency, priority, valid_from) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01', '00000000-0000-7000-8000-000000000b00', '00000000-0000-7000-8000-0000000000a1', 'BDT', 0, now());
INSERT INTO replica_prices VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01', '00000000-0000-7000-8000-000000000f11', 900);
INSERT INTO replica_stock_levels VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b02', '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-000000000f11', 3, 1);
INSERT INTO product_fact_versions VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000f01', 1);
SELECT pg_temp.expect_fail('a price is not negative',
  $q$INSERT INTO replica_prices VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000b01', '00000000-0000-7000-8000-000000000f12', -1)$q$);
SELECT pg_temp.expect_fail('a fact cannot be written for another tenant',
  $q$INSERT INTO replica_stock_levels VALUES ('00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000b03', '00000000-0000-7000-8000-0000000000a1',
     '00000000-0000-7000-8000-000000000f11', 3, 1)$q$);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no prices or stock', (SELECT count(*) FROM replica_price_list_versions) + (SELECT count(*) FROM replica_prices)
  + (SELECT count(*) FROM replica_stock_levels) + (SELECT count(*) FROM product_fact_versions), 0);
RESET app.tenant_id;
SET ROLE svc_maintenance;
SELECT pg_temp.expect_eq('the clock finds started windows across tenants',
  (SELECT count(*) FROM replica_price_list_versions WHERE NOT superseded AND NOT in_force AND valid_from <= now()), 1);
SELECT pg_temp.expect_fail('the clock reads no prices', $q$SELECT amount_minor FROM replica_prices$q$);
SELECT pg_temp.expect_fail('nor whose list it is', $q$SELECT merchant_id FROM replica_price_list_versions$q$);
RESET ROLE;

SELECT pg_temp.expect_fail('import must account for every row',
  $q$INSERT INTO import_jobs (tenant_id, merchant_id, file_sha256, mapping, status, rows_total, rows_created, requested_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', sha256('f'), '{}',
       'completed', 10, 9, 'user:kamal')$q$);

SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_fail('INV-CAT-4 variants are never deleted by the app role',
  $q$DELETE FROM variants WHERE true$q$);
SELECT pg_temp.expect_eq('tenant A sees its catalogue', (SELECT count(*) FROM variants), 2);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no products or categories',
  (SELECT count(*) FROM products) + (SELECT count(*) FROM categories), 0);
RESET app.tenant_id;
RESET ROLE;
