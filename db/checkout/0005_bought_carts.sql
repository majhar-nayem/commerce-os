-- checkout 0005: finding out whether a cart was bought.
-- Spec: docs/spec/02-user-workflows.md WF-22. A signed-in shopper's cart outlives the browser it was filled
-- in, so "my current cart" has to know which carts are orders already.
CREATE INDEX checkouts_bought ON checkouts (tenant_id, cart_ref) WHERE status IN ('placing_order', 'completed');
