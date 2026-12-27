// The public API: every route a browser or an API key can reach, and the service behind it. A route
// that is not here does not exist from outside, so a new internal route is private until it is listed.
// Platform's operator API is left out on purpose, and /v1/authn is the edge's own question. What a shopper
// can reach without signing in is in shops.ts.
export const SERVICES = ["platform", "recon", "exceptions", "ingestion", "ai", "catalog", "pricing", "inventory", "checkout", "orders", "support", "dispatcher", "fulfilment", "analytics"] as const;
export type ServiceName = (typeof SERVICES)[number];

export interface PublicRoute {
  service: ServiceName;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** As the service names it; served under /api. */
  path: string;
  /**
   * token: the caller is not a user of any tenant yet, so the service gets the access token itself
   * instead of an identity.
   */
  as?: "token";
  /** Takes a file: a larger body, and more time to answer. */
  upload?: true;
  /** Waits for a model: more time to answer. */
  slow?: true;
}

const TABLE: Partial<Record<ServiceName, string>> = {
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
  catalog: `
    GET   /v1/merchants/:id/products
    POST  /v1/merchants/:id/products
    GET   /v1/products/:id
    PATCH /v1/products/:id
    POST  /v1/products/:id/variants
    PUT   /v1/products/:id/categories
    PUT   /v1/products/:id/media
    POST  /v1/products/:id/publish
    POST  /v1/products/:id/schedule
    POST  /v1/products/:id/unpublish
    POST  /v1/products/:id/archive
    PATCH /v1/variants/:id
    POST  /v1/variants/:id/archive
    POST  /v1/variants/:id/activate
    GET   /v1/merchants/:id/categories
    POST  /v1/merchants/:id/categories
    PATCH /v1/categories/:id
    DELETE /v1/categories/:id`,
  pricing: `
    GET   /v1/merchants/:id/price-lists
    POST  /v1/merchants/:id/price-lists
    GET   /v1/price-lists/:id
    GET   /v1/price-lists/:id/prices
    POST  /v1/price-lists/:id/changes
    POST  /v1/price-lists/:id/versions
    GET   /v1/price-list-versions/:id
    PUT   /v1/price-list-versions/:id/prices
    POST  /v1/price-list-versions/:id/publish
    GET   /v1/merchants/:id/tax-regions
    POST  /v1/merchants/:id/tax-regions
    GET   /v1/tax-regions/:id
    PATCH /v1/tax-regions/:id
    POST  /v1/tax-regions/:id/versions
    GET   /v1/tax-rule-versions/:id
    POST  /v1/tax-rule-versions/:id/publish
    GET   /v1/merchants/:id/shipping-zones
    POST  /v1/merchants/:id/shipping-zones
    GET   /v1/shipping-zones/:id
    POST  /v1/shipping-zones/:id/rates
    POST  /v1/shipping-rates/:id/retire
    GET   /v1/merchants/:id/promotions
    POST  /v1/merchants/:id/promotions
    GET   /v1/promotions/:id
    POST  /v1/promotions/:id/versions
    GET   /v1/promotion-versions/:id
    POST  /v1/promotion-versions/:id/publish
    POST  /v1/promotion-versions/:id/retire
    GET   /v1/promotions/:id/codes
    POST  /v1/promotions/:id/codes
    POST  /v1/promotion-codes/:id/disable`,
  inventory: `
    GET   /v1/merchants/:id/locations
    POST  /v1/merchants/:id/locations
    PATCH /v1/locations/:id
    GET   /v1/merchants/:id/stock-items
    POST  /v1/merchants/:id/stock-items
    GET   /v1/stock-items/:id
    PATCH /v1/stock-items/:id
    GET   /v1/stock-items/:id/movements
    POST  /v1/stock-items/:id/movements
    POST  /v1/merchants/:id/transfers`,
  orders: `
    GET   /v1/merchants/:id/orders
    GET   /v1/orders/:id
    GET   /v1/orders/:id/contact
    POST  /v1/orders/:id/cancel
    POST  /v1/orders/:id/returns
    POST  /v1/returns/:id/approve
    POST  /v1/returns/:id/reject
    POST  /v1/returns/:id/receive
    POST  /v1/returns/:id/inspect
    POST  /v1/returns/:id/settle
    POST  /v1/orders/:id/refunds
    GET   /v1/merchants/:id/refunds/pending
    POST  /v1/refunds/:id/approve
    POST  /v1/refunds/:id/reject
    POST  /v1/refunds/:id/retry
    GET   /v1/merchants/:id/captures/failed
    POST  /v1/captures/:id/retry`,
  support: `
    GET   /v1/merchants/:id/tickets
    POST  /v1/merchants/:id/tickets
    POST  /v1/merchants/:id/tickets/search
    GET   /v1/tickets/:id
    PATCH /v1/tickets/:id
    GET   /v1/tickets/:id/requester
    GET   /v1/tickets/:id/evidence
    POST  /v1/tickets/:id/status
    POST  /v1/tickets/:id/assign
    POST  /v1/tickets/:id/messages
    POST  /v1/tickets/:id/actions
    POST  /v1/tickets/:id/merge
    POST  /v1/tickets/:id/macros/:macro
    POST  /v1/tickets/:id/links
    DELETE /v1/tickets/:id/links/:kind/:ref
    GET   /v1/support/settings
    POST  /v1/support/business-hours
    PUT   /v1/support/business-hours/:id
    POST  /v1/support/sla-policies
    PUT   /v1/support/sla-policies/:id
    POST  /v1/support/routing-rules
    PUT   /v1/support/routing-rules/:id
    PUT   /v1/support/team-members
    POST  /v1/support/macros
    PUT   /v1/support/macros/:id`,
  dispatcher: `
    POST  /v1/message-templates/install-defaults`,
  fulfilment: `
    GET   /v1/merchants/:id/fulfilment-orders
    GET   /v1/merchants/:id/fulfilment-problems
    GET   /v1/fulfilment-orders/:id
    POST  /v1/orders/:id/confirm-pickup
    POST  /v1/fulfilment-orders/:id/shipments
    GET   /v1/shipments/:id
    GET   /v1/shipments/:id/label
    POST  /v1/shipments/:id/void
    POST  /v1/shipments/:id/ship
    POST  /v1/pickups/:id/ready
    POST  /v1/pickups/:id/collect
    GET   /v1/merchants/:id/carrier-accounts
    POST  /v1/merchants/:id/carrier-accounts
    PATCH /v1/carrier-accounts/:id`,
  analytics: `
    GET   /v1/merchants/:id/reports/:name`,
};

export const ROUTES: readonly PublicRoute[] = [
  { service: "platform", method: "POST", path: "/v1/invitations/accept", as: "token" },
  { service: "ingestion", method: "POST", path: "/v1/imports", upload: true },
  { service: "support", method: "POST", path: "/v1/tickets/:id/assist", slow: true },
  ...SERVICES.flatMap((service) =>
    (TABLE[service] ?? "")
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line): PublicRoute => {
        const [method, path] = line.trim().split(/\s+/) as [PublicRoute["method"], string];
        return { service, method, path };
      }),
  ),
];
