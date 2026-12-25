-- CommerceOS fulfilment, part 3: the order says what the shopper chose.
ALTER TABLE orders_seen
  -- As orders.v1 says it. NULL: it does not, as for orders placed before the field.
  ADD COLUMN asked_method text CHECK (asked_method IN ('ship', 'pickup')),
  -- A pickup no longer needs a member of staff: the shopper's choice and a store that offers pickup decide
  -- it too. method_set_by still names whoever did decide, and staff can only decide on a pickup.
  DROP CONSTRAINT pickup_names_staff,
  ADD CONSTRAINT staff_decide_pickup_only CHECK (method_set_by IS NULL OR method IS NOT DISTINCT FROM 'pickup');
