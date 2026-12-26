import { create, toBinary } from "@bufbuild/protobuf";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { AuditRecordedSchema } from "@commerceos/contracts/platform/v1/events";
import { createHash } from "node:crypto";
import { auditRow } from "@commerceos/runtime";
import { describe, expect, it } from "vitest";
import { decodeAudit, entryHash, PoisonAudit, withoutNul } from "../../src/audit.js";
import { EventType } from "../../src/events.js";

const TENANT = "0190a1b2-0000-7000-8000-000000000001";
const EVENT = "0190a1b2-0000-7000-8000-0000000000e1";

function message(over: { env?: Record<string, unknown>; rec?: Record<string, unknown> } = {}): Uint8Array {
  const rec = create(AuditRecordedSchema, {
    actorType: "user",
    actorId: "0190a1b2-0000-7000-8000-0000000000a1",
    action: "exceptions.exception.resolved",
    subjectType: "exception",
    subjectId: "0190a1b2-0000-7000-8000-0000000000c1",
    requestId: "req-1",
    clientIp: "203.0.113.9",
    detailsJson: '{"reason":"timing"}',
    ...over.rec,
  });
  const env = create(EnvelopeSchema, {
    id: EVENT,
    type: EventType.audit,
    source: "exceptions",
    tenantId: TENANT,
    merchantId: "",
    occurredAt: { seconds: 1_767_225_600n, nanos: 123_456_789 },
    data: toBinary(AuditRecordedSchema, rec),
    ...over.env,
  });
  return toBinary(EnvelopeSchema, env);
}

describe("decodeAudit", () => {
  it("accepts a well-formed request and keeps microseconds", () => {
    const r = decodeAudit(message());
    expect(r.rec.action).toBe("exceptions.exception.resolved");
    expect(r.occurredAt).toBe("2026-01-01T00:00:00.123456Z");
  });

  it("accepts what the shared sender writes, whatever is odd about the caller", () => {
    const meta = { tenantID: TENANT, merchantID: "", correlationID: EVENT, causationID: "" };
    for (const [sent, kept] of [["203.0.113.9", "203.0.113.9"], ["2001:db8::1", "2001:db8::1"], ["fe80::1%en0", ""], ["unknown", ""], [undefined, ""]] as const) {
      const row = auditRow("exceptions", meta, { type: "user", id: "u1", ...(sent === undefined ? {} : { clientIP: sent }) }, { action: "resolution.approved", subjectType: "resolution", subjectID: "r1", details: { amount_minor: 9_007_199_254_740_993n } });
      const got = decodeAudit(row.payload);
      expect(got.rec).toMatchObject({ action: "exceptions.resolution.approved", requestId: EVENT, clientIp: kept, detailsJson: '{"amount_minor":"9007199254740993"}' });
      expect(row).toMatchObject({ topic: "platform.audit.v1", partitionKey: TENANT });
    }
  });

  it("is never sent what it would skip: the sender refuses it, and the change with it", () => {
    const send = (over: object) => () => auditRow("exceptions", { tenantID: TENANT, merchantID: "", correlationID: EVENT, causationID: "" }, { type: "user", id: "u1" }, { action: "resolution.approved", subjectType: "resolution", subjectID: "r1", ...over });
    expect(send({})).not.toThrow();
    for (const over of [{ action: "Resolution Approved" }, { action: "x.".repeat(60) + "y" }, { subjectType: "a resolution" }, { subjectID: "" }, { details: { x: "a".repeat(16 * 1024) } }]) {
      expect(send(over)).toThrow(/audit writer would refuse/);
    }
    const from = (over: object, actor = "user") => () =>
      auditRow("exceptions", { tenantID: TENANT, merchantID: "", correlationID: EVENT, causationID: "", ...over }, { type: actor as "user", id: "u1" }, { action: "a.b", subjectType: "a", subjectID: "1" });
    expect(from({})).not.toThrow();
    for (const bad of [from({ tenantID: TENANT.toUpperCase() }), from({ merchantID: "m1" }), from({ causationID: "x".repeat(201) }), from({}, "robot")]) {
      expect(bad).toThrow(/audit writer would refuse/);
    }
  });

  it("refuses an action that names another service (INV-A-3)", () => {
    expect(() => decodeAudit(message({ rec: { action: "platform.role_binding.granted" } }))).toThrow(PoisonAudit);
    expect(() => decodeAudit(message({ rec: { action: "exceptions" } }))).toThrow(/INV-A-3/);
  });

  it.each([
    ["undecodable bytes", () => new Uint8Array([0xff, 0xff, 0xff])],
    ["another event type", () => message({ env: { type: "commerceos.platform.merchant.changed.v1" } })],
    ["an upper-case tenant id", () => message({ env: { tenantId: TENANT.toUpperCase() } })],
    ["a bad merchant id", () => message({ env: { merchantId: "m1" } })],
    ["an unknown actor type", () => message({ rec: { actorType: "robot" } })],
    ["no actor id", () => message({ rec: { actorId: "" } })],
    ["no subject id", () => message({ rec: { subjectId: "" } })],
    ["a non-IP client address", () => message({ rec: { clientIp: "example.com" } })],
    ["details that are not JSON", () => message({ rec: { detailsJson: "{" } })],
    ["details that are an array", () => message({ rec: { detailsJson: "[1]" } })],
    ["details over 16 KiB", () => message({ rec: { detailsJson: JSON.stringify({ x: "a".repeat(16 * 1024) }) } })],
    ["no occurred_at", () => message({ env: { occurredAt: undefined } })],
    ["occurred_at before 2000", () => message({ env: { occurredAt: { seconds: 100n, nanos: 0 } } })],
  ])("refuses %s", (_name, build) => expect(() => decodeAudit(build())).toThrow(PoisonAudit));

  it("replaces NUL, which jsonb cannot hold, instead of dropping the entry", () => {
    const r = decodeAudit(message({ rec: { detailsJson: JSON.stringify({ "a\u0000b": ["x\u0000", { y: "\u0000" }], n: 1 }) } }));
    expect(JSON.parse(r.rec.detailsJson)).toEqual({ "a\uFFFDb": ["x\uFFFD", { y: "\uFFFD" }], n: 1 });
    // A literal backslash-u sequence is text, not a NUL, and is kept.
    expect(withoutNul({ s: "\\u0000" })).toEqual({ s: "\\u0000" });
    // A lone surrogate, which jsonb rejects too.
    const lone = decodeAudit(message({ rec: { detailsJson: JSON.stringify({ s: "a\ud800b" }) } }));
    expect(JSON.parse(lone.rec.detailsJson)).toEqual({ s: "a\uFFFDb" });
  });

  it("treats empty details as {}", () => {
    expect(() => decodeAudit(message({ rec: { detailsJson: "" } }))).not.toThrow();
  });
});

