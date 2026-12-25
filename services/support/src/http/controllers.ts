// The support API. Controllers are thin: they validate, open the caller's transaction and hand over to the
// domain functions, which check authority and write state and events together.
//
//   /v1/...              the console and integrations, through the edge
//   /v1/storefront/...   shoppers, through the edge: their own tickets, the help centre
//   /internal/v1/...     ai (the thread, masked, for one agent; articles) and dispatcher (identifiers)
import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, Patch, Post, Put, Query, Res } from "@nestjs/common";
import type { Tx } from "@commerceos/runtime";
import type { FastifyReply } from "fastify";
import { asPrincipal, asService, asTenant, requireMerchant, requireSupport, requireUser } from "../access.js";
import { requestAction } from "../actions.js";
import * as articles from "../articles.js";
import { answerCsat } from "../csat.js";
import { evidence } from "../evidence.js";
import { idempotent } from "../idempotency.js";
import { actorOf, ApiError, forbidden, notFound, retryLater, traceOf, unprocessable, UUID_RE, wire, type Actor, type Deps, type Principal, type ServiceCaller, type Shopper } from "../model.js";
import { readTicketToken } from "../pii.js";
import * as S from "../schemas.js";
import * as settings from "../settings.js";
import { link, loadTicket, mustLock, note, requireLive, requireVersion, unlink, type Ticket } from "../store.js";
import * as tickets from "../tickets.js";
import * as views from "../views.js";
import { Customer, Id, Service, Visitor, Who, Zod, type SignedIn } from "./context.js";

export const DEPS = Symbol("deps");
export const READY = Symbol("ready");

const TICKET = new Id("ticket");
const MERCHANT = new Id("merchant");
const ARTICLE = new Id("article");
const SETTING = new Id("setting");

/** What a write answers with: where the ticket stands now, without its text. */
const brief = (t: Ticket) => ({
  id: t.id,
  number: t.number,
  merchant_id: t.merchant_id,
  status: t.status,
  priority: t.priority,
  assignee_user_id: t.assignee_user_id,
  team: t.team,
  tags: t.tags,
  version: t.version,
});

const customerActor = (id: string | null): Actor => ({ type: "customer", id: id ?? "guest" });

@Controller()
export class ProbeController {
  constructor(@Inject(READY) private readonly ready: () => Promise<void>) {}

  @Get("healthz")
  @HttpCode(204)
  health(): void {}

  @Get("readyz")
  @HttpCode(204)
  async readiness(@Res({ passthrough: true }) reply: FastifyReply): Promise<void> {
    try {
      await this.ready();
    } catch {
      void reply.code(503);
    }
  }
}

function created(reply: FastifyReply, out: { body: unknown; replayed: boolean }): unknown {
  void reply.code(201);
  if (out.replayed) {
    void reply.header("Idempotent-Replayed", "true");
  }
  return out.body;
}

abstract class Staff {
  constructor(@Inject(DEPS) protected readonly d: Deps) {}

  protected async tx(p: Principal, fn: (tx: Tx) => Promise<unknown>): Promise<unknown> {
    return wire(await asPrincipal(this.d.pool, p, fn));
  }

  /** Reads see one snapshot, so a ticket's parts always agree. */
  protected async read(p: Principal, fn: (tx: Tx) => Promise<unknown>): Promise<unknown> {
    return wire(await asPrincipal(this.d.pool, p, fn, { snapshot: true }));
  }

  /** Runs once per Idempotency-Key, which is this principal's alone. A replay needs the access the first call had. */
  protected async once(p: Principal, reply: FastifyReply, scope: string, key: string | undefined, request: unknown, may: (tx: Tx) => Promise<void>, fn: (tx: Tx) => Promise<unknown>): Promise<unknown> {
    return created(
      reply,
      await idempotent(
        (run) => asPrincipal(this.d.pool, p, run),
        this.d.cfg.lookupKey,
        p.tenantID,
        `${scope}|${p.type}:${p.id}`,
        key,
        { scope, request },
        may,
        async (tx) => wire(await fn(tx)),
      ),
    );
  }
}

