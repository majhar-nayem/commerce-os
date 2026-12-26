// The platform's events (Part 05 §5.9) through the shared outbox, keyed by tenant: tenancy state for
// every service's replicas on platform.tenancy.v1, and audit entries on platform.audit.v1 for the
// audit writer. Every state change records its events in the same transaction as the change.
import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import { appendOutbox, AUDIT_EVENT, auditRow, envelope, type OutboxRow, type Producer, type Tx } from "@commerceos/runtime";

export const SOURCE = "platform";
export const TENANCY: Producer = { source: SOURCE, topic: "platform.tenancy.v1" };
/** Shoppers (WF-20): ids and field names only (CU-1). */
export const CUSTOMERS: Producer = { source: SOURCE, topic: "platform.customers.v1" };

export const EventType = {
  tenantCreated: "commerceos.platform.tenant.created.v1",
  tenantSettings: "commerceos.platform.tenant.settings_changed.v1",
  merchant: "commerceos.platform.merchant.changed.v1",
  providerAccount: "commerceos.platform.provider_account.changed.v1",
  roleBinding: "commerceos.platform.role_binding.changed.v1",
  customerRegistered: "commerceos.platform.customer.registered.v1",
  customerUpdated: "commerceos.platform.customer.updated.v1",
  customerLink: "commerceos.platform.customer.link_requested.v1",
  audit: AUDIT_EVENT,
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

  /** A fact about one shopper; `key` keeps what concerns the same one in order. */
  customer<D extends DescMessage>(eventType: string, schema: D, data: MessageInitShape<D>, key: string, merchantID: string): this {
    this.rows.push(envelope(CUSTOMERS, this.meta(merchantID), key, eventType, schema, data));
    return this;
  }

  /** One audit entry (INV-A-1): `action` is platform.<subject>.<verb>. */
  audit(action: string, subjectType: string, subjectID: string, details: Record<string, unknown> = {}, merchantID = ""): this {
    this.rows.push(auditRow(SOURCE, this.meta(merchantID), this.actor, { action, subjectType, subjectID, details }));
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
