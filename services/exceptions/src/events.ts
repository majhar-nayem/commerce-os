// The exceptions service's events (Part 05 §5.7.6) on topic exceptions.v1, keyed by merchant_id,
// through the shared transactional outbox of @commerceos/runtime.
import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import { auditRow, envelope, type AuditEntry, type Meta, type OutboxRow, type Producer } from "@commerceos/runtime";

export { appendOutbox, type Meta, type OutboxRow } from "@commerceos/runtime";

export const TOPIC = "exceptions.v1";
export const SOURCE = "exceptions";
const PRODUCER: Producer = { source: SOURCE, topic: TOPIC };

export const EventType = {
  opened: "commerceos.exceptions.exception.opened.v1",
  occurred: "commerceos.exceptions.exception.occurred.v1",
  reopened: "commerceos.exceptions.exception.reopened.v1",
  assigned: "commerceos.exceptions.exception.assigned.v1",
  resolved: "commerceos.exceptions.exception.resolved.v1",
  dismissed: "commerceos.exceptions.exception.dismissed.v1",
  synced: "commerceos.exceptions.findings.synced.v1",
  proposed: "commerceos.exceptions.resolution.proposed.v1",
  approved: "commerceos.exceptions.resolution.approved.v1",
  rejected: "commerceos.exceptions.resolution.rejected.v1",
  applying: "commerceos.exceptions.resolution.applying.v1",
  failed: "commerceos.exceptions.resolution.failed.v1",
} as const;

/** An audit entry for something the service did by itself: a run or the saga settled a resolution. */
export const systemAudit = (meta: Meta, e: AuditEntry): OutboxRow => auditRow(SOURCE, meta, { type: "system", id: SOURCE }, e);

/** Wraps a payload in the envelope, keyed by the merchant so its events keep their order. */
export function event<D extends DescMessage>(meta: Meta, eventType: string, schema: D, data: MessageInitShape<D>): OutboxRow {
  return envelope(PRODUCER, meta, meta.merchantID, eventType, schema, data);
}