// ---------------------------------------------------------------------------- the console: tickets

const visible = (id: string) => async (tx: Tx) => {
  if ((await loadTicket(tx, id)) === undefined) {
    throw notFound("ticket");
  }
};

@Controller("v1")
export class TicketController extends Staff {
  @Get("merchants/:m/tickets")
  list(@Who() p: Principal, @Param("m", MERCHANT) m: string, @Query(new Zod(S.ListTickets)) q: S.ListTickets) {
    return this.read(p, async (tx) => {
      await requireSupport(tx, p, m);
      return views.listTickets(tx, this.d.cfg, p.tenantID, m, q);
    });
  }

  @Post("merchants/:m/tickets/search")
  @HttpCode(200)
  search(@Who() p: Principal, @Param("m", MERCHANT) m: string, @Body(new Zod(S.FindTickets)) q: S.FindTickets) {
    return this.read(p, async (tx) => {
      await requireSupport(tx, p, m);
      return views.findTickets(tx, this.d.cfg, p.tenantID, m, q);
    });
  }

  /** For somebody on the phone (a user), or from an integration (an API key): WF-34 A2 and A3. */
  @Post("merchants/:m/tickets")
  create(@Who() p: Principal, @Param("m", MERCHANT) m: string, @Body(new Zod(S.StaffTicket)) b: S.StaffTicket, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    const may = (tx: Tx) => requireSupport(tx, p, m);
    return this.once(p, r, `ticket.create:${m}`, key, b, may, async (tx) => {
      await may(tx);
      await requireMerchant(tx, m);
      const tr = traceOf(p);
      const { ticket } = await tickets.createTicket(
        tx,
        tr,
        this.d.cfg,
        {
          merchantID: m,
          channel: p.type === "user" ? "phone" : "api",
          customerID: b.customer_id ?? null,
          email: b.email ?? null,
          subject: b.subject,
          body: b.body,
          priority: b.priority,
          tags: [...new Set(b.tags)],
          language: b.language ?? null,
        },
        actorOf(p),
      );
      return brief(b.order_id === undefined ? ticket : await tickets.linkOwnOrder(tx, tr, ticket, b.order_id));
    });
  }

  @Get("tickets/:id")
  get(@Who() p: Principal, @Param("id", TICKET) id: string) {
    return this.read(p, (tx) => views.staffView(tx, this.d.cfg, p.tenantID, id));
  }

  /** The requester's address. Only for people, and each look is on the timeline and in the audit trail. */
  @Get("tickets/:id/requester")
  requester(@Who() p: Principal, @Param("id", TICKET) id: string) {
    return this.tx(p, async (tx) => {
      requireUser(p);
      const t = await loadTicket(tx, id);
      if (t === undefined) {
        throw notFound("ticket");
      }
      await note(tx, traceOf(p), t, "requester_viewed", actorOf(p));
      return { customer_id: t.customer_id, email: await views.requesterEmail(tx, this.d.cfg, p.tenantID, id) };
    });
  }

  @Get("tickets/:id/evidence")
  evidence(@Who() p: Principal, @Param("id", TICKET) id: string) {
    return evidence(this.d, p, id);
  }

  /**
   * Asks ai to classify, summarise or draft (S8). It changes nothing here: a person reads the answer, and a
   * draft goes out only as a reply they send, with drafted_by (INV-SUP-3). No transaction is open meanwhile.
   */
  @Post("tickets/:id/assist")
  @HttpCode(200)
  async assist(@Who() p: Principal, @Param("id", TICKET) id: string, @Body(new Zod(S.Assist)) b: S.Assist) {
    const t = await asPrincipal(this.d.pool, p, (tx) => loadTicket(tx, id));
    if (t === undefined) {
      throw notFound("ticket");
    }
    requireUser(p);
    const { ai } = this.d.svc;
    if (ai === undefined) {
      throw retryLater("assist_not_connected", "this deployment has no AI assistance");
    }
    const out = await ai.assist({ tenantID: p.tenantID, merchantID: t.merchant_id, correlationID: p.correlationID, principal: p }, id, b.task);
    switch (out.kind) {
      case "ok":
        return out.body;
      case "refused":
        throw new ApiError(out.status, out.code, "ai did not help with this ticket: go on without it");
      default:
        throw retryLater("assist_unavailable", "ai did not answer: go on without it");
    }
  }

