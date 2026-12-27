# edge

The one door to the services from outside. It signs people in for the browser, finds out from
platform who is calling, and forwards the requests it knows to the services, which stay on a private
network. It also serves the [console](../../apps/console/README.md)'s files. It decides nothing about
money or roles: that stays with the service that owns the data. For shoppers it has a second, smaller
door, used by the [storefront](../../apps/storefront/README.md).

Spec: ADR-002, Part 05 §5.2. TypeScript (Node ≥ 24, Fastify, undici, openid-client); Redis for
sessions, nothing else stored.

## How it works

```
browser ──GET /auth/sign-in──▶ OIDC provider (code flow, PKCE, state, nonce) ──▶ /auth/callback
        ◀── __Host- cookie: a random id; tokens stay here, encrypted, in Redis
browser ──/api/v1/… + cookie──▶ edge ──/v1/authn──▶ platform: who is this, in which tenant?
program ──/api/v1/… + bearer──▶      ──X-Principal-* + gateway token──▶ the route's service
shop    ──/api/v1/storefront/… + X-Shop──▶ edge ──/v1/shops/{handle}──▶ platform: which merchant?
                                                ──X-Tenant-Id, X-Merchant-Id──▶ the route's service
```

## What it guarantees

| Rule | How |
|---|---|
| Only known routes are public | `src/routes.ts` lists every method and path; anything else is 404. Platform's operator API and `/v1/authn` are left out on purpose. |
| A caller cannot say who they are | Identity headers are set here from platform's answer, on every request; request headers pass by an allowlist. Each service has its own gateway token. |
| A shopper is nobody of the staff | The shop's door takes no staff session and no key, reads the tenant and merchant from platform by the shop's handle, and passes on neither identity nor cookies. It leads to shopper routes only, and no other request reaches those. A guest's carts and checkouts are opened by their own tokens. |
| A customer is who platform says | A signed-in shopper shows `X-Customer-Token`. Platform is asked whose it is on every request that depends on it, and only its answer becomes `X-Customer-Id`. A session that is over is a 401 `session_over`, not a guest. |
| One stranger can only ask so often | Opening carts and checkouts, trying codes, paying and signing in are limited per address and minute (429); an IPv6 address counts with its /64. |
| The page never holds a token that opens the API | The cookie is an HttpOnly, SameSite=Lax random id. Redis has its hash as the key and the tokens under AES-256-GCM, so neither a copy of Redis nor a script in the page yields a usable token. Tokens are renewed by one request at a time. The provider's sign-out address, which the page is given when the session has ended, names the person by their ID token, as OpenID Connect asks. |
| Another site cannot act for the reader | Writes with a cookie need `Origin` to be this origin. Reads with one are refused when the browser says (`Sec-Fetch-Site`) that another site caused them, since some are recorded in the reader's name. The CSP allows this origin's files only and no framing. |
| A lost answer is not called a failure | A service that was never reached is 503. A write that was sent and not answered is 504 `outcome_unknown`: it may have been done. Nothing is retried here. |
| Sessions end | After an hour without use, twelve hours in all, on sign-out (here and at the provider), and when the provider refuses to renew. |

## Routes of its own

| | |
|---|---|
| `GET /auth/sign-in?return_to=` | to the provider, and back to a path of this origin |
| `GET /auth/callback` | from the provider; a failure returns to `/?sign_in=expired` or `failed` |
| `POST /auth/sign-out` | ends the session; answers `{sign_out_url}`, where the provider's ends |
| `/api/v1/…` | the services. `X-Tenant-Slug` picks a tenant for somebody in several |
| `/api/v1/storefront/…` | the shop API; `X-Shop: <handle>` says which shop. `GET …/shop` is its name and currency |
| `GET /healthz`, `GET /readyz` | 204 while it runs; while Redis answers |

A 401 says which: `signed_out`, `tenant_required` (with `tenants`), or `unauthenticated` (signed in,
member of nothing).

## Configuration

| Variable | |
|---|---|
| `EDGE_PUBLIC_URL` | the origin people use; `https` unless it is localhost |
| `EDGE_HTTP_HOST`, `EDGE_HTTP_PORT` | listen address |
| `EDGE_REDIS_URL` | sessions |
| `EDGE_SESSION_KEY` | 32 random bytes, hex or base64 |
| `EDGE_SESSION_IDLE`, `EDGE_SESSION_MAX` | `1h`, `12h` |
| `EDGE_OIDC_ISSUER`, `EDGE_OIDC_CLIENT_ID`, `EDGE_OIDC_CLIENT_SECRET`, `EDGE_OIDC_SCOPES` | the provider |
| `EDGE_OIDC_DISCOVERY_URL` | when the provider is reached by another address than its issuer; its answer must still name the issuer |
| `EDGE_{PLATFORM,RECON,EXCEPTIONS,INGESTION,AI,CATALOG,PRICING,INVENTORY,CHECKOUT,ORDERS,SUPPORT,DISPATCHER,FULFILMENT,ANALYTICS}_URL`, `…_GATEWAY_TOKEN` | the services; all but platform may be left out, and their routes then answer 503 `not_configured` |
| `EDGE_STOREFRONT_TOKEN` | a storefront that sends it as `X-Storefront-Token` is believed when it names the shopper in `X-Shopper-Address`; when it names nobody, limiting its shoppers is its own affair, but for signing in |
| `EDGE_SHOPPER_STARTS_PER_MINUTE`, `EDGE_SHOPPER_ASKS_PER_MINUTE` | carts and checkouts, `30`; quotes, bag lines and payments, `300` |
| `EDGE_SHOPPER_SIGN_INS_PER_MINUTE` | passwords tried and links asked for, `20`; ten times that for all together when a storefront does not name its shoppers |
| `EDGE_STATIC_DIR` | the console's files; the image sets it |
| `EDGE_TRUSTED_PROXIES` | how many proxies in front may name the client's address |
| `LOG_LEVEL` | `info` |
| `EDGE_MAX_UPLOAD_BYTES` | largest import |

## Tests

`scripts/integration.sh` type-checks and runs unit and integration tests in containers: a real Redis,
a fake OpenID provider that signs tokens, and fake services. The [stack](../../deploy/compose/README.md)
runs it with the real ones.

## Open

- Rate limits per caller and per route: today only platform's own limits apply, and each started
  sign-in keeps an entry in Redis for ten minutes. Put a limit on `/auth/sign-in` in front of it.
- `/v1/authn` is asked on every request. Caching it would make a revoked role or key work a little
  longer, which wants a decision, not a default.
- Signing out by the provider (back-channel logout) is not received; such a session ends at the next
  renewal.
- The shoppers' limits are counted in each instance, and reads have none: a flood is for what stands in
  front of the edge. Carts and sessions share one Redis in the demo stack; give each its own.
- A rate does not keep goods from being hoarded: one unpaid checkout can hold all there is of a variant
  until it expires, and then another. That wants a cap on what one shopper may hold.
- Carts and checkouts are opened by tenant and token, not by shop: whoever holds a cart of a shop that
  was closed can still finish it through another shop of the same tenant.
- The staff's routes of dispatcher, checkout and fulfilment, and those of support's mailboxes and
  articles, come with their screens.
