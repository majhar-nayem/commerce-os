-- platform service runtime additions. Spec: Part 05 §5.4, Part 08 §8.4, WF-02, WF-04, WF-15.
--   * invitations: an invited user has no OIDC identity yet; a one-time token binds it (WF-02 step 3);
--   * the installation's bootstrap state: the token that creates the first tenant is spent once;
--   * authentication lookups that run before the tenant is known, each as narrow as
--     auth_lookup_api_key (0001): one row by one exact key, nothing else;
--   * audit_log partitions on demand for the audit writer, which cannot run DDL.

-- ---------------------------------------------------------------------------
-- Invited users have no OIDC identity until they accept (WF-02, WF-04).
-- ---------------------------------------------------------------------------
ALTER TABLE users
  ALTER COLUMN oidc_issuer DROP NOT NULL,
  ALTER COLUMN oidc_subject DROP NOT NULL,
  -- Only an active user needs an identity: an invited user who is disabled (the invitation withdrawn)
  -- never had one.
  ADD CONSTRAINT user_identity_bound CHECK (
    status <> 'active' OR (oidc_issuer IS NOT NULL AND oidc_subject IS NOT NULL)),
  ADD CONSTRAINT user_identity_whole CHECK ((oidc_issuer IS NULL) = (oidc_subject IS NULL));

