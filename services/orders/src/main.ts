// The orders service. ORDERS_MODE picks what this process runs:
//   api      the console, storefront and internal API, and the outbox relay
//   worker   the consumers (payments, catalog, commands) and the task worker
//   all      both (development, small installations)
// SIGTERM stops intake, lets in-flight work finish and exits.
import { Consumer, Producer } from "@platformatic/kafka";
import { newPool, Relay, SHARDS, type Publisher } from "@commerceos/runtime";
import { pino } from "pino";
import { services } from "./clients/services.js";
import { loadConfig } from "./config.js";
import { handleRecord, onCommand, onPayment, onProduct } from "./consumers.js";
import { buildApi } from "./http/app.js";
import { CATALOG_TOPIC, COMMANDS_TOPIC, PAYMENTS_TOPIC } from "./records.js";
import { Worker } from "./worker.js";

/** One consumer group per topic: a record that has to wait holds up only its own topic. */
const CONSUMERS = [
  { group: "orders.payments", topic: PAYMENTS_TOPIC, handle: onPayment },
  { group: "orders.catalog", topic: CATALOG_TOPIC, handle: onProduct },
  { group: "orders.commands", topic: COMMANDS_TOPIC, handle: onCommand },
];

async function main(): Promise<void> {
  const log = pino({ level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers['x-gateway-token']", "req.headers.authorization"] });
  const cfg = loadConfig();
  if (cfg.gatewayToken === "" || cfg.serviceToken === "") {
    log.warn("ORDERS_INSECURE_NO_GATEWAY_TOKEN: any caller can assert any identity or act as checkout; development only");
  }
  const runApi = cfg.mode !== "worker";
  const runWorker = cfg.mode !== "api";
  const onPoolError = (err: Error) => log.error({ err }, "idle database connection failed");
  const pool = newPool(cfg.databaseURL, 20, onPoolError);
  // The relay holds one connection per shard for as long as it runs; the worker needs one more.
  const maint = newPool(cfg.maintDatabaseURL, SHARDS + 2, onPoolError, "svc_maintenance");
  const svc = services(cfg);
  const stop = new AbortController();
  const tasks: Promise<unknown>[] = [];
  const consumers: Consumer[] = [];
  let producer: Producer | undefined;
  let api: Awaited<ReturnType<typeof buildApi>> | undefined;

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
      await Promise.allSettled([producer?.close(), ...consumers.map((c) => c.close())]);
      await Promise.allSettled([pool.end(), maint.end()]);
      log.info("stopped");
    })();
    return stopping;
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  if (runApi) {
    if (cfg.kafkaBrokers.length === 0) {
      log.warn("ORDERS_KAFKA_BROKERS is empty: events stay in the outbox until a relay runs");
    } else {
      producer = new Producer({ clientId: "orders-relay", bootstrapBrokers: cfg.kafkaBrokers, idempotent: true, acks: -1 });
      const p = producer;
      const publisher: Publisher = {
        send: async (messages) => {
          await p.send({ messages });
        },
      };
      tasks.push(new Relay({ pool: maint, publisher, log }).run(stop.signal));
    }
  }

  // Before the consumers, which may take a while to join: probes must not wait for the broker.
  if (runApi) {
    api = await buildApi({
      pool,
      svc,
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

  if (runWorker && !stop.signal.aborted) {
    const fatal = (what: string) => (err: unknown) => {
      if (!stop.signal.aborted) {
        // Without it orders silently drift from payments or keep a shopper waiting: exit, and let the
        // orchestrator restart the process.
        log.fatal({ err }, `${what} stopped`);
        void shutdown(`${what} stopped`, 1);
      }
    };
    tasks.push(new Worker({ pool, maint, svc, cfg, log }).run(stop.signal).catch(fatal("worker")));
    if (cfg.kafkaBrokers.length === 0) {
      log.warn("ORDERS_KAFKA_BROKERS is empty: payments, catalog and commands are not consumed");
    } else {
      const deps = { pool, log, returnWindowMs: cfg.returnWindowMs };
      for (const c of CONSUMERS) {
        if (stop.signal.aborted) {
          break;
        }
        const consumer = new Consumer({ clientId: c.group, groupId: c.group, bootstrapBrokers: cfg.kafkaBrokers });
        consumers.push(consumer);
        const stream = await consumer.consume({ topics: [c.topic], autocommit: false, mode: "committed", fallbackMode: "earliest" }).catch((err: unknown) => {
          if (stop.signal.aborted) {
            return undefined; // shutdown closed the consumer while it was joining
          }
          throw err;
        });
        if (stream === undefined || stop.signal.aborted) {
          await Promise.allSettled([stream?.close(), consumer.close()]);
          break;
        }
        stop.signal.addEventListener("abort", () => void stream.close().catch(() => undefined), { once: true });
        tasks.push(
          (async () => {
            for await (const message of stream) {
              if (!(await handleRecord(deps, message, c.handle, stop.signal))) {
                break; // stopping: leave the offset uncommitted so the record is handled again
              }
              await message.commit();
            }
            if (!stop.signal.aborted) {
              throw new Error("the stream ended");
            }
          })().catch(fatal(`consumer ${c.group}`)),
        );
      }
    }
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
