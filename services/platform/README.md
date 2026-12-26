# platform

Who is who, and what happened. Platform owns tenants, merchants and the provider-account registry,
users, roles and API keys, and the audit chain that every service can write to (platform, support, exceptions,
recon and ingestion do so far). The edge asks it who is
calling on every request; every other service keeps a replica of the tenancy facts it publishes
instead of deciding authority on its own; and every audited action becomes an entry
in a per-tenant, hash-chained log where an edited, removed or inserted entry is detected.

Spec: Part 05 §5.4 (INV-T-1..7, INV-A-1..3), WF-02 (tenant bootstrap), WF-03 (merchants and
accounts), WF-04 (users, roles and keys), WF-15 (audit), ADR-002, schema `db/platform/`. TypeScript
(Node ≥ 24, NestJS on Fastify, pg, `jose`, `@platformatic/kafka`); outbox, inbox and relay through
the shared [`@commerceos/runtime`](../../libs/ts/runtime); events through the generated
[contracts](../../contracts/gen/ts).

## How it works

```
operator ──POST /v1/operator/tenants (bootstrap or operator token)──▶ tenant + invited admin + invitation (shown once)
admin ──sign in at the OIDC provider──▶ POST /v1/invitations/accept {token} ──▶ identity bound, user active

client ──▶ edge ──GET /v1/authn (Authorization, X-Tenant-Slug)──▶ platform
                 ◀── 204 X-Tenant-Id / X-Principal-Type / X-Principal-Id ──   (or 401; 503 while the OIDC keys cannot be fetched)
           edge ──request + identity headers + gateway token──▶ any service

any change ──one tx──▶ state + outbox: platform.tenancy.v1 (full state, versioned) ──▶ every service's replica
                                       platform.audit.v1  (AuditRecorded)
every service ──AuditRecorded──▶ platform.audit.v1 ──▶ audit writer: inbox, chain head lock, seq+1,
                                                        hash = SHA-256(prev ‖ canonical entry)
GET /v1/audit/verify ──recompute every hash, links, sequence and the head──▶ ok, or the first break
```

## What it guarantees

