-- platform 0007: the audit log by service and by merchant.
-- Spec: docs/spec/02-user-workflows.md WF-15 (filter by actor, subject, action, merchant, period).
--
-- Every service records there now, so the few entries of one service or merchant can lie far apart in the
-- history. As in 0004, a filter walks its own index, newest first, and not the history.

CREATE INDEX audit_log_by_service_seq  ON audit_log (tenant_id, source_service, seq DESC);
CREATE INDEX audit_log_by_merchant_seq ON audit_log (tenant_id, merchant_id, seq DESC) WHERE merchant_id IS NOT NULL;
