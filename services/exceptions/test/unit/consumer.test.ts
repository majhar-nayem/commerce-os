import { create, toBinary } from "@bufbuild/protobuf";
import { EnvelopeSchema } from "@commerceos/contracts/events/v1/envelope";
import { RunCompletedSchema, RunFailedSchema, RunMode } from "@commerceos/contracts/recon/v1/events";
import { describe, expect, it } from "vitest";
import { decodeRunCompleted, isPoison, PoisonError, RUN_COMPLETED, timestampText } from "../../src/consumer.js";
import { FindingsError } from "../../src/findings.js";
import { ObjectError } from "../../src/objects.js";

const T = "0190f3a2-0000-7000-8000-00000000000a";
const M = "0190f3a2-0000-7000-8000-0000000000a1";
const S = "0190f3a2-0000-7000-8000-000000000051";
const R = "0190f3a2-0000-7000-8000-0000000000b1";
const E = "0190f3a2-0000-7000-8000-0000000000e1";
const HASH = "c".repeat(64);

function record(over: { type?: string; mode?: RunMode; merchant?: string; envMerchant?: string; runID?: string } = {}): Buffer {
  const run = create(RunCompletedSchema, {
    runId: over.runID ?? R,
    scopeId: S,
    merchantId: over.merchant ?? M,
    mode: over.mode ?? RunMode.LIVE,
    findingsUri: `recon/${T}/findings/${HASH}`,
    findingsHash: HASH,
    asOf: { seconds: 1_766_275_200n, nanos: 123_456_789 },
    completedAt: { seconds: 1_766_275_260n, nanos: 0 },
  });
  const env = create(EnvelopeSchema, {
    id: E,
    type: over.type ?? RUN_COMPLETED,
    source: "recon",
    tenantId: T,
    merchantId: over.envMerchant ?? M,
    partitionKey: M,
    correlationId: "",
    schemaVersion: 1,
    data: toBinary(RunCompletedSchema, run),
  });
  return Buffer.from(toBinary(EnvelopeSchema, env));
}

describe("timestampText", () => {
  it("keeps microseconds, the precision PostgreSQL stores", () => {
    expect(timestampText({ seconds: 1_766_275_200n, nanos: 123_456_789 } as never, "t")).toBe("2025-12-21T00:00:00.123456Z");
    expect(timestampText({ seconds: 1_766_275_200n, nanos: 0 } as never, "t")).toBe("2025-12-21T00:00:00.000000Z");
  });

  it("a missing time is poison", () => {
    expect(() => timestampText(undefined, "as_of")).toThrow(PoisonError);
  });
});

describe("decodeRunCompleted", () => {
  it("reads a live run", () => {
    expect(decodeRunCompleted(record())).toEqual({
      envelopeID: E,
      correlationID: E,
      tenantID: T,
      merchantID: M,
      scopeID: S,
      runID: R,
      findingsURI: `recon/${T}/findings/${HASH}`,
      findingsHash: HASH,
      asOf: "2025-12-21T00:00:00.123456Z",
      completedAt: "2025-12-21T00:01:00.000000Z",
    });
  });

  it("ignores what-if runs and other event types", () => {
    expect(decodeRunCompleted(record({ mode: RunMode.WHAT_IF }))).toBeUndefined();
    const failed = create(EnvelopeSchema, {
      id: E,
      type: "commerceos.recon.run.failed.v1",
      tenantId: T,
      data: toBinary(RunFailedSchema, create(RunFailedSchema, { runId: R })),
    });
    expect(decodeRunCompleted(Buffer.from(toBinary(EnvelopeSchema, failed)))).toBeUndefined();
  });

  it.each([
    ["garbage", Buffer.from([0xff, 0xff, 0xff])],
    ["a malformed run id", record({ runID: "run-1" })],
    ["an envelope for another merchant", record({ envMerchant: S })],
  ])("treats %s as poison", (_name, buf) => {
    expect(() => decodeRunCompleted(buf)).toThrow(PoisonError);
  });
});

describe("isPoison", () => {
  it("separates input that can never sync from failures worth retrying", () => {
    expect(isPoison(new PoisonError("x"))).toBe(true);
    expect(isPoison(new FindingsError("x"))).toBe(true);
    expect(isPoison(new ObjectError("not a file", false))).toBe(true);
    expect(isPoison(new ObjectError("not there yet", true))).toBe(false);
    expect(isPoison(new Error("connection reset"))).toBe(false);
  });
});

describe("round-1 hardening", () => {
  it("times outside 2000-2099 are poison, not a retry loop", () => {
    expect(() => timestampText({ seconds: 253_402_300_800n, nanos: 0 } as never, "as_of")).toThrow(PoisonError);
    expect(() => timestampText({ seconds: 100n, nanos: 0 } as never, "as_of")).toThrow(PoisonError);
  });

  it("a PostgreSQL data exception is poison; a connection failure is not", () => {
    expect(isPoison(Object.assign(new Error("bad time"), { code: "22007" }))).toBe(true);
    expect(isPoison(Object.assign(new Error("gone"), { code: "57P01" }))).toBe(false);
  });
});
