-- platform 0005: a merchant's public shop, by name.
-- Spec: docs/spec/02-user-workflows.md WF-21..23 (a storefront request without a resolvable merchant is 404).
--
-- A shopper has no account and names no tenant: the storefront sends the shop's handle, and the edge asks
-- here whose shop that is. A merchant without a handle has no public shop. Handles are one namespace over
-- all tenants, as host names are, so that a name taken is taken for everybody.

ALTER TABLE merchants
  ADD COLUMN shop_handle text CHECK (shop_handle ~ '^[a-z0-9][a-z0-9-]{1,62}$');

CREATE UNIQUE INDEX merchants_shop_handle ON merchants (shop_handle) WHERE shop_handle IS NOT NULL;

-- Asked before there is a tenant, so it reads across tenants as the tables' owner, like 0004's lookups:
-- by exact handle, and only what a shop shows anybody. A suspended merchant's or tenant's shop is closed.
CREATE POLICY merchants_auth_lookup ON merchants FOR SELECT TO svc_owner USING (true);

CREATE FUNCTION auth_lookup_shop(p_handle text)
RETURNS TABLE (tenant_id uuid, merchant_id uuid, name text, currency text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS
$$ SELECT m.tenant_id, m.id, m.name, m.reporting_currency::text
     FROM merchants m JOIN tenants t ON t.id = m.tenant_id
    WHERE m.shop_handle = p_handle AND m.status = 'active' AND t.status = 'active' $$;

REVOKE ALL ON FUNCTION auth_lookup_shop(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_lookup_shop(text) TO app_rw;
