-- The console reads what a merchant's variants cost now, in SKU order, and which have no price.
-- Spec: docs/spec/08-database-design.md §8.24.4 "Runtime additions".
CREATE INDEX catalog_variants_by_merchant ON catalog_variants (tenant_id, merchant_id, sku, id);
