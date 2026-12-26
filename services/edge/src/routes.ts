// The public API: every route a browser or an API key can reach, and the service behind it. A route
// that is not here does not exist from outside, so a new internal route is private until it is listed.
// Platform's operator API is left out on purpose, and /v1/authn is the edge's own question.
export const SERVICES = ["platform", "recon", "exceptions", "ingestion", "ai"] as const;
export type ServiceName = (typeof SERVICES)[number];

export interface PublicRoute {
  service: ServiceName;
  method: "GET" | "POST" | "PUT" | "PATCH";
  /** As the service names it; served under /api. */
  path: string;
  /**
   * token: the caller is not a user of any tenant yet, so the service gets the access token itself
   * instead of an identity.
   */
  as?: "token";
  /** Takes a file: a larger body, and more time to answer. */
  upload?: true;
}

const TABLE: Record<ServiceName, string> = {
  platform: `
    GET   /v1/me
    GET   /v1/tenant
    PATCH /v1/tenant
    GET   /v1/merchants
    POST  /v1/merchants
    GET   /v1/merchants/:id
    PATCH /v1/merchants/:id
    GET   /v1/merchants/:id/members
    GET   /v1/merchants/:id/accounts
    POST  /v1/merchants/:id/accounts
    POST  /v1/accounts/:id/disable
    POST  /v1/accounts/:id/enable
    GET   /v1/users
    POST  /v1/users
    POST  /v1/users/:id/invitation
    POST  /v1/users/:id/disable
    GET   /v1/role-bindings
    POST  /v1/role-bindings
    POST  /v1/role-bindings/:id/revoke
    GET   /v1/api-keys
    POST  /v1/api-keys
    POST  /v1/api-keys/:id/revoke
    GET   /v1/audit
    GET   /v1/audit/verify`,
  recon: `
    GET   /v1/scopes
    POST  /v1/scopes
    GET   /v1/scopes/:id
    POST  /v1/scopes/:id/rule-sets
    POST  /v1/rule-set-versions/:id/activate
    GET   /v1/scopes/:id/runs
    POST  /v1/scopes/:id/runs
    POST  /v1/scopes/:id/directives
    GET   /v1/runs/:id
    POST  /v1/runs/:id/cancel
    GET   /v1/runs/:id/items
    GET   /v1/runs/:id/items/:record_id
    GET   /v1/runs/:id/payout-decompositions`,
  exceptions: `
    GET   /v1/exceptions
    GET   /v1/exceptions/:id
    GET   /v1/exceptions/:id/summary
    POST  /v1/exceptions/:id/assign
    POST  /v1/exceptions/:id/start
    POST  /v1/exceptions/:id/comments
    POST  /v1/exceptions/:id/reopen
    POST  /v1/exceptions/:id/resolutions
    POST  /v1/resolutions/:id/approve
    POST  /v1/resolutions/:id/reject
    POST  /v1/resolutions/:id/withdraw`,
  ingestion: `
    GET   /v1/imports/:id
    GET   /v1/imports/:id/errors
    POST  /v1/imports/:id/confirm
    POST  /v1/imports/:id/reject
    POST  /v1/imports/:id/retry
    GET   /v1/records/:id
    GET   /v1/csv-profiles
    POST  /v1/csv-profiles
    POST  /v1/csv-profiles/:id/versions`,
  ai: `
    GET   /v1/investigations
    POST  /v1/investigations
    GET   /v1/investigations/:id
    POST  /v1/investigations/:id/suggestions/:sid/discard
    GET   /v1/ai/settings
    PUT   /v1/ai/settings`,
};

export const ROUTES: readonly PublicRoute[] = [
  { service: "platform", method: "POST", path: "/v1/invitations/accept", as: "token" },
  { service: "ingestion", method: "POST", path: "/v1/imports", upload: true },
  ...SERVICES.flatMap((service) =>
    TABLE[service]
      .trim()
      .split("\n")
      .map((line): PublicRoute => {
        const [method, path] = line.trim().split(/\s+/) as [PublicRoute["method"], string];
        return { service, method, path };
      }),
  ),
];
