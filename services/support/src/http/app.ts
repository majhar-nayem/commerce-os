// Builds the Nest application on Fastify: the access hook first, then the controllers, with every
// error rendered as a problem document. Bodies are JSON only and at most 512 KiB: the longest message and
// the longest article, in a script that takes several bytes a character, fit.
import "reflect-metadata";
import { Module, type DynamicModule } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Logger } from "pino";
import { v4 as uuidv4 } from "uuid";
import type { Deps } from "../model.js";
import { installAccessHook, ProblemFilter, requestLog } from "./context.js";
import { CONTROLLERS, DEPS, READY } from "./controllers.js";

export interface ApiDeps extends Deps {
  log: Logger;
  ready: () => Promise<void>;
}

@Module({})
class SupportModule {
  static with(d: ApiDeps): DynamicModule {
    return {
      module: SupportModule,
      controllers: CONTROLLERS,
      providers: [
        { provide: DEPS, useValue: { pool: d.pool, maint: d.maint, svc: d.svc, cfg: d.cfg } satisfies Deps },
        { provide: READY, useValue: d.ready },
      ],
    };
  }
}

export async function buildApi(d: ApiDeps): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({
    loggerInstance: requestLog(d.log),
    bodyLimit: 512 * 1024,
    genReqId: () => uuidv4(),
    routerOptions: { ignoreTrailingSlash: false },
  });
  const fastify = adapter.getInstance();
  installAccessHook(fastify, d.cfg);
  // JSON only: Fastify also parses text/plain by default, which would turn a wrong content type into
  // a validation error instead of 415.
  fastify.removeContentTypeParser("text/plain");
  // Routes without a body (archive, macros) are often called with Content-Type: application/json and an
  // empty one: that is no body, not malformed JSON.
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
  const app = await NestFactory.create<NestFastifyApplication>(SupportModule.with(d), adapter, { logger: false, abortOnError: false, bodyParser: false /* ours, above */ });
  app.useGlobalFilters(new ProblemFilter(d.log));
  await app.init();
  return app;
}
