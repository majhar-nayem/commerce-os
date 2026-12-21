// The transactional outbox for TypeScript services (Part 05 §5.9), the twin of libs/go/outbox: a
// payload is wrapped in the shared envelope and inserted in the same transaction as the state change
// it announces; the relay publishes it after commit.
import { create, toBinary, type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { v7 as uuidv7 } from "uuid";
import type { Tx } from "./db.js";

/** What every event of one state change shares. */
export interface Meta {
  tenantID: string;
  /** Empty when the fact belongs to no merchant. */
  merchantID: string;
  correlationID: string;
  causationID: string;
}

export interface OutboxRow {
  topic: string;
  partitionKey: string;
  eventType: string;
  payload: Uint8Array;
  /** The envelope id, for callers that cite the event (e.g. an audit entry). */
  id: string;
}

export interface Producer {
  /** The producing service, as the envelope's `source` (checked against topic ACLs). */
  source: string;
  topic: string;
}

/** Wraps a payload in the envelope; `partitionKey` decides which events keep their relative order. */
export function envelope<D extends DescMessage>(
  producer: Producer,
  meta: Meta,
  partitionKey: string,
  eventType: string,
  schema: D,
  data: MessageInitShape<D>,
  occurredAt: Date = new Date(),
): OutboxRow {
  const id = uuidv7();
  const env = create(EnvelopeSchema, {
    id,
    type: eventType,
    source: producer.source,
    tenantId: meta.tenantID,
    merchantId: meta.merchantID,
    partitionKey,
    occurredAt: timestampFromDate(occurredAt),
    correlationId: meta.correlationID,
    causationId: meta.causationID,
    schemaVersion: 1,
    data: toBinary(schema, create(schema, data)),
  });
  return { topic: producer.topic, partitionKey, eventType, payload: toBinary(EnvelopeSchema, env), id };
}

const OUTBOX_CHUNK = 1000;

/** Inserts outbox rows in the caller's transaction, a chunk per round trip. */
export async function appendOutbox(tx: Tx, rows: readonly OutboxRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += OUTBOX_CHUNK) {
    const chunk = rows.slice(i, i + OUTBOX_CHUNK);
    await tx.query(
      `INSERT INTO outbox_events (id, tenant_id, topic, partition_key, event_type, payload)
       SELECT i, app_current_tenant(), tp, k, t, p
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::bytea[]) AS x (i, tp, k, t, p)`,
      [
        chunk.map((r) => r.id),
        chunk.map((r) => r.topic),
        chunk.map((r) => r.partitionKey),
        chunk.map((r) => r.eventType),
        chunk.map((r) => Buffer.from(r.payload)),
      ],
    );
  }
}

/**
 * Records a consumed message in the caller's transaction; false when this consumer has already
 * handled it, so the caller skips it (at-least-once delivery, exactly-once effects).
 */
export async function firstDelivery(tx: Tx, consumer: string, messageID: string): Promise<boolean> {
  const res = await tx.query(
    `INSERT INTO inbox_messages (consumer, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [consumer, messageID],
  );
  return res.rowCount === 1;
}
