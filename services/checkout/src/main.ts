// The checkout service. CHECKOUT_MODE picks what this process runs:
//   api      the storefront and internal API, and the outbox relay
//   worker   the sweeper: late payments, interrupted pivots and compensations, post-pivot steps, expiry
//   all      both (development, small installations)
// SIGTERM stops intake, lets in-flight work finish and exits.
import { Producer } from "@platformatic/kafka";
import { newPool, Relay, SHARDS, type Publisher } from "@commerceos/runtime";
import { pino } from "pino";
import { MemoryCarts } from "./carts/memory.js";
import type { CartStore } from "./carts/port.js";
import { RedisCarts } from "./carts/redis.js";
import { services } from "./clients/services.js";
import { loadConfig } from "./config.js";
import { buildApi } from "./http/app.js";
import { Checkouts } from "./saga/saga.js";
import { Sweeper } from "./saga/sweeper.js";

async function main(): Promise<void> {
  const log = pino({
    level: process.env.LOG_LEVEL ?? "info",
    redact: ["req.headers['x-gateway-token']", "req.headers.authorization", "req.headers['x-cart-token']", "req.headers['x-checkout-token']"],
  });
  const cfg = loadConfig();
  if (cfg.gatewayToken === "" || cfg.serviceToken === "") {
    log.warn("CHECKOUT_INSECURE_NO_GATEWAY_TOKEN: any caller can assert any shopper or act as payments; development only");
  }
  const runApi = cfg.mode !== "worker";
  const runWorker = cfg.mode !== "api";
  const onPoolError = (err: Error) => log.error({ err }, "idle database connection failed");
  const pool = newPool(cfg.databaseURL, 20, onPoolError);
  // The relay holds one connection per shard for as long as it runs; the sweeper needs one more.
  const maint = newPool(cfg.maintDatabaseURL, SHARDS + 2, onPoolError, "svc_maintenance");
  const carts: CartStore = cfg.cartStore === "redis" ? await RedisCarts.connect(cfg.redisURL, (err) => log.error({ err }, "redis connection error")) : new MemoryCarts();
  const checkouts = new Checkouts({ pool, svc: services(cfg), carts, cfg, log });
  const stop = new AbortController();
  const tasks: Promise<unknown>[] = [];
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
      await Promise.allSettled([producer?.close(), carts.close()]);
      await Promise.allSettled([pool.end(), maint.end()]);
      log.info("stopped");
    })();
    return stopping;
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  if (runApi) {
    if (cfg.kafkaBrokers.length === 0) {
      log.warn("CHECKOUT_KAFKA_BROKERS is empty: events stay in the outbox until a relay runs");
    } else {
      producer = new Producer({ clientId: "checkout-relay", bootstrapBrokers: cfg.kafkaBrokers, idempotent: true, acks: -1 });
      const p = producer;
      const publisher: Publisher = {
        send: async (messages) => {
          await p.send({ messages });
        },
      };
      tasks.push(new Relay({ pool: maint, publisher, log }).run(stop.signal));
    }
  }
  if (runWorker) {
    const sweeper = new Sweeper({ maint, checkouts, log, intervalMs: cfg.sweepIntervalMs });
    tasks.push(
      sweeper.run(stop.signal).catch((err: unknown) => {
        log.fatal({ err }, "sweeper stopped");
        void shutdown("sweeper stopped", 1);
      }),
    );
  }

  if (stop.signal.aborted || !runApi) {
    return;
  }
  api = await buildApi({
    carts,
    checkouts,
    cfg,
    log,
    ready: async () => {
      if (stop.signal.aborted) {
        throw new Error("shutting down");
      }
      await Promise.all([pool.query("SELECT 1"), carts.ping()]);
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
