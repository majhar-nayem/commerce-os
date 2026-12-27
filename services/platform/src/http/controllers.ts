// The platform API (WF-02, WF-03, WF-04, WF-15). Controllers are thin: they validate, open the
// caller's tenant transaction and hand over to the domain functions, which check authority against
// platform's own role bindings and write state, replica events and audit entries together.
import { Body, Controller, Get, Head, Header, Headers, HttpCode, Inject, Param, Patch, Post, Query, Res } from "@nestjs/common";
import { inTenant, type Pool, type Tx } from "@commerceos/runtime";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import * as audit from "../audit.js";
import type { Authenticator } from "../authn.js";
import { Accounts, type Shopper, type SignedIn } from "../customers/accounts.js";
import * as C from "../customers/schemas.js";
import type { Config } from "../config.js";
import { ApiError, notFound, UUID_RE, type Operator, type Principal } from "../model.js";
import { createTenant, type Authority } from "../operator.js";
import * as people from "../people.js";
import * as S from "../schemas.js";
import * as tenancy from "../tenancy.js";
import { CustomerOf, Info, OperatorOf, ServiceOf, ShopperOf, Who, Zod, type RequestInfo } from "./context.js";

export const POOL = Symbol("pool");
export const CONFIG = Symbol("config");
export const AUTHN = Symbol("authenticator");
export const READY = Symbol("ready");
export const ACCOUNTS = Symbol("accounts");

abstract class TenantController {
  constructor(@Inject(POOL) protected readonly pool: Pool) {}

  protected tx<T>(p: Principal, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return inTenant(this.pool, p.tenantID, fn);
  }
}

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

@Controller("v1/operator")
export class OperatorController {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: Config,
  ) {}

  @Post("tenants")
  async create(
    @OperatorOf() o: { op: Operator; authority: Authority },
    @Body(new Zod(S.CreateTenant)) body: S.CreateTenant,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const out = await createTenant(this.pool, o.op, body, this.cfg.invitationTtlMs, o.authority);
    void reply.code(out.created ? 201 : 200);
    return out;
  }
}

@Controller("v1")
export class EdgeController {
  constructor(@Inject(AUTHN) private readonly authn: Authenticator) {}

  /** ext_authz: 204 with the identity headers the edge forwards, or a 401 problem. */
  @Get("authn")
  @Head("authn")
  @HttpCode(204)
  async check(@Res({ passthrough: true }) reply: FastifyReply): Promise<void> {
    const req = reply.request;
    const slug = req.headers["x-tenant-slug"];
    const id = await this.authn.authenticate(req.headers.authorization, typeof slug === "string" && slug !== "" ? slug : undefined);
    void reply.header("X-Tenant-Id", id.tenantID).header("X-Principal-Type", id.type).header("X-Principal-Id", id.id).header("Cache-Control", "no-store");
  }

  @Post("invitations/accept")
  @HttpCode(200)
  async accept(@Info() info: RequestInfo, @Body(new Zod(S.AcceptInvitation)) body: S.AcceptInvitation, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.authn.acceptInvitation(body.token, reply.request.headers.authorization, info);
  }
}

@Controller("v1/tenant")
export class TenantSettingsController extends TenantController {
  @Get()
  get(@Who() p: Principal) {
    return this.tx(p, (tx) => tenancy.getTenant(tx, p));
  }

  @Patch()
  update(@Who() p: Principal, @Body(new Zod(S.UpdateTenant)) body: S.UpdateTenant) {
    return this.tx(p, (tx) => tenancy.updateTenant(tx, p, body));
  }
}

@Controller("v1/me")
export class MeController extends TenantController {
  @Get()
  me(@Who() p: Principal) {
    return this.tx(p, (tx) => tenancy.whoAmI(tx, p));
  }
}

@Controller("v1/merchants")
export class MerchantController extends TenantController {
  @Post()
  create(@Who() p: Principal, @Body(new Zod(S.CreateMerchant)) body: S.CreateMerchant) {
    return this.tx(p, (tx) => tenancy.createMerchant(tx, p, body));
  }

  @Get()
  list(@Who() p: Principal) {
    return this.tx(p, (tx) => tenancy.listMerchants(tx, p));
  }

  @Get(":id")
  get(@Who() p: Principal, @Param("id") id: string) {
    return this.tx(p, (tx) => tenancy.getMerchant(tx, p, id));
  }

  @Patch(":id")
  update(@Who() p: Principal, @Param("id") id: string, @Body(new Zod(S.UpdateMerchant)) body: S.UpdateMerchant) {
    return this.tx(p, (tx) => tenancy.updateMerchant(tx, p, id, body));
  }

  @Get(":id/members")
  members(@Who() p: Principal, @Param("id") id: string) {
    return this.tx(p, (tx) => tenancy.listMembers(tx, p, id));
  }

