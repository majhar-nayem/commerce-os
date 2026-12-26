// Audit entries (WF-15, INV-A-1..3), the twin of libs/go/outbox/audit.go. A service asks for one by publishing
// AuditRecorded in the transaction of the change it records; platform's audit writer chains it. The writer
// skips a request that it can never record, so what it would refuse is refused here, and the change with it.
import { isIP } from "node:net";
import { AuditRecordedSchema } from "@commerceos/contracts/platform/v1/events";
import { envelope, type Meta, type OutboxRow } from "./outbox.js";

export const AUDIT_TOPIC = "platform.audit.v1";
export const AUDIT_EVENT = "commerceos.platform.audit.recorded.v1";
const MAX_DETAILS = 16 * 1024;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ACTORS: readonly string[] = ["user", "api_key", "service", "system"];

export interface AuditActor {
  type: "user" | "api_key" | "service" | "system";
  id: string;
  /** The caller's address as the edge saw it; "" when not known. */
  clientIP?: string;
}

export interface AuditEntry {
  /** "<subject>.<verb>"; the service's name is put before it. */
  action: string;
  subjectType: string;
  subjectID: string;
  /** Identifiers, codes and amounts. Never what a person wrote: an entry can never be erased. */
  details?: Record<string, unknown>;
}

/** The address, or "" for anything the audit log could not store (inet has no zones). */
export const auditIP = (ip: string | undefined): string => (ip !== undefined && isIP(ip) !== 0 && !ip.includes("%") ? ip : "");

/** One audit entry, keyed by the tenant: its chain is one sequence. */
export function auditRow(source: string, meta: Meta, actor: AuditActor, e: AuditEntry): OutboxRow {
  const action = `${source}.${e.action}`;
  const detailsJson = JSON.stringify(e.details ?? {}, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  const requestId = meta.causationID === "" ? meta.correlationID : meta.causationID;
  if (!/^[a-z_]{2,40}$/.test(source) || !UUID.test(meta.tenantID) || (meta.merchantID !== "" && !UUID.test(meta.merchantID)) || !ACTORS.includes(actor.type) || requestId.length > 200) {
    throw new Error(`the audit writer would refuse this ${action}: its service, tenant, merchant, actor or request is malformed`);
  }
  if (!/^[a-z_]+(\.[a-z_]+)+$/.test(action) || action.length > 120 || !/^[a-z_]{1,40}$/.test(e.subjectType)) {
    throw new Error(`the audit writer would refuse ${action} on ${e.subjectType}`);
  }
  if (actor.id === "" || actor.id.length > 200 || e.subjectID === "" || e.subjectID.length > 200 || detailsJson.length > MAX_DETAILS) {
    throw new Error(`the audit writer would refuse this ${action}: an id is missing or too long, or its details are over 16 KiB`);
  }
  return envelope({ source, topic: AUDIT_TOPIC }, meta, meta.tenantID, AUDIT_EVENT, AuditRecordedSchema, {
    actorType: actor.type,
    actorId: actor.id,
    action,
    subjectType: e.subjectType,
    subjectId: e.subjectID,
    requestId,
    clientIp: auditIP(actor.clientIP),
    detailsJson,
  });
}
