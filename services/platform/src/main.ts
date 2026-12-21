// The platform service. PLATFORM_MODE picks what this process runs:
//   api           the API (identity, tenancy, audit queries) and the outbox relay
//   audit-writer  the platform.audit.v1 consumer that appends every service's audit entries
//   all           both (development, small installations)
// The audit writer can run as its own deployment, scaled to one consumer per partition. SIGTERM
// stops intake, lets in-flight work finish and exits.
import { Consumer, Producer } from "@platformatic/kafka";
import { newPool, Relay, SHARDS, type Publisher } from "@commerceos/runtime";
import { pino } from "pino";
import { PartitionKeeper } from "./audit.js";
import { Authenticator } from "./authn.js";
import { loadConfig } from "./config.js";
import { buildApi } from "./http/app.js";
import { AUDIT_TOPIC, handleAuditRecord } from "./writer.js";

const AUDIT_GROUP = "platform-audit-writer";

async function main(): Promise<void> {
  const log = pino({
    level: process.env.LOG_LEVEL ?? "info",
    redact: ["req.headers['x-gateway-token']", "req.headers.authorization"],
  });
  const cfg = loadConfig();
  if (cfg.gatewayToken === "") {
    log.warn("PLATFORM_INSECURE_NO_GATEWAY_TOKEN: any caller can assert any identity; development only");
  }
  const runApi = cfg.mode !== "audit-writer";
  const runWriter = cfg.mode !== "api";
  const onPoolError = (err: Error) => log.error({ err }, "idle database connection failed");
  const pool = newPool(cfg.databaseURL, 20, onPoolError);
  // The relay holds one connection per shard for as long as it runs.
  const maint = newPool(cfg.maintDatabaseURL, SHARDS + 1, onPoolError, "svc_maintenance");
  const stop = new AbortController();
  const tasks: Promise<unknown>[] = [];
  let consumer: Consumer | undefined;
  let producer: Producer | undefined;
  let api: Awaited<ReturnType<typeof buildApi>> | undefined;

  // One shutdown, whoever asks first: a signal, or a background task that cannot go on (exit 1).
  let stopping: Promise<void> | undefined;
  const shutdown = (reason: string, code = 0): Promise<void> => {
    if (code !== 0) {
      process.exitCode = code;
    }
    stopping ??= (async () => {
      log.info({ reason }, "shutting down");
      stop.abort();
      await api?.close();
      await Promise.allSettled(tasks);
      await Promise.allSettled([consumer?.close(), producer?.close()]);
      await Promise.allSettled([pool.end(), maint.end()]);
      log.info("stopped");
    })();
    return stopping;
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  if (cfg.kafkaBrokers.length === 0) {
    log.warn("PLATFORM_KAFKA_BROKERS is empty: no event publishing (API only)");
  } else {
    if (runApi) {
      producer = new Producer({ clientId: "platform-relay", bootstrapBrokers: cfg.kafkaBrokers, idempotent: true, acks: -1 });
      const p = producer;
      const publisher: Publisher = {
        send: async (messages) => {
          await p.send({ messages });
        },
      };
      tasks.push(new Relay({ pool: maint, publisher, log }).run(stop.signal));
    }
    if (runWriter && !stop.signal.aborted) {
      consumer = new Consumer({ clientId: "platform-audit-writer", groupId: AUDIT_GROUP, bootstrapBrokers: cfg.kafkaBrokers });
      const c = consumer;
      const partitions = new PartitionKeeper();
      // Pushed before the first await, so a shutdown that starts while joining the group waits for it.
      tasks.push(
        (async () => {
          const stream = await c.consume({ topics: [AUDIT_TOPIC], autocommit: false, mode: "committed", fallbackMode: "earliest" });
          // A signal that came while joining has fired already: close now instead of waiting for one.
          if (stop.signal.aborted) {
            await stream.close();
            return;
          }
          stop.signal.addEventListener("abort", () => void stream.close().catch(() => undefined), { once: true });
          for await (const message of stream) {
            if (!(await handleAuditRecord(pool, partitions, log, message, stop.signal))) {
              break; // stopping: leave the offset uncommitted so the entry is handled again
            }
            try {
              await message.commit();
            } catch (err) {
              // A commit refused during a rebalance only means the record is delivered again,
              // maybe to another writer; the inbox makes that a no-op. Keep consuming.
              log.warn({ err, partition: message.partition, offset: message.offset.toString() }, "audit offset commit failed; the entry will be redelivered");
            }
          }
          if (!stop.signal.aborted) {
            throw new Error("the audit stream ended");
          }
        })().catch((err: unknown) => {
          if (!stop.signal.aborted) {
            // Without the writer no service's actions are recorded: exit, and let the orchestrator
            // restart the process from the last committed offset.
            log.fatal({ err }, "audit writer stopped");
            void shutdown("audit writer stopped", 1);
          }
        }),
      );
    }
  }

  if (stop.signal.aborted || !runApi) {
    return;
  }
  api = await buildApi({
    pool,
    cfg,
    authn: new Authenticator(pool, cfg),
    log,
    ready: async () => {
      if (stop.signal.aborted) {
        throw new Error("shutting down");
      }
      await pool.query("SELECT 1");
    },
  });
  await api.listen({ host: cfg.httpHost, port: cfg.httpPort });
  if (stop.signal.aborted) {
    await api.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
