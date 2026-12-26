-- dispatcher 0004: letters about an account instead of an order.
-- Spec: docs/spec/02-user-workflows.md WF-20, docs/spec/08-database-design.md §8.24.10.
--
-- Somebody who opens an account has no order and is no customer yet. Whom to write to, and the link the
-- letter carries, are read from platform at the send by the link's id. Neither is kept here.
ALTER TABLE customer_messages
  ADD COLUMN link_id uuid,
  DROP CONSTRAINT has_recipient_source,
  ADD CONSTRAINT has_recipient_source CHECK (customer_id IS NOT NULL OR order_id IS NOT NULL OR link_id IS NOT NULL),
  ADD CONSTRAINT one_subject CHECK (order_id IS NULL OR link_id IS NULL);

DROP TRIGGER customer_messages_identity ON customer_messages;
CREATE TRIGGER customer_messages_identity BEFORE UPDATE ON customer_messages
  FOR EACH ROW EXECUTE FUNCTION forbid_column_updates('event_occurred_at', 'event_id', 'event_type', 'merchant_id',
    'order_id', 'link_id', 'facts', 'template_id', 'template_key', 'template_version', 'channel', 'category', 'created_at');
