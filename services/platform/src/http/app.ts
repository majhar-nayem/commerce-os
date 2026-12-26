// Builds the Nest application on Fastify: the access hook first, then the controllers, with every
// error rendered as a problem document. Bodies are JSON only and at most 64 KiB.
import "reflect-metadata";
import { Module, type DynamicModule } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Pool } from "@commerceos/runtime";
import type { Logger } from "pino";
import { v4 as uuidv4 } from "uuid";
import type { Authenticator } from "../authn.js";
import type { Config } from "../config.js";
import { installAccessHook, ProblemFilter } from "./context.js";
import { Accounts } from "../customers/accounts.js";
import { ACCOUNTS, AUTHN, CONFIG, CONTROLLERS, POOL, READY } from "./controllers.js";

export interface ApiDeps {
  pool: Pool;
  cfg: Config;
  authn: Authenticator;
  log: Logger;
  ready: () => Promise<void>;
}

@Module({})
class PlatformModule {
  static with(d: ApiDeps): DynamicModule {
    return {
      module: PlatformModule,
      controllers: CONTROLLERS,
      providers: [
        { provide: POOL, useValue: d.pool },
        { provide: CONFIG, useValue: d.cfg },
        { provide: AUTHN, useValue: d.authn },
        { provide: READY, useValue: d.ready },
        { provide: ACCOUNTS, useValue: d.cfg.customers === undefined ? undefined : new Accounts(d.pool, d.cfg.customers) },
      ],
    };
  }
}

export async function buildApi(d: ApiDeps): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({
    loggerInstance: d.log,
    bodyLimit: 64 * 1024,
    genReqId: () => uuidv4(),
    routerOptions: { ignoreTrailingSlash: false },
  });
  const fastify = adapter.getInstance();
  installAccessHook(fastify, d.cfg);
  // JSON only: Fastify also parses text/plain by default, which would turn a wrong content type into
  // a validation error instead of 415.
  fastify.removeContentTypeParser("text/plain");
  // Action routes (disable, revoke, re-issue) take no body, and most clients still send
  // Content-Type: application/json with an empty one: that is no body, not malformed JSON.
  const json = fastify.getDefaultJsonParser("error", "error");
  fastify.removeContentTypeParser("application/json");
  fastify.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const text = typeof body === "string" ? body : body.toString("utf8");
    if (text.trim() === "") {
      done(null, undefined);
      return;
    }
    json(req, text, done);
  });
  // Nest answers unknown routes with a NotFoundException, which the filter renders as a problem.
  const app = await NestFactory.create<NestFastifyApplication>(PlatformModule.with(d), adapter, { logger: false, abortOnError: false, bodyParser: false /* ours, above */ });
  app.useGlobalFilters(new ProblemFilter(d.log));
  await app.init();
  return app;
}