  @Post(":id/accounts")
  register(@Who() p: Principal, @Param("id") id: string, @Body(new Zod(S.CreateAccount)) body: S.CreateAccount) {
    return this.tx(p, (tx) => tenancy.registerAccount(tx, p, id, body));
  }

  @Get(":id/accounts")
  accounts(@Who() p: Principal, @Param("id") id: string) {
    return this.tx(p, (tx) => tenancy.listAccounts(tx, p, id));
  }
}

/** For the edge: the shop a visitor names, before there is anybody to authorize. */
@Controller("v1/shops")
export class ShopController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get(":handle")
  get(@Param("handle") handle: string) {
    return tenancy.shopByHandle(this.pool, handle);
  }
}

@Controller("v1/accounts")
export class AccountController extends TenantController {
  @Post(":id/disable")
  @HttpCode(200)
  disable(@Who() p: Principal, @Param("id") id: string, @Body(new Zod(S.VersionOnly)) body: S.VersionOnly) {
    return this.tx(p, (tx) => tenancy.setAccountStatus(tx, p, id, body.version, "disabled"));
  }

  @Post(":id/enable")
  @HttpCode(200)
  enable(@Who() p: Principal, @Param("id") id: string, @Body(new Zod(S.VersionOnly)) body: S.VersionOnly) {
    return this.tx(p, (tx) => tenancy.setAccountStatus(tx, p, id, body.version, "active"));
  }
}

@Controller("v1/users")
export class UserController extends TenantController {
  constructor(@Inject(POOL) pool: Pool, @Inject(CONFIG) private readonly cfg: Config) {
    super(pool);
  }

  @Post()
  invite(@Who() p: Principal, @Body(new Zod(S.InviteUser)) body: S.InviteUser) {
    return this.tx(p, (tx) => people.inviteUser(tx, p, body, this.cfg.invitationTtlMs));
  }

  @Get()
  list(@Who() p: Principal) {
    return this.tx(p, (tx) => people.listUsers(tx, p));
  }

  @Post(":id/invitation")
  reissue(@Who() p: Principal, @Param("id") id: string) {
    return this.tx(p, (tx) => people.reissueInvitation(tx, p, id, this.cfg.invitationTtlMs));
  }

  @Post(":id/disable")
  @HttpCode(200)
  disable(@Who() p: Principal, @Param("id") id: string) {
    return this.tx(p, (tx) => people.disableUser(tx, p, id));
  }
}

const BindingQuery = z.strictObject({ principal_type: z.string().optional(), principal_id: z.string().optional() });

@Controller("v1/role-bindings")
export class RoleBindingController extends TenantController {
  @Post()
  grant(@Who() p: Principal, @Body(new Zod(S.Grant)) body: S.Grant) {
    return this.tx(p, (tx) => people.grant(tx, p, body));
  }

  @Get()
  list(@Who() p: Principal, @Query(new Zod(BindingQuery)) q: z.infer<typeof BindingQuery>) {
    return this.tx(p, (tx) => people.listBindings(tx, p, q));
  }

  @Post(":id/revoke")
  @HttpCode(200)
  revoke(@Who() p: Principal, @Param("id") id: string) {
    return this.tx(p, (tx) => people.revoke(tx, p, id));
  }
}

@Controller("v1/api-keys")
export class ApiKeyController extends TenantController {
  constructor(@Inject(POOL) pool: Pool, @Inject(CONFIG) private readonly cfg: Config) {
    super(pool);
  }

  @Post()
  create(@Who() p: Principal, @Body(new Zod(S.CreateApiKey)) body: S.CreateApiKey, @Res({ passthrough: true }) reply: FastifyReply) {
    void reply.header("Cache-Control", "no-store");
    return this.tx(p, (tx) => people.createApiKey(tx, p, body, this.cfg.apiKeyEnv, this.cfg.apiKeyPepper, new Date()));
  }

  @Get()
  list(@Who() p: Principal) {
    return this.tx(p, (tx) => people.listApiKeys(tx, p));
  }

  @Post(":id/revoke")
  @HttpCode(200)
  revoke(@Who() p: Principal, @Param("id") id: string) {
    return this.tx(p, (tx) => people.revokeApiKey(tx, p, id));
  }
}

const AuditQuery = z.strictObject({
  actor_type: z.string().max(20).optional(),
  actor_id: z.string().max(200).optional(),
  subject_type: z.string().max(40).optional(),
  subject_id: z.string().max(200).optional(),
  action: z.string().max(120).optional(),
  service: z.string().max(40).optional(),
  merchant_id: z.string().max(36).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  before_seq: z.string().max(20).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .pipe(z.number().max(200))
    .optional(),
});
const VerifyQuery = z.strictObject({ from_seq: z.string().regex(/^[1-9][0-9]{0,18}$/).transform(BigInt).optional() });

