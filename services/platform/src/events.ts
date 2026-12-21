// The platform's events (Part 05 §5.9) through the shared outbox, keyed by tenant: tenancy state for
// every service's replicas on platform.tenancy.v1, and audit entries on platform.audit.v1 for the
// audit writer. Every state change records its events in the same transaction as the change.
import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import { AuditRecordedSchema } from "@commerceos/contracts/platform/v1/events";
import { appendOutbox, envelope, type OutboxRow, type Producer, type Tx } from "@commerceos/runtime";

export const SOURCE = "platform";
export const TENANCY: Producer = { source: SOURCE, topic: "platform.tenancy.v1" };
export const AUDIT: Producer = { source: SOURCE, topic: "platform.audit.v1" };

export const EventType = {
  tenantCreated: "commerceos.platform.tenant.created.v1",
  tenantSettings: "commerceos.platform.tenant.settings_changed.v1",
  merchant: "commerceos.platform.merchant.changed.v1",
  providerAccount: "commerceos.platform.provider_account.changed.v1",
  roleBinding: "commerceos.platform.role_binding.changed.v1",
  audit: "commerceos.platform.audit.recorded.v1",
} as const;

/** Who acts and on whose behalf: the source of every event and audit entry of one request. */
export interface Actor {
  tenantID: string;
  type: "user" | "api_key" | "system";
  id: string;
  correlationID: string;
  requestID: string;
  clientIP: string;
}

/** The events of one state change, written to the outbox together at the end of its transaction. */
export class Changes {
  private readonly rows: OutboxRow[] = [];

  constructor(private readonly actor: Actor) {}

  /** A tenancy fact for the replicas; merchantID is "" for tenant-wide facts. */
  tenancy<D extends DescMessage>(eventType: string, schema: D, data: MessageInitShape<D>, merchantID = ""): this {
    this.rows.push(envelope(TENANCY, this.meta(merchantID), this.actor.tenantID, eventType, schema, data));
    return this;
  }

  /** One audit entry (INV-A-1): `action` is platform.<subject>.<verb>. */
  audit(action: string, subjectType: string, subjectID: string, details: Record<string, unknown> = {}, merchantID = ""): this {
    this.rows.push(
      envelope(AUDIT, this.meta(merchantID), this.actor.tenantID, EventType.audit, AuditRecordedSchema, {
        actorType: this.actor.type,
        actorId: this.actor.id,
        action: `platform.${action}`,
        subjectType,
        subjectId: subjectID,
        requestId: this.actor.requestID,
        clientIp: this.actor.clientIP,
        detailsJson: JSON.stringify(details),
      }),
    );
    return this;
  }

  async flush(tx: Tx): Promise<void> {
    await appendOutbox(tx, this.rows);
    this.rows.length = 0;
  }

  private meta(merchantID: string) {
    return { tenantID: this.actor.tenantID, merchantID, correlationID: this.actor.correlationID, causationID: this.actor.requestID };
  }
}