  /** Locks the ticket for a person's change, at the version they read. */
  private change(p: Principal, id: string, version: bigint | undefined, fn: (tx: Tx, t: Ticket) => Promise<Ticket>): Promise<unknown> {
    return this.tx(p, async (tx) => {
      const t = await mustLock(tx, id);
      requireUser(p);
      requireVersion(t, version);
      return brief(await fn(tx, t));
    });
  }

  @Patch("tickets/:id")
  triage(@Who() p: Principal, @Param("id", TICKET) id: string, @Body(new Zod(S.Triage)) b: S.Triage) {
    return this.change(p, id, b.version, (tx, t) =>
      tickets.triage(tx, traceOf(p), t, { priority: b.priority, addTags: b.add_tags, removeTags: b.remove_tags, language: b.language }, actorOf(p)),
    );
  }

  @Post("tickets/:id/status")
  @HttpCode(200)
  status(@Who() p: Principal, @Param("id", TICKET) id: string, @Body(new Zod(S.SetStatus)) b: S.SetStatus) {
    return this.change(p, id, b.version, (tx, t) => tickets.setStatus(tx, traceOf(p), t, b.status, actorOf(p)));
  }

  @Post("tickets/:id/assign")
  @HttpCode(200)
  assign(@Who() p: Principal, @Param("id", TICKET) id: string, @Body(new Zod(S.Assign)) b: S.Assign) {
    return this.change(p, id, b.version, (tx, t) => tickets.assign(tx, traceOf(p), p, t, b.team === undefined ? { userID: b.user_id ?? null } : { team: b.team }));
  }

  @Post("tickets/:id/messages")
  message(@Who() p: Principal, @Param("id", TICKET) id: string, @Body(new Zod(S.StaffMessage)) b: S.StaffMessage, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    return this.once(p, r, `ticket.message:${id}`, key, b, visible(id), async (tx) => {
      const t = await mustLock(tx, id);
      const out =
        b.kind === "reply"
          ? await tickets.reply(tx, traceOf(p), this.d.cfg, p, t, { body: b.body, draftedBy: b.drafted_by, status: b.status })
          : await tickets.addNote(tx, traceOf(p), this.d.cfg, p, t, { body: b.body, supersedes: b.supersedes_id, draftedBy: b.drafted_by });
      return { ticket: brief(out.ticket), message: out.message };
    });
  }

  @Post("tickets/:id/merge")
  @HttpCode(200)
  merge(@Who() p: Principal, @Param("id", TICKET) id: string, @Body(new Zod(S.Merge)) b: S.Merge) {
    return this.tx(p, async (tx) => {
      const { source, target } = await tickets.merge(tx, traceOf(p), p, id, b.into, b.version);
      return { source: brief(source), target: brief(target) };
    });
  }

  @Post("tickets/:id/macros/:macro")
  @HttpCode(200)
  macro(@Who() p: Principal, @Param("id", TICKET) id: string, @Param("macro", new Id("macro")) macro: string) {
    return this.tx(p, async (tx) => {
      const t = await mustLock(tx, id);
      requireUser(p);
      requireLive(t);
      const out = await settings.applyMacro(tx, traceOf(p), p, t, macro);
      return { ticket: brief(out.ticket), draft: out.draft };
    });
  }

  /** The command goes to orders with the ticket's row; what orders says comes back over orders.v1. */
  @Post("tickets/:id/actions")
  async action(@Who() p: Principal, @Param("id", TICKET) id: string, @Body(new Zod(S.ActionRequest)) b: S.ActionRequest, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    const out = await this.once(p, r, `ticket.action:${id}`, key, b, visible(id), async (tx) => requestAction(tx, traceOf(p), p, await mustLock(tx, id), b));
    void r.code(202);
    return out;
  }

