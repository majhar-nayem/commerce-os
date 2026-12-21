// The exceptions service: the API, the recon.runs.v1 consumer (finding sync), the saga sweeper and
// the outbox relay in one process. SIGTERM stops intake, lets in-flight work finish and exits.
import { Consumer, Producer } from "@platformatic/kafka";
import { pino } from "pino";
import { loadConfig } from "./config.js";
import { handleRunRecord, RUNS_TOPIC } from "./consumer.js";
import { newPool } from "./db.js";
import { buildApi } from "./http.js";
import { FSObjects } from "./objects.js";
import { ReconClient } from "./recon-client.js";
import { Relay, sleep, type Publisher } from "./relay.js";
import { Saga } from "./saga.js";

const CONSUMER_GROUP = "exceptions";

async function main(): Promise<void> {
  const log = pino({ level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers['x-gateway-token']", "req.headers.authorization"] });
  const cfg = loadConfig();
  if (cfg.gatewayToken === "") {
    log.warn("EXCEPTIONS_INSECURE_NO_GATEWAY_TOKEN: any caller can assert any identity; development only");
  }
  const onPoolError = (err: Error) => log.error({ err }, "idle database connection failed");
  const pool = newPool(cfg.databaseURL, 20, onPoolError);
  const maint = newPool(cfg.maintDatabaseURL, 20, onPoolError, "svc_maintenance");
  const stop = new AbortController();
  const tasks: Promise<unknown>[] = [];
  let consumer: Consumer | undefined;
  let producer: Producer | undefined;
  let listening = false;

  const api = buildApi({
    pool,
    gatewayToken: cfg.gatewayToken,
    log,
    ready: async () => {
      if (stop.signal.aborted) {
        throw new Error("shutting down");
      }
      await pool.query("SELECT 1");
    },
  });

  // One shutdown, whoever asks first: a signal, or a background task that cannot go on (exit 1).
  let stopping: Promise<void> | undefined;
  const shutdown = (reason: string, code = 0): Promise<void> => {
    if (code !== 0) {
      process.exitCode = code;
    }
    stopping ??= (async () => {
      log.info({ reason }, "shutting down");
      stop.abort();
      if (listening) {
        await api.close();
      }
      await Promise.allSettled(tasks);
      await Promise.allSettled([consumer?.close(), producer?.close()]);
      await Promise.allSettled([pool.end(), maint.end()]);
      log.info("stopped");
    })();
    return stopping;
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  const saga = new Saga({ pool, maint, recon: new ReconClient(cfg.reconURL, cfg.reconGatewayToken), log, deadlineMs: cfg.sagaDeadlineMs });
  tasks.push(
    (async () => {
      while (!stop.signal.aborted) {
        try {
          const r = await saga.tick(stop.signal);
          if (Object.values(r).some((n) => n > 0)) {
            log.info(r, "saga sweep");
          }
        } catch (err) {
          log.error({ err }, "saga sweep failed");
        }
        await sleep(cfg.sweepIntervalMs, stop.signal);
      }
    })(),
  );

  if (cfg.kafkaBrokers.length === 0) {
    log.warn("EXCEPTIONS_KAFKA_BROKERS is empty: no finding sync and no event publishing (API only)");
  } else {
    producer = new Producer({ clientId: "exceptions-relay", bootstrapBrokers: cfg.kafkaBrokers, idempotent: true, acks: -1 });
    const p = producer;
    const publisher: Publisher = {
      send: async (messages) => {
        await p.send({ messages });
      },
    };
    tasks.push(new Relay({ pool: maint, publisher, log }).run(stop.signal));

    if (stop.signal.aborted) {
      return;
    }
    consumer = new Consumer({ clientId: "exceptions", groupId: CONSUMER_GROUP, bootstrapBrokers: cfg.kafkaBrokers });
    const stream = await consumer.consume({ topics: [RUNS_TOPIC], autocommit: false, mode: "committed", fallbackMode: "earliest" });
    stop.signal.addEventListener("abort", () => void stream.close().catch(() => undefined), { once: true });
    const deps = { pool, objects: new FSObjects(cfg.objectDir), findingsMaxBytes: cfg.findingsMaxBytes };
    tasks.push(
      (async () => {
        for await (const message of stream) {
          if (!(await handleRunRecord(deps, log, message, stop.signal))) {
            break; // stopping: leave the offset uncommitted so the event is handled again
          }
          await message.commit();
        }
        if (!stop.signal.aborted) {
          throw new Error("the run stream ended");
        }
      })().catch((err: unknown) => {
        if (!stop.signal.aborted) {
          // Without the consumer exceptions silently drift from recon: exit, and let the orchestrator
          // restart the process from the last committed offset.
          log.fatal({ err }, "run consumer stopped");
          void shutdown("run consumer stopped", 1);
        }
      }),
    );
  }

  if (stop.signal.aborted) {
    return; // a signal arrived while starting: shutdown already ran
  }
  await api.listen({ host: cfg.httpHost, port: cfg.httpPort });
  listening = true;
  if (stop.signal.aborted) {
    await api.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
