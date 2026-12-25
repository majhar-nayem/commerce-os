// The port a mail provider delivers to. It is a server of its own, so opening it to the provider opens
// nothing else, and it has one route: POST /mail/inbound/<provider>. The adapter checks the provider's
// signature over the raw body before anything reads it.
//
//   204   stored, or seen before, or not for us: the provider is done with it
//   401   not signed by the provider
//   422   signed, but not an email support can read: sending it again changes nothing
//   503   nothing was stored: send it again
import { sqlState } from "@commerceos/runtime";
import Fastify, { type FastifyInstance } from "fastify";
import type { Logger } from "pino";
import { v4 as uuidv4 } from "uuid";
import type { InboundMail } from "../mail/inbound.js";
import { takeIn } from "../mail/intake.js";
import type { Deps } from "../model.js";
import { problem, requestLog } from "./context.js";

export function buildInbound(d: Deps, adapters: readonly InboundMail[], log: Logger): FastifyInstance {
  const app = Fastify({ loggerInstance: requestLog(log) as never, bodyLimit: 2 * 1024 * 1024, genReqId: () => uuidv4() }) as unknown as FastifyInstance;
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  app.get("/healthz", async (_req, reply) => reply.code(204).send());
  app.post<{ Params: { provider: string } }>("/mail/inbound/:provider", async (req, reply) => {
    const adapter = adapters.find((a) => a.name === req.params.provider);
    if (adapter === undefined) {
      return problem(reply, 404, "not_found", "no such mail provider");
    }
    const got = adapter.receive(req.headers, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    if (got.kind === "refused") {
      return problem(reply, got.status, got.code, got.status === 401 ? "the signature does not match" : "the body is not an email support can read");
    }
    try {
      const out = await takeIn(d, got.email, req.log as Logger);
      for (const x of out) {
        req.log.info({ outcome: x.kind, ...(x.kind === "stored" ? { ticket_id: x.ticketID } : {}) }, "inbound email");
      }
      return reply.code(204).send();
    } catch (err) {
      if (sqlState(err).startsWith("22")) {
        req.log.error({ err }, "an email the database can never hold");
        return problem(reply, 422, "invalid_email", "the email holds a value support cannot store");
      }
      req.log.error({ err }, "inbound email not stored");
      void reply.header("Retry-After", "5");
      return problem(reply, 503, "retry", "nothing was stored: send it again");
    }
  });
  return app;
}