describe("entryHash", () => {
  const e = {
    tenant_id: TENANT,
    seq: "1",
    recorded_at: "2026-01-01T00:00:01.000000Z",
    occurred_at: "2026-01-01T00:00:00.123456Z",
    event_id: EVENT,
    actor_type: "user",
    actor_id: "u1",
    action: "exceptions.exception.resolved",
    subject_type: "exception",
    subject_id: "x1",
    merchant_id: "",
    source_service: "exceptions",
    request_id: "",
    client_ip: "203.0.113.9",
    details: '{"reason": "timing"}',
  };

  it("is SHA-256 over the previous hash and the canonical JSON array", () => {
    const prev = Buffer.alloc(32);
    const canonical = JSON.stringify(Object.values(e));
    const want = createHash("sha256").update(prev).update(canonical).digest();
    expect(entryHash(prev, e).equals(want)).toBe(true);
  });

  it("changes with any field and with the previous hash", () => {
    const h = entryHash(Buffer.alloc(32), e);
    for (const k of Object.keys(e) as (keyof typeof e)[]) {
      expect(entryHash(Buffer.alloc(32), { ...e, [k]: `${e[k]}x` }).equals(h)).toBe(false);
    }
    expect(entryHash(Buffer.alloc(32, 1), e).equals(h)).toBe(false);
  });

  it("cannot be forged by moving text between fields", () => {
    const a = entryHash(Buffer.alloc(32), { ...e, actor_id: "u1", action: "a.b" });
    const b = entryHash(Buffer.alloc(32), { ...e, actor_id: "u1a", action: ".b" });
    expect(a.equals(b)).toBe(false);
  });
});
