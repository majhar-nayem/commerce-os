// The pricing service. PRICING_MODE picks what this process runs:
//   api       the API (console, storefront, internal) and the outbox relay
//   replica   the catalog.products.v1 consumer that keeps the catalog replica
//   all       both (development, small installations)
// SIGTERM stops intake, lets in-flight work finish and exits.
import { Consumer, Producer } from "@platformatic/kafka";
import { newPool, Relay, SHARDS, type Publisher } from "@commerceos/runtime";
import { pino } from "pino";
import { loadConfig } from "./config.js";
import { buildApi } from "./http/app.js";
import { CATALOG_TOPIC, handleCatalogRecord, REPLICA_GROUP } from "./replica.js";

async function main(): Promise<void> {
  const log = pino({
    level: process.env.LOG_LEVEL ?? "info",
    redact: ["req.headers['x-gateway-token']", "req.headers.authorization"],
  });
  const cfg = loadConfig();
  if (cfg.gatewayToken === "" || cfg.serviceToken === "") {
    log.warn("PRICING_INSECURE_NO_GATEWAY_TOKEN: any caller can assert any identity or act as checkout; development only");
  }
  const runApi = cfg.mode !== "replica";
  const runReplica = cfg.mode !== "api";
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
    log.warn("PRICING_KAFKA_BROKERS is empty: no event publishing and no catalog replica (API only)");
  } else {
    if (runApi) {
      producer = new Producer({ clientId: "pricing-relay", bootstrapBrokers: cfg.kafkaBrokers, idempotent: true, acks: -1 });
      const p = producer;
      const publisher: Publisher = {
        send: async (messages) => {
          await p.send({ messages });
        },
      };
      tasks.push(new Relay({ pool: maint, publisher, log }).run(stop.signal));
    }
    if (runReplica && !stop.signal.aborted) {
      consumer = new Consumer({ clientId: "pricing-catalog-replica", groupId: REPLICA_GROUP, bootstrapBrokers: cfg.kafkaBrokers });
      const c = consumer;
      // Pushed before the first await, so a shutdown that starts while joining the group waits for it.
      tasks.push(
        (async () => {
          const stream = await c.consume({ topics: [CATALOG_TOPIC], autocommit: false, mode: "committed", fallbackMode: "earliest" });
          if (stop.signal.aborted) {
            await stream.close();
            return;
          }
          stop.signal.addEventListener("abort", () => void stream.close().catch(() => undefined), { once: true });
          for await (const message of stream) {
            if (!(await handleCatalogRecord(pool, log, message, stop.signal))) {
              break; // stopping: leave the offset uncommitted so the record is handled again
            }
            try {
              await message.commit();
            } catch (err) {
              // A refused commit only means redelivery; applying a product version twice changes nothing.
              log.warn({ err, partition: message.partition, offset: message.offset.toString() }, "replica offset commit failed; the record will be redelivered");
            }
          }
          if (!stop.signal.aborted) {
            throw new Error("the catalog stream ended");
          }
        })().catch((err: unknown) => {
          if (!stop.signal.aborted) {
            // A stale replica would quote archived variants: exit and restart from the committed offset.
            log.fatal({ err }, "catalog replica stopped");
            void shutdown("catalog replica stopped", 1);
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
