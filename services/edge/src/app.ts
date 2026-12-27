// The edge's HTTP surface: /auth/* signs people in and out, /api/* is the public API (with a door of its
// own for shoppers, /api/v1/storefront/*), and anything else is the console's static files.
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import cookies from "@fastify/cookie";
import statics from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { Logger } from "pino";
import { ClientClosedError, ClientOfflineError, ConnectionTimeoutError, DisconnectsClientError, SocketClosedUnexpectedlyError } from "redis";
import type { Config } from "./config.js";
import { Forwarder, readBody, type Outgoing } from "./forward.js";
import { Limits, vouched } from "./limits.js";
import type { SignIn } from "./oidc.js";
import { Problem, sendProblem } from "./problem.js";
import { ROUTES, type PublicRoute, type ServiceName } from "./routes.js";
import { newID, signedOut, type Sessions } from "./sessions.js";
import { bodyWithMerchant, SHOP_ROUTES, Shops, withMerchant, type ShopRoute } from "./shops.js";

export interface AppDeps {
  cfg: Config;
  sessions: Sessions;
  signIn: SignIn;
  forwarder: Forwarder;
  log: Logger;
  ready: () => Promise<void>;
  stopping?: () => boolean;
}

const MAX_BODY = 1 << 20;
/** A shopper's largest request, a checkout with its contact and codes, is far below this. */
const MAX_SHOP_BODY = 64 << 10;
/** The longest a whole upload may take to arrive. */
const UPLOAD_MS = 15 * 60_000;
/** How long the rest of a body that was already refused may still arrive. */
const LINGER_MS = 2_000;
const RANDOM = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** What an id in a path looks like; anything else (a slash, a dot segment, an escape) names nothing. */
const SEGMENT = /^[A-Za-z0-9_-]{1,200}$/;

const REDIS_AWAY = [ClientClosedError, ClientOfflineError, ConnectionTimeoutError, DisconnectsClientError, SocketClosedUnexpectedlyError];

/**
 * Only a path on this site: a sign-in link must not be able to send people elsewhere afterwards. The
 * URL parser decides, because browsers read "/\evil.example" and "/<tab>/evil.example" as another host.
 */
export function safeReturn(v: unknown, origin: string): string {
  if (typeof v !== "string" || !v.startsWith("/") || v.length > 2000) {
    return "/";
  }
  try {
    const u = new URL(v, origin);
    const path = u.pathname + u.search + u.hash;
    return u.origin === origin && !path.startsWith("//") && !/^\/(auth|api)(\/|$)/.test(u.pathname) ? path : "/";
  } catch {
    return "/";
  }
}

