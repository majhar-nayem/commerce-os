-- CommerceOS checkout, part 4: the order's number, for the shopper.
-- A guest sees their order through the checkout only, and the order's id is nothing to read out to
-- anybody. NULL on orders placed before this.
ALTER TABLE checkouts
  ADD COLUMN order_number text CHECK (length(order_number) BETWEEN 1 AND 40),
  ADD CONSTRAINT order_number_needs_order CHECK (order_number IS NULL OR order_id IS NOT NULL);

CREATE FUNCTION checkouts_order_number_once() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'checkout % already has order number %', OLD.id, OLD.order_number USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER checkouts_order_number_once BEFORE UPDATE OF order_number ON checkouts
  FOR EACH ROW WHEN (OLD.order_number IS NOT NULL AND NEW.order_number IS DISTINCT FROM OLD.order_number)
  EXECUTE FUNCTION checkouts_order_number_once();