  /**
   * Links a record. An order or a payment is linked only when its owner says it is this merchant's. No owner
   * confirms the other kinds yet, so a wrong one shows as not found in the evidence panel [OPEN].
   */
  @Post("tickets/:id/links")
  @HttpCode(200)
  async link(@Who() p: Principal, @Param("id", TICKET) id: string, @Body(new Zod(S.LinkRef)) b: S.LinkRef) {
    const seen = await asPrincipal(this.d.pool, p, async (tx) => {
      const t = await loadTicket(tx, id);
      if (t === undefined) {
        throw notFound("ticket");
      }
      requireUser(p);
      const known = b.kind === "order" ? await tx.query(`SELECT 1 FROM order_refs WHERE order_id = $1::uuid AND merchant_id = $2::uuid`, [b.ref_id, t.merchant_id]) : undefined;
      return { t, known: known?.rowCount === 1 };
    });
    if (!seen.known && (b.kind === "order" || b.kind === "payment_intent")) {
      const ctx = { tenantID: p.tenantID, merchantID: seen.t.merchant_id, correlationID: p.correlationID, principal: p };
      const out = await (b.kind === "order" ? this.d.svc.orders.get(ctx, b.ref_id) : this.d.svc.payments.get(ctx, b.ref_id));
      if (out.kind === "missing") {
        throw unprocessable("unknown_record", `the merchant has no such ${b.kind.replace("_", " ")}`);
      }
      if (out.kind !== "ok") {
        throw retryLater("owner_unavailable", "the record's owner did not answer: nothing was linked");
      }
    }
    return this.change(p, id, undefined, (tx, t) => {
      requireLive(t);
      return link(tx, traceOf(p), t, b.kind, b.ref_id, p.id, actorOf(p));
    });
  }

  @Delete("tickets/:id/links/:kind/:ref")
  @HttpCode(200)
  unlink(@Who() p: Principal, @Param("id", TICKET) id: string, @Param("kind") kind: string, @Param("ref", new Id("link")) ref: string) {
    const parsed = S.LinkRef.safeParse({ kind, ref_id: ref });
    if (!parsed.success) {
      throw notFound("link");
    }
    return this.change(p, id, undefined, (tx, t) => {
      requireLive(t);
      return unlink(tx, traceOf(p), t, parsed.data.kind, ref, p.id, actorOf(p));
    });
  }
}

// ---------------------------------------------------------------------------- the console: settings and articles

@Controller("v1/support")
export class SettingsController extends Staff {
  @Get("settings")
  all(@Who() p: Principal, @Query(new Zod(S.ForMerchant)) q: S.ForMerchant) {
    return this.read(p, async (tx) => {
      await requireSupport(tx, p, q.merchant_id);
      return settings.settingsOf(tx, q.merchant_id, this.d.cfg.mailDomain);
    });
  }

  @Post("business-hours")
  addHours(@Who() p: Principal, @Body(new Zod(S.BusinessHours)) b: S.BusinessHours) {
    return this.tx(p, (tx) => settings.saveHours(tx, traceOf(p), p, b));
  }

  @Put("business-hours/:id")
  hours(@Who() p: Principal, @Param("id", SETTING) id: string, @Body(new Zod(S.BusinessHours)) b: S.BusinessHours) {
    return this.tx(p, (tx) => settings.saveHours(tx, traceOf(p), p, b, id));
  }

  @Post("sla-policies")
  addPolicy(@Who() p: Principal, @Body(new Zod(S.SlaPolicy)) b: S.SlaPolicy) {
    return this.tx(p, (tx) => settings.savePolicy(tx, traceOf(p), p, b));
  }

  @Put("sla-policies/:id")
  policy(@Who() p: Principal, @Param("id", SETTING) id: string, @Body(new Zod(S.SlaPolicy)) b: S.SlaPolicy) {
    return this.tx(p, (tx) => settings.savePolicy(tx, traceOf(p), p, b, id));
  }

