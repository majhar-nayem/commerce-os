-- CommerceOS checkout, part 3: what the shopper chose, delivery or collection.
-- NULL: the storefront did not say, and no destination was given that would say it.
ALTER TABLE checkout_details
  ADD COLUMN fulfilment_method text CHECK (fulfilment_method IN ('ship', 'pickup')),
  -- Goods that are collected have no destination, and goods without one cannot be shipped.
  ADD CONSTRAINT method_fits_destination CHECK (fulfilment_method IS NULL OR (fulfilment_method = 'ship') = (ship_country IS NOT NULL));

CREATE TRIGGER checkout_details_method_immutable BEFORE UPDATE ON checkout_details
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('fulfilment_method');