| Invariant | How |
|---|---|
| Tenant isolation (INV-T-1) | All tenant work runs as `app_rw` under forced RLS keyed on `app.tenant_id`. Sign-in needs three cross-tenant reads (a tenant by slug, a user by OIDC identity, an invitation by token hash); each is a narrow `SECURITY DEFINER` function returning only what sign-in needs. The outbox relay is the only other cross-tenant reader (`svc_maintenance`). |
| A provider account belongs to one tenant (INV-T-4) | A unique key on `(tenant, provider, external account)`; a duplicate answers 409 `account_exists` with the existing account's id. Money accounts need a currency and an IANA settlement zone; an unknown zone is 422 with examples. |
| A tenant always has an admin (INV-T-5) | A deferred constraint trigger checks at commit, after locking the tenant row (two sessions removing different admins cannot both succeed), so a transaction may swap admins. Revoking, or disabling, the last tenant-wide admin is 409 `last_admin`. |
| Nobody grants more than they hold (INV-T-6) | Every role has a rank. Granting (and revoking) a role needs admin over the same scope and a role ranked no higher than the highest the actor holds there; an API key's roles obey the same rule for its creator. A merchant-scoped admin manages that merchant only; users and the audit log need a tenant-wide admin. |
| Secrets are shown once (INV-T-7) | API keys are `cos_<env>_<id>_<secret>`: the id is stored to find the key, the secret only as HMAC-SHA256 under a server-side pepper (so a stolen database alone cannot test a guess), compared in constant time, and the comparison runs even for an unknown id. Invitation tokens are 32 random bytes stored as SHA-256, single use, 72 hours, replaced when re-issued, and accepted only with a sign-in whose verified e-mail is the invited address (so a leaked token alone does not make someone that user). Neither is ever logged or listed. |
| Revocation takes effect at the next request | `/v1/authn` checks the user, the key and the tenant on every call (no cache yet), so a disabled user, a revoked or expired key or a suspended tenant is refused immediately, not when a token expires. OIDC tokens are verified against the provider's JWKS: issuer, audience, expiry and an asymmetric algorithm. |
| Every action is recorded (INV-A-1) | Every state change writes its audit request in the same transaction as the change, through the outbox (`auditRow` in `libs/ts/runtime`, `outbox.AuditEvent` in `libs/go/outbox`), and what the writer would skip is refused there, with the change. Services publish on their own, so entries are chained as they arrive: `occurred_at` says when each thing happened. An identity refused because it is already bound is recorded too. Entries name people and keys by id: no e-mail address enters the chain. |
| Changes to the record are detected (INV-A-2) | `app_rw` may only insert audit rows, and triggers make the database refuse any entry that is not the head's next one (`seq = last_seq + 1`, linked to the head's hash) and any head that skips, rewinds or points at a hash that was not appended. Each entry's hash covers the previous one and a canonical form of every field (times in microsecond UTC text, addresses and JSON exactly as PostgreSQL stores them, read back before hashing). The verifier recomputes every hash in the process, checks each link and the sequence, and compares the end of the chain with its head, so an edited, deleted, inserted or reordered entry, or a removed tail, is found; tests tamper as a superuser and see each one. Verification runs in one read-only snapshot, so entries appended meanwhile are not mistaken for tampering, and one at a time per tenant (429 otherwise). A superuser who rewrites a whole chain and its head consistently is not detected yet (see Open). |
| A service records only its own actions (INV-A-3) | The writer accepts an entry only when its action's first segment is the service that published it (`exceptions.*` from `exceptions`). The publishing service is what the envelope says, so this rests on the broker letting each service produce only as itself (per-service ACLs on `platform.audit.v1`; see Open). A NUL in the details, which jsonb cannot hold, is replaced rather than dropping the entry. Anything malformed (unknown actor type, non-IP address, details over 16 KiB or not a JSON object, a time outside 2000–2099) is logged and skipped as poison; any other failure is retried, holding the partition, because a lost entry would be a silent gap. |
| Exactly-once entries | Inbox per consumer in the same transaction as the append, offsets committed after it, so a redelivered request is appended once. Partitions for the current month and the next two exist before an append (`ensure_audit_partitions`). |
| Idempotent bootstrap (WF-02) | The same slug and admin returns the existing tenant (200, no new invitation); another admin is 409 `tenant_slug_conflict`. The bootstrap token creates the first tenant and is spent in the same transaction; after that only the operator token creates tenants, unless the operator re-enables bootstrap. |

## API

Tenant routes take the identity the edge asserted (`X-Gateway-Token`, `X-Tenant-Id`,
`X-Principal-Type`, `X-Principal-Id`, optional `X-Correlation-Id`, `X-Client-Ip`), checked on the
matched route before the body is read; authority comes from platform's own role bindings. Strict JSON
bodies, minor units as integers or decimal strings, optimistic `version`, RFC 9457 errors.

| | | Who |
|---|---|---|
| `POST /v1/operator/tenants` `{slug, name, admin_email, admin_display_name?}` | 201 created (invitation token once) or 200 existing | operator or bootstrap token |
| `GET /v1/authn` | 204 + identity headers; `X-Tenant-Slug` picks the tenant for a person in several | the edge (gateway token) |
| `POST /v1/invitations/accept` `{token}` + OIDC bearer | binds the identity, activates the user | the edge (gateway token) |
| `GET`, `PATCH /v1/tenant` | tolerance ceilings, rule approval, retention | any role / tenant admin |
| `GET /v1/me` | the caller, their tenant and the roles they hold | anyone signed in |
| `POST`, `GET /v1/merchants`, `GET`, `PATCH /v1/merchants/{id}` | approval thresholds are set by a tenant admin only | tenant admin / any role on it / its admin |
| `GET /v1/shops/{handle}` | the merchant behind a shop's handle (`shop_handle` of a merchant): ids, name and currency; 404 unless it is active | the edge (gateway token) |
| `GET /v1/merchants/{id}/members` | who holds a role on it: id, name and roles, no e-mail address | any role on it |
| `POST`, `GET /v1/merchants/{id}/accounts`, `POST /v1/accounts/{id}/disable` / `enable` | | admin or integrator of the merchant |
| `POST`, `GET /v1/users`, `POST /v1/users/{id}/invitation`, `POST /v1/users/{id}/disable` | disable revokes every binding | tenant admin |
| `POST`, `GET /v1/role-bindings`, `POST /v1/role-bindings/{id}/revoke` | | admin over the scope (INV-T-6) |
| `POST`, `GET /v1/api-keys`, `POST /v1/api-keys/{id}/revoke` | key shown once, `Cache-Control: no-store`; expiry at most a year | admin or integrator |
| `GET /v1/audit?actor_type=&actor_id=&subject_type=&subject_id=&action=&merchant_id=&from=&to=&limit=&before_seq=` | newest first, keyset by `seq`; an id needs its type | tenant admin |
| `GET /v1/audit/verify?from_seq=` | up to 100 000 entries per call (`next_from_seq` continues); one at a time per tenant | tenant admin |