  @Post("routing-rules")
  addRule(@Who() p: Principal, @Body(new Zod(S.RoutingRule)) b: S.RoutingRule) {
    return this.tx(p, (tx) => settings.saveRule(tx, traceOf(p), p, b));
  }

  @Put("routing-rules/:id")
  rule(@Who() p: Principal, @Param("id", SETTING) id: string, @Body(new Zod(S.RoutingRule)) b: S.RoutingRule) {
    return this.tx(p, (tx) => settings.saveRule(tx, traceOf(p), p, b, id));
  }

  @Put("team-members")
  member(@Who() p: Principal, @Body(new Zod(S.TeamMember)) b: S.TeamMember) {
    return this.tx(p, (tx) => settings.saveMember(tx, traceOf(p), p, b));
  }

  @Post("macros")
  addMacro(@Who() p: Principal, @Body(new Zod(S.Macro)) b: S.Macro) {
    return this.tx(p, (tx) => settings.saveMacro(tx, traceOf(p), p, b));
  }

  @Put("macros/:id")
  macro(@Who() p: Principal, @Param("id", SETTING) id: string, @Body(new Zod(S.Macro)) b: S.Macro) {
    return this.tx(p, (tx) => settings.saveMacro(tx, traceOf(p), p, b, id));
  }

  @Post("mailboxes")
  mailbox(@Who() p: Principal, @Body(new Zod(S.Mailbox)) b: S.Mailbox, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    const may = async (tx: Tx) => {
      await requireSupport(tx, p, b.merchant_id);
      await requireMerchant(tx, b.merchant_id);
    };
    // Every mailbox gets an address of its own, so a repeat would leave a second one open.
    return this.once(p, r, `mailbox.create:${b.merchant_id}`, key, b, may, async (tx) => {
      await may(tx);
      return settings.createMailbox(tx, traceOf(p), p, b, this.d.cfg.mailDomain);
    });
  }

  @Put("mailboxes/:id")
  switchMailbox(@Who() p: Principal, @Param("id", new Id("mailbox")) id: string, @Body(new Zod(S.Active)) b: S.Active) {
    return this.tx(p, (tx) => settings.switchMailbox(tx, traceOf(p), p, id, b.active));
  }

  @Get("articles")
  articles(@Who() p: Principal, @Query(new Zod(S.ForMerchant)) q: S.ForMerchant) {
    return this.read(p, async (tx) => {
      await requireSupport(tx, p, q.merchant_id);
      return { items: await articles.listArticles(tx, q.merchant_id, 500) };
    });
  }

  @Get("articles/:id")
  article(@Who() p: Principal, @Param("id", ARTICLE) id: string) {
    return this.read(p, (tx) => articles.articleWithVersions(tx, id));
  }

  @Post("articles")
  addArticle(@Who() p: Principal, @Body(new Zod(S.NewArticle)) b: S.NewArticle) {
    return this.tx(p, (tx) => articles.createArticle(tx, traceOf(p), p, b));
  }

  @Post("articles/:id/versions")
  editArticle(@Who() p: Principal, @Param("id", ARTICLE) id: string, @Body(new Zod(S.ArticleText)) b: S.ArticleText) {
    return this.tx(p, (tx) => articles.editArticle(tx, traceOf(p), p, id, b));
  }

  @Post("articles/:id/publish")
  @HttpCode(200)
  publish(@Who() p: Principal, @Param("id", ARTICLE) id: string, @Body(new Zod(S.Publish)) b: S.Publish) {
    return this.tx(p, (tx) => articles.publishArticle(tx, traceOf(p), p, id, b.version));
  }

  @Post("articles/:id/archive")
  @HttpCode(200)
  archive(@Who() p: Principal, @Param("id", ARTICLE) id: string) {
    return this.tx(p, (tx) => articles.archiveArticle(tx, traceOf(p), p, id));
  }
}

// ---------------------------------------------------------------------------- the storefront

@Controller("v1/storefront")
export class StorefrontController {
  constructor(@Inject(DEPS) private readonly d: Deps) {}

