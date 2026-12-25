-- CommerceOS orders, part 3: what the shopper chose, delivery or collection. It is part of what was ordered
-- (order_details.placement_hash covers it) and goes out with every order event.
-- NULL: checkout did not say, as for orders placed before this column.
ALTER TABLE orders ADD COLUMN fulfilment_method text CHECK (fulfilment_method IN ('ship', 'pickup'));

CREATE TRIGGER orders_fulfilment_method_immutable BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('fulfilment_method');