## Running

| Variable | |
|---|---|
| `PLATFORM_MODE` | `api`, `audit-writer` or `all` (default) |
| `PLATFORM_DATABASE_URL` | login in `app_rw` |
| `PLATFORM_MAINT_DATABASE_URL` | login in `svc_maintenance` (outbox relay) |
| `PLATFORM_KAFKA_BROKERS` | relay and audit writer; empty disables both (required with `audit-writer`) |
| `PLATFORM_GATEWAY_TOKEN` | required, at least 32 characters and different from the operator and bootstrap tokens (`PLATFORM_INSECURE_NO_GATEWAY_TOKEN=true` only with `NODE_ENV=development` or `test`) |
| `PLATFORM_OPERATOR_TOKEN`, `PLATFORM_BOOTSTRAP_TOKEN`, `PLATFORM_BOOTSTRAP_REENABLED` | at least 32 characters each; empty disables that path |
| `PLATFORM_API_KEY_PEPPER` | 32+ random bytes, hex or base64; rotating it invalidates every key |
| `PLATFORM_API_KEY_ENV` | the `<env>` in new keys: `live` (default), `test` |
| `PLATFORM_OIDC_ISSUER`, `PLATFORM_OIDC_AUDIENCE`, `PLATFORM_OIDC_JWKS_URL` | the identity provider; JWKS defaults to `<issuer>/.well-known/jwks.json`; https in production |
| `PLATFORM_OIDC_INVITATION_EMAIL` | `required` (default): accepting an invitation needs the token's verified `email` claim to be the invited address; `off` for providers whose access tokens carry no `email` claim (several put it only in the ID token): with `required` nobody can accept an invitation there, the first admin included. E-mail addresses are compared with ASCII-only case folding. |
| `PLATFORM_INVITATION_TTL` | `72h` |

```bash
pnpm install && pnpm build && pnpm --filter @commerceos/platform test   # unit tests
services/platform/scripts/integration.sh   # PostgreSQL 18, real migrations, RLS on, fake OIDC provider
docker build -f services/platform/Dockerfile -t commerceos/platform .
```

## Open

- A shop handle that was given up is free for any tenant at once. A storefront or a link still using it
  would open the other shop: reserve given-up handles for a while before offering this to strangers.
- Customers and erasure (S8) come in a later platform change.
- Mapping identity-provider groups to roles, time-boxed grants and an auditor role (read the audit
  log without admin).
- Invitations are returned to the caller; sending them by e-mail comes with dispatcher. Restricting
  invitations to a tenant's e-mail domains is not enforced.
- `/v1/authn` reads the database on every request; a short cache with revocation events would cut
  that load without delaying revocation by more than its lifetime. `last_used_at` is written at most
  once a minute per key.
- Exporting the audit log for a period (asynchronous, signed) and anchoring chain heads outside the
  database, so that a superuser who rewrites a whole chain consistently is detected too.
- Who may publish audit requests is the broker's to enforce today (per-service producer ACLs); a
  signed envelope or the producer's mTLS identity would let the writer check the source itself, and
  a database role of its own would keep the API's role from appending entries.
- The writer handles one record at a time across its partitions: a request retried with back-off
  holds the others, and each append is five round trips under the head lock. Batching per tenant
  and a loop per partition come with load numbers. Requests skipped as poison are logged, not
  parked: a dead-letter topic with an alert is open.
- Disabling a user revokes their roles, invitations and sign-in, not the API keys they created: those
  belong to the tenant and are revoked separately. Listing a departed user's keys for review is open.
- Audit filters by `action` or `merchant_id` have no index of their own; with a time range they
  stay within the matching partitions.