-- One-time invitation tokens: only their SHA-256 is stored (the token is shown once, like an API key
-- secret). Expiry 72 h by default (WF-02 failure "invitation expired → re-issue"): re-issuing revokes
-- the open one and creates another, so a user has at most one open invitation.
CREATE TABLE user_invitations (
  tenant_id    uuid        NOT NULL REFERENCES tenants (id),
  id           uuid        NOT NULL DEFAULT uuidv7(),
  user_id      uuid        NOT NULL,
  token_hash   bytea       NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_by   uuid,                           -- NULL: the installation operator (bootstrap or operator API)
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  accepted_at  timestamptz,
  revoked_at   timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  CONSTRAINT invitation_expiry_after_creation CHECK (expires_at > created_at),
  CONSTRAINT invitation_closed_once CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX user_invitations_one_open ON user_invitations (tenant_id, user_id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CALL enable_tenant_rls('user_invitations');
GRANT SELECT, INSERT, UPDATE ON user_invitations TO app_rw;

-- ---------------------------------------------------------------------------
-- The installation's bootstrap token creates the first tenant, once (WF-02 step 4). The row records
-- that it was spent; the service refuses the token afterwards unless the operator re-enables it.
-- Installation-wide state, not tenant data: no tenant_id, no RLS (like `roles`).
-- ---------------------------------------------------------------------------
CREATE TABLE platform_bootstrap (
  singleton        boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  spent_at         timestamptz NOT NULL DEFAULT now(),
  spent_for_tenant uuid        NOT NULL
);
GRANT SELECT, INSERT ON platform_bootstrap TO app_rw;

-- ---------------------------------------------------------------------------
-- Lookups before the tenant is known. Each is SECURITY DEFINER (svc_owner), reads one row by one
-- exact key, and returns only what the caller needs to open a tenant transaction. svc_owner is under
-- the forced tenant policy like everyone, so each table gets a narrow SELECT policy for svc_owner,
-- as api_keys does in 0001; no login role is svc_owner, so only these functions use them.
-- ---------------------------------------------------------------------------
CREATE POLICY tenants_auth_lookup ON tenants FOR SELECT TO svc_owner USING (true);
CREATE POLICY users_auth_lookup ON users FOR SELECT TO svc_owner USING (true);
CREATE POLICY user_invitations_auth_lookup ON user_invitations FOR SELECT TO svc_owner USING (true);

-- An installation that had tenants before this migration has used its bootstrap token already.
INSERT INTO platform_bootstrap (spent_for_tenant)
SELECT id FROM tenants ORDER BY created_at, id LIMIT 1
ON CONFLICT DO NOTHING;

-- A tenant by slug: idempotent tenant creation (WF-02) and the console's tenant choice at sign-in.
CREATE FUNCTION auth_lookup_tenant(p_slug text)
RETURNS TABLE (tenant_id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS
$$ SELECT id, status FROM tenants WHERE slug = p_slug $$;

-- The tenants an OIDC identity is a user of (a person may belong to several tenants).
CREATE FUNCTION auth_lookup_user(p_issuer text, p_subject text)
RETURNS TABLE (tenant_id uuid, tenant_slug text, tenant_status text, user_id uuid, user_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS
$$ SELECT u.tenant_id, t.slug, t.status, u.id, u.status
     FROM users u JOIN tenants t ON t.id = u.tenant_id
    WHERE u.oidc_issuer = p_issuer AND u.oidc_subject = p_subject
    ORDER BY t.slug
    LIMIT 100 $$;

-- An invitation by the SHA-256 of its token.
CREATE FUNCTION auth_lookup_invitation(p_token_hash bytea)
RETURNS TABLE (tenant_id uuid, invitation_id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS
$$ SELECT tenant_id, id, user_id FROM user_invitations WHERE token_hash = p_token_hash $$;

REVOKE ALL ON FUNCTION auth_lookup_tenant(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_lookup_user(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_lookup_invitation(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_lookup_tenant(text) TO app_rw;
GRANT EXECUTE ON FUNCTION auth_lookup_user(text, text) TO app_rw;
GRANT EXECUTE ON FUNCTION auth_lookup_invitation(bytea) TO app_rw;
-- pg_temp last for 0001's lookup as well: no temporary table can shadow api_keys inside it.
ALTER FUNCTION auth_lookup_api_key(text) SET search_path = public, pg_temp;

-- Sign-in looks users up by OIDC identity across tenants.
CREATE INDEX users_by_oidc_identity ON users (oidc_issuer, oidc_subject) WHERE oidc_subject IS NOT NULL;

-- ---------------------------------------------------------------------------
-- audit_log partitions (monthly by recorded_at). The audit writer runs as app_rw, which cannot run
-- DDL; this function, owned by svc_owner, creates this month's and the next two months' partitions
-- of audit_log and nothing else. The writer calls it once per month it writes in.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ensure_audit_partitions() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER
-- public first and pg_temp last: ensure_monthly_partitions names partitions from parent::text, unqualified.
SET search_path = public, pg_temp
SET lock_timeout = '3s'
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('platform.ensure_audit_partitions', 0));
  RETURN ensure_monthly_partitions('audit_log'::regclass, 'timestamptz', date_trunc('month', now() AT TIME ZONE 'UTC')::date, 3);
END $$;
REVOKE ALL ON FUNCTION ensure_audit_partitions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_audit_partitions() TO app_rw;
SELECT ensure_audit_partitions();

-- ---------------------------------------------------------------------------
-- The chain's shape, enforced where it is stored (INV-A-2). The audit writer appends under the chain
-- head's row lock; these triggers refuse anything else from any role that does not bypass them:
--   * an entry must be the head's next one: seq = last_seq + 1 and prev_hash = last_hash;
--   * the head moves one entry at a time, onto an entry that exists with that hash and link;
--   * a new head starts empty.
-- Hashes are still computed and checked in the service (Part 08, Q7): the database guarantees no
-- gaps, forks or rewound heads; the verifier guarantees the content.
-- ---------------------------------------------------------------------------
CREATE FUNCTION audit_entry_extends_chain() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  head audit_chain_heads%ROWTYPE;
BEGIN
  -- Locked, so two appends cannot both read the same head (the writer holds this lock already).
  SELECT * INTO head FROM audit_chain_heads WHERE tenant_id = NEW.tenant_id FOR NO KEY UPDATE;
  -- The key includes recorded_at (the partition key), so it would not catch a second entry with
  -- the head's next seq before the head moves.
  IF NOT FOUND OR NEW.seq <> head.last_seq + 1 OR NEW.prev_hash <> head.last_hash
     OR EXISTS (SELECT 1 FROM audit_log WHERE tenant_id = NEW.tenant_id AND seq = NEW.seq) THEN
    RAISE EXCEPTION 'audit entry % does not extend the chain of tenant %', NEW.seq, NEW.tenant_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_log_extends_chain BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_entry_extends_chain();

CREATE FUNCTION audit_head_moves_by_one() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.last_seq <> 0 OR NEW.last_hash <> '\x0000000000000000000000000000000000000000000000000000000000000000'::bytea THEN
      RAISE EXCEPTION 'a new audit chain starts empty' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.last_seq <> OLD.last_seq + 1 OR NOT EXISTS (
       SELECT 1 FROM audit_log
        WHERE tenant_id = NEW.tenant_id AND seq = NEW.last_seq AND hash = NEW.last_hash AND prev_hash = OLD.last_hash
          -- Appended in this transaction: recorded_at >= its start, which also prunes older partitions.
          AND recorded_at >= now()) THEN
    RAISE EXCEPTION 'the audit chain head of tenant % moves one appended entry at a time', OLD.tenant_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain_heads_move_by_one BEFORE INSERT OR UPDATE ON audit_chain_heads
  FOR EACH ROW EXECUTE FUNCTION audit_head_moves_by_one();

-- Audit queries page by seq (newest first): filters by subject or actor walk these, not the history.
CREATE INDEX audit_log_by_subject_seq ON audit_log (tenant_id, subject_type, subject_id, seq DESC);
CREATE INDEX audit_log_by_actor_seq   ON audit_log (tenant_id, actor_type, actor_id, seq DESC);
-- They replace 0001's time-ordered ones, which no query uses now.
DROP INDEX audit_log_by_subject;
DROP INDEX audit_log_by_actor;

-- INV-T-5 concerns tenant-wide admins only: merchant-scoped admin changes need not lock the tenant.
-- Dropped and re-created in one statement, so INV-T-5 is never unenforced in between (constraint
-- triggers have no CREATE OR REPLACE).
DO $$
BEGIN
  DROP TRIGGER tenant_keeps_admin ON role_bindings;
  CREATE CONSTRAINT TRIGGER tenant_keeps_admin
    AFTER UPDATE OR DELETE ON role_bindings
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.role = 'admin' AND OLD.merchant_id IS NULL)
    EXECUTE FUNCTION assert_tenant_has_admin();
END $$;