  /** The help form. A guest leaves an address and is answered there; a customer may read the answer here. */
  @Post("tickets")
  async create(@Visitor() s: Shopper, @Body(new Zod(S.ShopperTicket)) b: S.ShopperTicket, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    if (s.customerID === null && b.email === undefined) {
      throw new ApiError(400, "invalid_request", "email: needed to answer somebody who is not signed in");
    }
    const scope = `ticket.create:${b.merchant_id}`;
    const out = await idempotent(
      (run) => asService(this.d.pool, s.tenantID, b.merchant_id, run),
      this.d.cfg.lookupKey,
      s.tenantID,
      `${scope}|customer:${s.customerID ?? "guest"}`,
      key,
      { scope, request: b },
      async () => undefined, // the scope names the customer; a guest's key is theirs alone to know
      async (tx) => {
        await requireMerchant(tx, b.merchant_id);
        const tr = traceOf(s);
        const { ticket } = await tickets.createTicket(
          tx,
          tr,
          this.d.cfg,
          { merchantID: b.merchant_id, channel: "web_form", customerID: s.customerID, email: b.email ?? null, subject: b.subject, body: b.body, language: b.language ?? null },
          customerActor(s.customerID),
        );
        if (b.order_id !== undefined) {
          await tickets.linkOwnOrder(tx, tr, ticket, b.order_id);
        }
        return wire({ id: ticket.id, number: ticket.number, created_at: ticket.created_at });
      },
    );
    return created(r, out);
  }

  /** Runs as support itself, over the merchant of the customer's own ticket; anybody else's is not there. */
  private async own<T>(c: SignedIn, id: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return asService(this.d.pool, c.tenantID, await this.merchantOf(c.tenantID, id, c.customerID), fn);
  }

  private merchantOf(tenantID: string, id: string, customerID?: string): Promise<string> {
    return asTenant(this.d.pool, tenantID, async (tx) => {
      const t = await loadTicket(tx, id);
      if (t === undefined || (customerID !== undefined && t.customer_id !== customerID)) {
        throw notFound("ticket");
      }
      return t.merchant_id;
    });
  }

  @Get("tickets")
  async list(@Customer() c: SignedIn, @Query(new Zod(S.Page)) q: S.Page) {
    return wire(await asTenant(this.d.pool, c.tenantID, (tx) => views.shopperList(tx, this.d.cfg, c.tenantID, c.customerID, q), { snapshot: true }));
  }

  @Get("tickets/:id")
  async get(@Customer() c: SignedIn, @Param("id", TICKET) id: string) {
    return wire(await this.own(c, id, (tx) => views.shopperView(tx, this.d.cfg, c.tenantID, c.customerID, id)));
  }

  @Post("tickets/:id/messages")
  async write(@Customer() c: SignedIn, @Param("id", TICKET) id: string, @Body(new Zod(S.ShopperMessage)) b: S.ShopperMessage, @Headers("idempotency-key") key: string | undefined, @Res({ passthrough: true }) r: FastifyReply) {
    const merchant = await this.merchantOf(c.tenantID, id, c.customerID);
    const scope = `ticket.message:${id}`;
    const out = await idempotent(
      (run) => asService(this.d.pool, c.tenantID, merchant, run),
      this.d.cfg.lookupKey,
      c.tenantID,
      `${scope}|customer:${c.customerID}`,
      key,
      { scope, request: b },
      async () => undefined, // the scope already names this customer
      async (tx) => {
        const { ticket, message } = await tickets.customerWrote(
          tx,
          traceOf(c),
          this.d.cfg,
          id,
          { customerID: c.customerID, email: await views.requesterEmail(tx, this.d.cfg, c.tenantID, id), subject: await views.subjectOf(tx, this.d.cfg, c.tenantID, id), body: b.body },
          "web_form",
          customerActor(c.customerID),
        );
        // Another ticket than the one written to when that was merged, or closed too long ago.
        return wire({ ticket_id: ticket.id, number: ticket.number, message_id: message.id, created_at: message.created_at });
      },
    );
    return created(r, out);
  }