@Controller("v1/audit")
export class AuditController extends TenantController {
  @Get()
  list(@Who() p: Principal, @Query(new Zod(AuditQuery)) q: z.infer<typeof AuditQuery>) {
    return this.tx(p, (tx) => audit.listAudit(tx, p, q));
  }

  @Get("verify")
  verify(@Who() p: Principal, @Query(new Zod(VerifyQuery)) q: z.infer<typeof VerifyQuery>) {
    return inTenant(this.pool, p.tenantID, (tx) => audit.verifyChain(tx, p, q.from_seq), { snapshot: true });
  }
}

const addressID = (id: string): string => {
  if (!UUID_RE.test(id)) {
    throw notFound("address");
  }
  return id;
};

/** Shoppers' accounts (WF-20). What it answers opens an account or names a person: nobody keeps a copy. */
@Controller("v1/storefront")
export class ShopperController {
  constructor(@Inject(ACCOUNTS) private readonly found: Accounts | undefined) {}

  private get accounts(): Accounts {
    if (this.found === undefined) {
      throw new ApiError(503, "accounts_unavailable", "this installation keeps no shoppers' accounts");
    }
    return this.found;
  }

  /** For the edge: whose session a token is. */
  @Get("authn")
  @HttpCode(204)
  @Header("Cache-Control", "no-store")
  async authn(@ShopperOf() s: Shopper, @Headers("x-customer-token") token: string | undefined, @Query(new Zod(C.Shop)) q: { merchant_id: string }, @Res({ passthrough: true }) reply: FastifyReply): Promise<void> {
    void reply.header("X-Customer-Id", await this.accounts.whose(s, q.merchant_id, token));
  }

  @Post("account/links")
  @HttpCode(202)
  async askLink(@ShopperOf() s: Shopper, @Body(new Zod(C.AskLink)) b: C.AskLink) {
    await this.accounts.askLink(s, b);
    return { sent: true };
  }

  @Post("account/links/look")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  lookLink(@ShopperOf() s: Shopper, @Body(new Zod(C.LookLink)) b: C.LookLink) {
    return this.accounts.lookLink(s, b);
  }

  @Post("account/links/use")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  useLink(@ShopperOf() s: Shopper, @Body(new Zod(C.UseLink)) b: C.UseLink) {
    return this.accounts.useLink(s, b);
  }

  @Post("account/sessions")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  signIn(@ShopperOf() s: Shopper, @Body(new Zod(C.SignIn)) b: C.SignIn) {
    return this.accounts.signIn(s, b);
  }

  @Post("account/sign-out")
  @HttpCode(200)
  async signOut(@ShopperOf() s: Shopper, @Body(new Zod(C.SignOut)) b: C.SignOut) {
    await this.accounts.signOut(s, b);
    return { signed_out: true };
  }

  @Get("account")
  @Header("Cache-Control", "no-store")
  get(@CustomerOf() s: SignedIn) {
    return this.accounts.profile(s);
  }

  @Post("account/profile")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  update(@CustomerOf() s: SignedIn, @Body(new Zod(C.Profile)) b: C.Profile) {
    return this.accounts.updateProfile(s, b);
  }

  @Post("account/password")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  password(@CustomerOf() s: SignedIn, @Body(new Zod(C.Password)) b: C.Password) {
    return this.accounts.changePassword(s, b);
  }

  @Post("account/addresses")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  add(@CustomerOf() s: SignedIn, @Body(new Zod(C.Address)) b: C.Address) {
    return this.accounts.saveAddress(s, b);
  }

  @Post("account/addresses/:id")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  replace(@CustomerOf() s: SignedIn, @Param("id") id: string, @Body(new Zod(C.Address)) b: C.Address) {
    return this.accounts.saveAddress(s, b, addressID(id));
  }

  @Post("account/addresses/:id/remove")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  remove(@CustomerOf() s: SignedIn, @Param("id") id: string) {
    return this.accounts.removeAddress(s, addressID(id));
  }
}

/** For dispatcher, at the moment it sends (CU-1): the event it heard of holds no address and no link. */
@Controller("internal/v1/customer-links")
export class LinkController {
  constructor(@Inject(ACCOUNTS) private readonly accounts: Accounts | undefined) {}

  @Get(":id")
  @Header("Cache-Control", "no-store")
  get(@ServiceOf() c: { tenantID: string; merchantID: string }, @Param("id") id: string) {
    if (this.accounts === undefined || !UUID_RE.test(id)) {
      throw notFound("link");
    }
    return this.accounts.letter(c.tenantID, c.merchantID, id);
  }
}

export const CONTROLLERS = [
  ProbeController,
  OperatorController,
  EdgeController,
  MeController,
  TenantSettingsController,
  MerchantController,
  ShopController,
  AccountController,
  UserController,
  RoleBindingController,
  ApiKeyController,
  AuditController,
  ShopperController,
  LinkController,
];
