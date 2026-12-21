// The transactional outbox for TypeScript services (Part 05 §5.9), the twin of libs/go/outbox: a
// payload is wrapped in the shared envelope and inserted in the same transaction as the state change
// it announces; the relay publishes it after commit. Topics are keyed by merchant_id.
import { create, toBinary, type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { v7 as uuidv7 } from "uuid";
import type { Tx } from "./db.js";

export const TOPIC = "exceptions.v1";
export const SOURCE = "exceptions";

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

/** What every event of one state change shares. */
export interface Meta {
  tenantID: string;
  merchantID: string;
  correlationID: string;
  causationID: string;
}

export interface OutboxRow {
  partitionKey: string;
  eventType: string;
  payload: Uint8Array;
}

/** Wraps a payload in the envelope, keyed by the merchant so its events keep their order. */
export function event<D extends DescMessage>(meta: Meta, eventType: string, schema: D, data: MessageInitShape<D>): OutboxRow {
  const env = create(EnvelopeSchema, {
    id: uuidv7(),
    type: eventType,
    source: SOURCE,
    tenantId: meta.tenantID,
    merchantId: meta.merchantID,
    partitionKey: meta.merchantID,
    occurredAt: timestampFromDate(new Date()),
    correlationId: meta.correlationID,
    causationId: meta.causationID,
    schemaVersion: 1,
    data: toBinary(schema, create(schema, data)),
  });
  return { partitionKey: meta.merchantID, eventType, payload: toBinary(EnvelopeSchema, env) };
}

const OUTBOX_CHUNK = 1000;

/** Inserts outbox rows in the caller's transaction, a chunk per round trip. */
export async function appendOutbox(tx: Tx, rows: readonly OutboxRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += OUTBOX_CHUNK) {
    const chunk = rows.slice(i, i + OUTBOX_CHUNK);
    await tx.query(
      `INSERT INTO outbox_events (tenant_id, topic, partition_key, event_type, payload)
       SELECT app_current_tenant(), $1, k, t, p FROM unnest($2::text[], $3::text[], $4::bytea[]) AS x (k, t, p)`,
      [TOPIC, chunk.map((r) => r.partitionKey), chunk.map((r) => r.eventType), chunk.map((r) => Buffer.from(r.payload))],
    );
  }
}