  @Post("tickets/:id/csat")
  @HttpCode(204)
  async rate(@Customer() c: SignedIn, @Param("id", TICKET) id: string, @Body(new Zod(S.Csat)) b: S.Csat): Promise<void> {
    await this.own(c, id, (tx) => answerCsat(tx, traceOf(c), this.d.cfg, id, b, customerActor(c.customerID)));
  }

  /** From the link in the message dispatcher sent: the token names the ticket, and nothing about it is shown. */
  @Post("csat")
  @HttpCode(204)
  async rateByToken(@Visitor() s: Shopper, @Body(new Zod(S.CsatByToken)) b: S.CsatByToken): Promise<void> {
    const id = readTicketToken(this.d.cfg.lookupKey, "csat", s.tenantID, b.token);
    if (id === undefined) {
      throw notFound("ticket");
    }
    await asService(this.d.pool, s.tenantID, await this.merchantOf(s.tenantID, id), (tx) => answerCsat(tx, traceOf(s), this.d.cfg, id, b, customerActor(null)));
  }

  @Get("articles")
  async articles(@Visitor() s: Shopper, @Query(new Zod(S.ArticleSearch)) q: S.ArticleSearch) {
    const found = await asService(this.d.pool, s.tenantID, q.merchant_id, (tx) => articles.searchArticles(tx, q.merchant_id, q.locale, q.q, q.limit), { snapshot: true });
    return wire({ items: found.map(({ body, ...a }) => ({ ...a, excerpt: body.slice(0, 200) })) });
  }

  @Get("articles/:slug")
  async article(@Visitor() s: Shopper, @Param("slug") slug: string, @Query(new Zod(S.ArticleRead)) q: S.ArticleRead) {
    return wire(await asService(this.d.pool, s.tenantID, q.merchant_id, (tx) => articles.publishedArticle(tx, q.merchant_id, q.locale, slug), { snapshot: true }));
  }
}

// ---------------------------------------------------------------------------- internal

/** One token opens every internal route, so what each caller may do is checked by name as well. */
function only(s: ServiceCaller, ...allowed: string[]): void {
  if (!allowed.includes(s.service)) {
    throw forbidden(`${s.service} may not call this`);
  }
}

@Controller("internal/v1")
export class InternalController {
  constructor(@Inject(DEPS) private readonly d: Deps) {}

  /** The conversation for a draft, as the agent who asked for it: ai sees no ticket that person could not. */
  @Get("tickets/:id/thread")
  async thread(@Service() s: ServiceCaller, @Param("id", TICKET) id: string, @Headers("x-on-behalf-of") user: string | undefined) {
    only(s, "ai");
    if (user === undefined || !UUID_RE.test(user)) {
      throw new ApiError(400, "invalid_request", "send X-On-Behalf-Of: the user the draft is for");
    }
    return wire(
      await asPrincipal(this.d.pool, { tenantID: s.tenantID, type: "user", id: user }, (tx) => views.aiView(tx, this.d.cfg, s.tenantID, s.merchantID, id), { snapshot: true }),
    );
  }

  @Get("articles")
  async articles(@Service() s: ServiceCaller, @Query(new Zod(S.ArticleSearch.omit({ merchant_id: true }))) q: Omit<S.ArticleSearch, "merchant_id">) {
    only(s, "ai");
    const found = await asService(this.d.pool, s.tenantID, s.merchantID, (tx) => articles.searchArticles(tx, s.merchantID, q.locale, q.q, q.limit), { snapshot: true });
    return wire({ items: found });
  }

  @Get("tickets/:id")
  async ticket(@Service() s: ServiceCaller, @Param("id", TICKET) id: string) {
    only(s, "dispatcher");
    return wire(await asService(this.d.pool, s.tenantID, s.merchantID, (tx) => views.dispatcherView(tx, this.d.cfg, s.tenantID, s.merchantID, id), { snapshot: true }));
  }
}

export const CONTROLLERS = [ProbeController, TicketController, SettingsController, StorefrontController, InternalController];
