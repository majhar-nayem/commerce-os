// The support service. SUPPORT_MODE picks what this process runs:
//   api      the console, storefront and internal API, the inbound mail port, and the outbox relay
//   worker   the orders.v1 consumer, and the worker (SLA clocks, ticket timers, delivery of replies)
//   all      both (development, small installations)
// SIGTERM stops intake, lets in-flight work finish and exits.
import { Consumer, Producer } from "@platformatic/kafka";
import { newPool, Relay, SHARDS, type Publisher } from "@commerceos/runtime";
import type { FastifyInstance } from "fastify";
import { pino } from "pino";
import { services } from "./clients/services.js";
import { loadConfig } from "./config.js";
import { handleRecord, onOrder } from "./consumers.js";
import { buildApi } from "./http/app.js";
import { buildInbound } from "./http/inbound.js";
import { SandboxInbound } from "./mail/inbound.js";
import { SandboxProvider } from "./mail/provider.js";
import { ORDERS_TOPIC } from "./records.js";
import { Worker } from "./worker.js";

const GROUP = "support.orders";

async function main(): Promise<void> {
  const log = pino({ level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers['x-gateway-token']", "req.headers.authorization"] });
  const cfg = loadConfig();
  if (cfg.gatewayToken === "" || cfg.serviceToken === "") {
    log.warn("SUPPORT_INSECURE_NO_GATEWAY_TOKEN: any caller can assert any identity; development only");
  }
  const runApi = cfg.mode !== "worker";
  const runWorker = cfg.mode !== "api";
  const onPoolError = (err: Error) => log.error({ err }, "idle database connection failed");
  const pool = newPool(cfg.databaseURL, 20, onPoolError);
  // The relay holds one connection per shard for as long as it runs; the worker and the mail port need more.
  const maint = newPool(cfg.maintDatabaseURL, SHARDS + 3, onPoolError, "svc_maintenance");
  const deps = { pool, maint, svc: services(cfg), cfg };
  const stop = new AbortController();
  const tasks: Promise<unknown>[] = [];
  let consumer: Consumer | undefined;
  let producer: Producer | undefined;
  let api: Awaited<ReturnType<typeof buildApi>> | undefined;
  let mail: FastifyInstance | undefined;

  let stopping: Promise<void> | undefined;
  const shutdown = (reason: string, code = 0): Promise<void> => {
    if (code !== 0) {
      process.exitCode = code;
    }
    stopping ??= (async () => {
      log.info({ reason }, "shutting down");
      stop.abort();
      await Promise.allSettled([api?.close(), mail?.close()]);
      await Promise.allSettled(tasks);
      await Promise.allSettled([producer?.close(), consumer?.close()]);
      await Promise.allSettled([pool.end(), maint.end()]);
      log.info("stopped");
    })();
    return stopping;
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  if (runApi) {
    if (cfg.kafkaBrokers.length === 0) {
      log.warn("SUPPORT_KAFKA_BROKERS is empty: events stay in the outbox until a relay runs");
    } else {
      producer = new Producer({ clientId: "support-relay", bootstrapBrokers: cfg.kafkaBrokers, idempotent: true, acks: -1 });
      const p = producer;
      const publisher: Publisher = {
        send: async (messages) => {
          await p.send({ messages });
        },
      };
      tasks.push(new Relay({ pool: maint, publisher, log }).run(stop.signal));
    }
  }

  // Before the consumer, which may take a while to join: probes must not wait for the broker.
  if (runApi) {
    api = await buildApi({
      ...deps,
      log,
      ready: async () => {
        if (stop.signal.aborted) {
          throw new Error("shutting down");
        }
        await pool.query("SELECT 1");
      },
    });
    await api.listen({ host: cfg.httpHost, port: cfg.httpPort });
    if (cfg.mailPort !== 0) {
      if (cfg.sandboxMailSecret === undefined) {
        log.warn("SUPPORT_SANDBOX_MAIL_SECRET is empty: inbound email is refused");
      }
      mail = buildInbound(deps, [new SandboxInbound(cfg.sandboxMailSecret)], log);
      await mail.listen({ host: cfg.httpHost, port: cfg.mailPort });
    }
    if (stop.signal.aborted) {
      await Promise.allSettled([api.close(), mail?.close()]);
    }
  }

  if (runWorker && !stop.signal.aborted) {
    const fatal = (what: string) => (err: unknown) => {
      if (!stop.signal.aborted) {
        // Without it breaches go unseen, replies unsent and refunds unreported: exit, and let the
        // orchestrator restart the process.
        log.fatal({ err }, `${what} stopped`);
        void shutdown(`${what} stopped`, 1);
      }
    };
    log.warn("the sandbox mail provider is in use: replies are recorded and nobody receives them");
    tasks.push(new Worker({ pool, maint, provider: new SandboxProvider(), cfg, log }).run(stop.signal).catch(fatal("worker")));
    if (cfg.kafkaBrokers.length === 0) {
      log.warn("SUPPORT_KAFKA_BROKERS is empty: orders.v1 is not consumed");
      return;
    }
    consumer = new Consumer({ clientId: GROUP, groupId: GROUP, bootstrapBrokers: cfg.kafkaBrokers });
    const stream = await consumer.consume({ topics: [ORDERS_TOPIC], autocommit: false, mode: "committed", fallbackMode: "earliest" }).catch((err: unknown) => {
      if (stop.signal.aborted) {
        return undefined; // shutdown closed the consumer while it was joining
      }
      throw err;
    });
    if (stream === undefined || stop.signal.aborted) {
      await Promise.allSettled([stream?.close(), consumer.close()]);
      return;
    }
    stop.signal.addEventListener("abort", () => void stream.close().catch(() => undefined), { once: true });
    tasks.push(
      (async () => {
        for await (const message of stream) {
          if (!(await handleRecord({ pool, log }, message, onOrder, stop.signal))) {
            break; // stopping: leave the offset uncommitted so the record is handled again
          }
          await message.commit();
        }
        if (!stop.signal.aborted) {
          throw new Error("the stream ended");
        }
      })().catch(fatal(`consumer ${GROUP}`)),
    );
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
