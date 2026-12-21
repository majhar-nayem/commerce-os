import { fromBinary } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { describe, expect, it } from "vitest";
import { envelope, Relay, SHARDS, sleep, sqlState, constraintOf, type Pool } from "../src/index.js";

const meta = {
  tenantID: "0190f3a2-0000-7000-8000-00000000000a",
  merchantID: "0190f3a2-0000-7000-8000-0000000000aa",
  correlationID: "0190f3a2-0000-7000-8000-0000000000c0",
  causationID: "0190f3a2-0000-7000-8000-0000000000c1",
};

describe("envelope", () => {
  it("wraps a payload with the producer, keys and ids the outbox row carries", () => {
    const at = new Date("2026-12-21T10:00:00.123Z");
    const row = envelope({ source: "platform", topic: "platform.tenancy.v1" }, meta, meta.tenantID, "commerceos.test.v1", TimestampSchema, { seconds: 7n }, at);
    expect(row).toMatchObject({ topic: "platform.tenancy.v1", partitionKey: meta.tenantID, eventType: "commerceos.test.v1" });
    const env = fromBinary(EnvelopeSchema, row.payload);
    expect(env).toMatchObject({
      id: row.id,
      type: "commerceos.test.v1",
      source: "platform",
      tenantId: meta.tenantID,
      merchantId: meta.merchantID,
      partitionKey: meta.tenantID,
      correlationId: meta.correlationID,
      causationId: meta.causationID,
      schemaVersion: 1,
    });
    expect(env.occurredAt?.seconds).toBe(BigInt(Math.floor(at.getTime() / 1000)));
    expect(fromBinary(TimestampSchema, env.data).seconds).toBe(7n);
  });

  it("gives every event its own time-ordered id", () => {
    const ids = Array.from({ length: 50 }, () => envelope({ source: "s", topic: "t" }, meta, "k", "e", TimestampSchema, {}).id);
    expect(new Set(ids).size).toBe(50);
    expect([...ids].sort()).toEqual(ids);
  });
});

describe("helpers", () => {
  it("sleep returns at once when aborted", async () => {
    const stop = new AbortController();
    const started = Date.now();
    const done = sleep(10_000, stop.signal);
    stop.abort();
    await done;
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("reads SQLSTATE and constraint names, and nothing from other errors", () => {
    expect(sqlState(Object.assign(new Error("x"), { code: "23505", constraint: "k" }))).toBe("23505");
    expect(constraintOf(Object.assign(new Error("x"), { code: "23505", constraint: "k" }))).toBe("k");
    expect(sqlState(new Error("x"))).toBe("");
    expect(constraintOf("nope")).toBe("");
  });
});

describe("Relay", () => {
  const log = { warn: () => undefined, error: () => undefined } as never;
  const publisher = { send: async () => undefined };

  it("refuses a pool smaller than one connection per shard", () => {
    const pool = { options: { max: SHARDS - 1 } } as unknown as Pool;
    expect(() => new Relay({ pool, publisher, log })).toThrow(`at least ${SHARDS} connections`);
    expect(() => new Relay({ pool: { options: { max: SHARDS } } as unknown as Pool, publisher, log })).not.toThrow();
  });
});
