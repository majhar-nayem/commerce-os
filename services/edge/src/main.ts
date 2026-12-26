// The edge. SIGTERM stops intake, lets requests in flight finish and exits.
import { pino, stdSerializers } from "pino";
import { createClient, type RedisClientType } from "redis";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { Forwarder } from "./forward.js";
import { SignIn } from "./oidc.js";
import { Sessions } from "./sessions.js";

async function main(): Promise<void> {
  const log = pino({
    level: process.env.LOG_LEVEL ?? "info",
    // No query strings: the callback's carries the sign-in code. No headers: cookies and tokens.
    serializers: {
      req: (req: { method?: string; url?: string; ip?: string }) => ({ method: req.method, path: req.url?.split("?", 1)[0], ip: req.ip }),
      err: stdSerializers.err,
    },
  });
  const cfg = loadConfig();
  const redis = createClient({ url: cfg.redisURL, disableOfflineQueue: true, socket: { connectTimeout: 3_000 } }) as RedisClientType;
  redis.on("error", (err: unknown) => log.error({ err }, "redis connection failed"));
  await redis.connect();

  const forwarder = new Forwarder();
  let stopping = false;
  const app = await buildApp({
    cfg,
    log,
    forwarder,
    sessions: new Sessions(redis, cfg.sessionKey, { idleMs: cfg.sessionIdleMs, maxMs: cfg.sessionMaxMs }),
    signIn: new SignIn(cfg.oidc, cfg.publicOrigin),
    stopping: () => stopping,
    ready: async () => {
      if (stopping) {
        throw new Error("shutting down");
      }
      await redis.ping();
    },
  });
  const shutdown = async (reason: string): Promise<void> => {
    if (stopping) {
      return;
    }
    stopping = true;
    log.info({ reason }, "shutting down");
    await app.close();
    await Promise.allSettled([forwarder.close(), redis.close()]);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  await app.listen({ host: cfg.httpHost, port: cfg.httpPort });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