export async function buildApp(d: AppDeps) {
  const { cfg, sessions, signIn, forwarder } = d;
  const app = Fastify({
    loggerInstance: d.log,
    genReqId: () => randomUUID(),
    trustProxy: (_addr: string, hop: number) => hop < cfg.trustedProxies,
    exposeHeadRoutes: false,
    requestTimeout: UPLOAD_MS,
  });
  await app.register(cookies);
  // Bodies are the services' to read and to judge: they pass through as they came.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", (_req, payload, done) => done(null, payload));

  const prefix = cfg.secureCookies ? "__Host-" : "";
  const SESSION = `${prefix}cos_session`;
  const ATTEMPT = `${prefix}cos_attempt`;
  const cookie = { path: "/", httpOnly: true, secure: cfg.secureCookies, sameSite: "lax" } as const;

  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  app.addHook("onSend", async (_req, reply) => {
    if (d.stopping?.() === true) {
      void reply.header("Connection", "close"); // one kept open for a next request holds up the shutdown
    }
    void reply.header("Content-Security-Policy", csp).header("X-Content-Type-Options", "nosniff").header("Referrer-Policy", "same-origin");
    void reply.header("Cross-Origin-Opener-Policy", "same-origin").header("Cross-Origin-Resource-Policy", "same-origin");
    if (cfg.secureCookies) {
      void reply.header("Strict-Transport-Security", "max-age=31536000");
    }
  });

  app.addHook("onResponse", async (req) => {
    if (!req.raw.complete && !req.raw.destroyed) {
      // Answered before the body was all here, a refusal mostly. Closing at once would cut off a client
      // that is still sending, before it reads the answer; waiting on would let anybody hold connections.
      req.raw.resume();
      const late = setTimeout(() => req.raw.destroy(), LINGER_MS).unref();
      req.raw.once("close", () => clearTimeout(late));
    }
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof Problem) {
      if (err.status >= 500) {
        req.log.warn({ err: err.cause ?? err, code: err.code }, "request not served");
      }
      return sendProblem(reply, err);
    }
    if (REDIS_AWAY.some((c) => err instanceof c)) {
      req.log.warn({ err }, "redis did not answer");
      return sendProblem(reply, new Problem(503, "sessions_unavailable", "who is signed in cannot be read just now: try again"));
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return sendProblem(reply, new Problem(status, "invalid_request", "the request is not valid"));
    }
    req.log.error({ err }, "request failed");
    return sendProblem(reply, new Problem(500, "internal", "something went wrong; it has been logged"));
  });

  app.get("/healthz", async (_req, reply) => reply.code(204).send());
  app.get("/readyz", async (req, reply) => {
    try {
      await d.ready();
      return reply.code(204).send();
    } catch (err) {
      req.log.warn({ err }, "not ready");
      return reply.code(503).send();
    }
  });

  // ------------------------------------------------------------------------------------- signing in

  app.get("/auth/sign-in", async (req: FastifyRequest<{ Querystring: Record<string, unknown> }>, reply) => {
    const { url, state, verifier, nonce } = await signIn.start();
    // Kept when there is one already: two tabs may sign in at once.
    const had = req.cookies[ATTEMPT] ?? "";
    const browser = RANDOM.test(had) ? had : newID();
    await sessions.begin(state, { verifier, nonce, browser, returnTo: safeReturn(req.query.return_to, cfg.publicOrigin) });
    return reply.setCookie(ATTEMPT, browser, { ...cookie, maxAge: 600 }).header("Cache-Control", "no-store").redirect(url, 302);
  });

  app.get("/auth/callback", async (req: FastifyRequest<{ Querystring: Record<string, unknown> }>, reply) => {
    void reply.header("Cache-Control", "no-store");
    const state = req.query.state;
    const attempt = typeof state === "string" ? await sessions.finish(state) : undefined;
    // An answer nobody here asked for (somebody else's link, or too late) signs nobody in.
    if (typeof state !== "string" || attempt === undefined || attempt.browser !== req.cookies[ATTEMPT]) {
      return reply.redirect("/?sign_in=expired", 303);
    }
    let id: string;
    try {
      id = await sessions.create(await signIn.complete(req.url.slice(req.url.indexOf("?") + 1), state, attempt));
    } catch (err) {
      req.log.warn({ err }, "sign-in failed");
      return reply.redirect("/?sign_in=failed", 303);
    }
    const old = req.cookies[SESSION];
    if (old !== undefined) {
      await sessions.end(old);
    }
    return reply.setCookie(SESSION, id, cookie).redirect(attempt.returnTo, 303);
  });

  app.post("/auth/sign-out", async (req, reply) => {
    requireSameOrigin(req);
    const id = req.cookies[SESSION];
    const ended = id === undefined ? undefined : await sessions.end(id);
    const url = ended === undefined ? null : await signIn.signOutURL(ended.id);
    return reply.clearCookie(SESSION, cookie).header("Cache-Control", "no-store").send({ sign_out_url: url });
  });

  // --------------------------------------------------------------------------------------- the API

  /** Browsers name the page a write came from, and send the cookie whoever asked: only this site may. */
  function requireSameOrigin(req: FastifyRequest): void {
    if (req.headers.origin !== cfg.publicOrigin) {
      throw new Problem(403, "cross_origin", "this request did not come from the console");
    }
  }

  /** The credential: a bearer token or API key as sent, or the signed-in person's access token. */
  async function credential(req: FastifyRequest): Promise<string> {
    const auth = req.headers.authorization;
    if (auth !== undefined) {
      const m = /^Bearer ([\x21-\x7e]{1,8192})$/.exec(auth);
      if (m === null) {
        throw new Problem(401, "unauthenticated", "send Authorization: Bearer <token or API key>");
      }
      return m[1] as string;
    }
    const id = req.cookies[SESSION];
    if (id === undefined) {
      throw signedOut();
    }
    if (req.method !== "GET") {
      requireSameOrigin(req);
    } else if (!["same-origin", "none", undefined].includes(req.headers["sec-fetch-site"] as string | undefined)) {
      // Some reads are recorded in the reader's name: a link on another site must not make one.
      throw new Problem(403, "cross_origin", "this request did not come from the console");
    }
    return sessions.accessToken(id, (t) => signIn.renew(t));
  }

  function correlate(req: FastifyRequest, reply: FastifyReply): string {
    const asked = String(req.headers["x-correlation-id"] ?? "").toLowerCase();
    const correlationID = UUID.test(asked) ? asked : req.id;
    void reply.header("Cache-Control", "no-store").header("X-Correlation-Id", correlationID);
    return correlationID;
  }

  /** The path with the ids of this request in it. */
  function pathOf(pattern: string, req: FastifyRequest): string {
    const params = req.params as Record<string, string>;
    return pattern.replace(/:([a-z_]+)/g, (_, name: string) => {
      const v = params[name] ?? "";
      if (!SEGMENT.test(v)) {
        throw new Problem(404, "not_found", "no such resource");
      }
      return v;
    });
  }

  /** Sends the request on to its service, and the service's answer back. */
  async function relay(service: ServiceName, req: FastifyRequest, reply: FastifyReply, o: Omit<Outgoing, "method" | "headers" | "clientIP" | "signal">): Promise<FastifyReply> {
    const up = service === "platform" ? cfg.platform : cfg.upstreams[service];
    if (up === undefined) {
      throw new Problem(503, "not_configured", `the ${service} service is not part of this installation`);
    }
    const gone = new AbortController();
    reply.raw.once("close", () => gone.abort());
    if (reply.raw.destroyed || (req.raw.destroyed && !req.raw.complete)) {
      gone.abort(); // left while we were asking who they are
    }
    const res = await forwarder.forward(up, { ...o, method: req.method, headers: req.headers, clientIP: req.ip, signal: gone.signal });
    return reply.code(res.status).headers(res.headers).send(res.body);
  }

  async function serve(route: PublicRoute, req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const correlationID = correlate(req, reply);
    const token = await credential(req);
    const slug = req.headers["x-tenant-slug"];
    if (slug !== undefined && (typeof slug !== "string" || !/^[a-z0-9-]{1,63}$/.test(slug))) {
      throw new Problem(400, "invalid_request", "X-Tenant-Slug is a tenant's slug");
    }
    let caller: { token: string } | Exclude<Awaited<ReturnType<Forwarder["identify"]>>, { body: string }>;
    if (route.as === "token") {
      caller = { token };
    } else {
      const who = await forwarder.identify(cfg.platform, token, slug, correlationID);
      if ("body" in who) {
        return reply.code(who.status).type("application/problem+json").send(who.body);
      }
      caller = who;
    }

    return relay(route.service, req, reply, {
      path: pathOf(route.path, req) + queryOf(req),
      body: bodyOf(req),
      correlationID,
      caller,
      maxBody: route.upload === true ? cfg.maxUploadBytes : MAX_BODY,
      bodyMs: route.upload === true ? UPLOAD_MS : 30_000,
      timeoutMs: route.upload === true ? 300_000 : route.slow === true ? 60_000 : 30_000, // support gives ai 50 s
    });
  }

  const queryOf = (req: FastifyRequest): string => {
    const at = req.url.indexOf("?");
    return at === -1 ? "" : req.url.slice(at);
  };
  const bodyOf = (req: FastifyRequest): Readable | undefined => (req.method === "GET" ? undefined : ((req.body as Readable | null | undefined) ?? undefined));

  for (const route of ROUTES) {
    app.route({ method: route.method, url: `/api${route.path}`, handler: (req, reply) => serve(route, req, reply) });
  }

  // ---------------------------------------------------------------------------------- for shoppers

  // Cookies and credentials are not looked at here: somebody signed in to the console shops as anybody.
  const shops = new Shops(forwarder, cfg.platform);
  const limits = new Limits(cfg.shopperLimits);

  /**
   * Whom a request counts against. Every shopper of a storefront comes from its one address, so one
   * that has the token says whose request it is. When it does not say, only signing in is limited here.
   */
  const shopperOf = (req: FastifyRequest): string | undefined => {
    if (!vouched(req.headers["x-storefront-token"], cfg.storefrontToken)) {
      return req.ip;
    }
    const said = req.headers["x-shopper-address"];
    return typeof said === "string" && isIP(said) !== 0 ? said : undefined;
  };

  app.get("/api/v1/storefront/shop", async (req, reply) => {
    const s = await shops.of(req.headers["x-shop"], correlate(req, reply));
    return reply.send({ handle: s.handle, name: s.name, currency: s.currency });
  });

  async function serveShopper(route: ShopRoute, req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const correlationID = correlate(req, reply);
    if (route.limit !== undefined) {
      limits.take(route.limit, shopperOf(req));
    }
    const shop = await shops.of(req.headers["x-shop"], correlationID);
    const session = route.customer === true ? req.headers["x-customer-token"] : undefined;
    const customerID = session === undefined || session === "" ? undefined : await forwarder.customer(cfg.platform, shop, String(session), correlationID);
    const sent = bodyOf(req);
    return relay(route.service, req, reply, {
      path: pathOf((route.to ?? route.path).replace(":merchant", shop.merchantID), req) + (route.merchant === "query" ? withMerchant(queryOf(req), shop.merchantID) : queryOf(req)),
      body: route.merchant === "body" && sent !== undefined ? bodyWithMerchant(await readBody(sent, MAX_SHOP_BODY, 10_000), shop.merchantID) : sent,
      correlationID,
      caller: { shopOf: shop.tenantID, customerID },
      maxBody: MAX_SHOP_BODY,
      bodyMs: 10_000,
      timeoutMs: 60_000, // paying waits for the provider
    });
  }
  for (const route of SHOP_ROUTES) {
    app.route({ method: route.method, url: `/api${route.path}`, handler: (req, reply) => serveShopper(route, req, reply) });
  }

  // ----------------------------------------------------------------------------------- the console

  const noRoute = (reply: FastifyReply) => sendProblem(reply, new Problem(404, "not_found", "no such route"));
  if (cfg.staticDir === "") {
    app.setNotFoundHandler((_req, reply) => noRoute(reply));
  } else {
    await app.register(statics, {
      root: cfg.staticDir,
      wildcard: false,
      index: false,
      setHeaders: (reply, file) => {
        // Vite names assets by their content; index.html names the current ones.
        reply.header("Cache-Control", /[\\/]assets[\\/]/.test(file) ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split("?", 1)[0] as string;
      if (req.method !== "GET" || /^\/(api|auth|assets)(\/|$)/.test(path)) {
        return noRoute(reply);
      }
      return reply.sendFile("index.html"); // the console's own router takes it from here
    });
  }
  return app;
}
