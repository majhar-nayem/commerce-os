import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, parseDuration } from "../../src/config.js";
import { FSObjects, ObjectError } from "../../src/objects.js";
import { ReconClient } from "../../src/recon-client.js";
import { backoffMs } from "../../src/saga.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

describe("FSObjects.readVerified", () => {
  let root: string;
  const body = Buffer.from('{"a":1}\n');
  const hash = createHash("sha256").update(body).digest("hex");
  const key = `recon/t/findings/${hash}`;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "exc-objects-"));
    await mkdir(path.join(root, "recon/t/findings"), { recursive: true });
    await writeFile(path.join(root, key), body);
    await writeFile(path.join(root, "outside"), body);
    await symlink(path.join(root, "outside"), path.join(root, "recon/t/findings/link"));
    await mkdir(path.join(root, "elsewhere/findings"), { recursive: true });
    await writeFile(path.join(root, "elsewhere/findings", hash), body);
    await symlink(path.join(root, "elsewhere"), path.join(root, "recon/linked"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const fail = async (p: Promise<unknown>): Promise<ObjectError> => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ObjectError);
    return err as ObjectError;
  };

  it("returns the bytes when they hash to the expected value", async () => {
    expect(await new FSObjects(root).readVerified(key, hash, 1024)).toEqual(body);
  });

  it("a missing object or a hash mismatch may succeed later", async () => {
    const s = new FSObjects(root);
    expect((await fail(s.readVerified(`recon/t/findings/${"0".repeat(64)}`, hash, 1024))).retryable).toBe(true);
    expect((await fail(s.readVerified(key, "0".repeat(64), 1024))).retryable).toBe(true);
  });

  it("refuses keys that leave the store, symlinks and oversized files for good", async () => {
    const s = new FSObjects(root);
    expect((await fail(s.readVerified("../etc/passwd", hash, 1024))).retryable).toBe(false);
    expect((await fail(s.readVerified("recon/../../x", hash, 1024))).retryable).toBe(false);
    expect((await fail(s.readVerified("recon/t/findings/link", hash, 1024))).retryable).toBe(false);
    expect((await fail(s.readVerified("recon/t", hash, 1024))).retryable).toBe(false);
    expect((await fail(s.readVerified(key, hash, 3))).retryable).toBe(false);
    // A linked directory on the way leads out of the key's own path: refused even though the file is real.
    expect((await fail(s.readVerified(`recon/linked/findings/${hash}`, hash, 1024))).retryable).toBe(false);
  });
});

describe("config", () => {
  const env = {
    EXCEPTIONS_DATABASE_URL: "postgres://a",
    EXCEPTIONS_MAINT_DATABASE_URL: "postgres://b",
    EXCEPTIONS_OBJECT_DIR: "/objects",
    EXCEPTIONS_RECON_URL: "http://recon:8080/",
    EXCEPTIONS_GATEWAY_TOKEN: "g",
    EXCEPTIONS_RECON_GATEWAY_TOKEN: "r",
  };

  it("reads the environment with defaults", () => {
    const c = loadConfig({ ...env, EXCEPTIONS_KAFKA_BROKERS: "k1:9092, k2:9092," });
    expect(c.reconURL).toBe("http://recon:8080");
    expect(c.kafkaBrokers).toEqual(["k1:9092", "k2:9092"]);
    expect(c.sagaDeadlineMs).toBe(30 * 60_000);
    expect(c.httpPort).toBe(8080);
  });

  it("requires gateway tokens unless explicitly insecure", () => {
    expect(() => loadConfig({ ...env, EXCEPTIONS_GATEWAY_TOKEN: "" })).toThrow(/EXCEPTIONS_GATEWAY_TOKEN/);
    expect(loadConfig({ ...env, EXCEPTIONS_GATEWAY_TOKEN: "", EXCEPTIONS_INSECURE_NO_GATEWAY_TOKEN: "true" }).gatewayToken).toBe("");
    expect(() => loadConfig({ ...env, EXCEPTIONS_GATEWAY_TOKEN: "", EXCEPTIONS_INSECURE_NO_GATEWAY_TOKEN: "true", NODE_ENV: "production" })).toThrow(/NODE_ENV=production/);
  });

  it("refuses a non-http recon URL and bad durations", () => {
    expect(() => loadConfig({ ...env, EXCEPTIONS_RECON_URL: "file:///etc" })).toThrow(/http/);
    // A malformed URL is named, never echoed: it may carry credentials.
    expect(() => loadConfig({ ...env, EXCEPTIONS_RECON_URL: "http://user:s3cret@[bad" })).toThrow(/^EXCEPTIONS_RECON_URL is not a valid URL$/);
    expect(() => parseDuration("5")).toThrow();
    expect(() => parseDuration("0s")).toThrow();
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("2h")).toBe(7_200_000);
  });
});

describe("saga backoff", () => {
  it("doubles from 5 s to at most 5 minutes", () => {
    expect([1, 2, 3, 6, 7, 50].map(backoffMs)).toEqual([5_000, 10_000, 20_000, 160_000, 300_000, 300_000]);
  });
});

describe("ReconClient", () => {
  it("only a validation or state refusal is definite; access and routing failures are retried", async () => {
    let status = 201;
    const server = createServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 201 ? JSON.stringify({ id: "0190f3a2-0000-7000-8000-000000000001", created_at: "2026-12-21T00:00:00Z" }) : JSON.stringify({ code: "nope" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const c = new ReconClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t");
    const call = () =>
      c.record("0190f3a2-0000-7000-8000-00000000000a", "0190f3a2-0000-7000-8000-0000000000c1", "0190f3a2-0000-7000-8000-000000000051", { kind: "revoke", subjects: [], justification: "test only" }, "c");
    try {
      expect((await call()).outcome).toBe("recorded");
      for (const [code, outcome] of [[400, "refused"], [409, "refused"], [422, "refused"], [401, "unknown"], [403, "unknown"], [404, "unknown"], [429, "unknown"], [503, "unknown"]] as const) {
        status = code;
        expect([code, (await call()).outcome]).toEqual([code, outcome]);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
