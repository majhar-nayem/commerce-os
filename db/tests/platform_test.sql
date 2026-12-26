-- Fixtures (as superuser, which bypasses RLS)
INSERT INTO tenants (id, slug, name) VALUES
  ('00000000-0000-7000-8000-00000000000a', 'tenant-a', 'Tenant A'),
  ('00000000-0000-7000-8000-00000000000b', 'tenant-b', 'Tenant B');
INSERT INTO merchants (tenant_id, id, name, timezone, reporting_currency) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'Shop A', 'Asia/Dhaka', 'BDT'),
  ('00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000000b1', 'Shop B', 'UTC', 'USD');
INSERT INTO users (tenant_id, id, oidc_issuer, oidc_subject, email, display_name) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c1', 'https://idp', 'u1', 'a@example.com', 'Admin A');
INSERT INTO role_bindings (tenant_id, principal_type, principal_id, role, granted_by) VALUES
  ('00000000-0000-7000-8000-00000000000a', 'user', '00000000-0000-7000-8000-0000000000c1', 'admin', '00000000-0000-7000-8000-0000000000c1');

SELECT pg_temp.expect_fail('bank account without settlement time zone',
  $q$INSERT INTO provider_accounts (tenant_id, merchant_id, provider, account_kind, external_account_id, display_name, currency)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'city_bank', 'bank', 'ACC-1', 'Main', 'BDT')$q$);

SELECT pg_temp.expect_fail('INV-T-5 revoking the last admin',
  $q$UPDATE role_bindings SET revoked_at = now(), revoked_by = '00000000-0000-7000-8000-0000000000c1'
     WHERE tenant_id = '00000000-0000-7000-8000-00000000000a' AND role = 'admin'$q$);

INSERT INTO role_bindings (tenant_id, principal_type, principal_id, role, merchant_id, granted_by) VALUES
  ('00000000-0000-7000-8000-00000000000a', 'user', '00000000-0000-7000-8000-0000000000c1', 'support_agent',
   '00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000c1');
SELECT pg_temp.expect_eq('commerce and support roles can be granted, merchant-scoped',
  (SELECT count(*) FROM role_bindings WHERE role = 'support_agent' AND merchant_id IS NOT NULL), 1);
SELECT pg_temp.expect_fail('an unknown role cannot be granted',
  $q$INSERT INTO role_bindings (tenant_id, principal_type, principal_id, role, granted_by)
     VALUES ('00000000-0000-7000-8000-00000000000a', 'user', '00000000-0000-7000-8000-0000000000c1', 'support_god',
       '00000000-0000-7000-8000-0000000000c1')$q$);

-- RLS: the application role sees only the tenant in its session context, and nothing without one.
GRANT USAGE ON SCHEMA public TO app_rw;
SET ROLE app_rw;
SELECT pg_temp.expect_eq('RLS no tenant context sees nothing', (SELECT count(*) FROM merchants), 0);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_eq('RLS tenant A sees only its merchant', (SELECT count(*) FROM merchants), 1);
SELECT pg_temp.expect_eq('RLS tenant A sees only itself', (SELECT count(*) FROM tenants), 1);
SELECT pg_temp.expect_fail('RLS cannot insert into another tenant',
  $q$INSERT INTO merchants (tenant_id, name, timezone, reporting_currency)
     VALUES ('00000000-0000-7000-8000-00000000000b', 'Sneaky', 'UTC', 'USD')$q$);
SELECT pg_temp.expect_fail('audit log is append-only for the app role',
  $q$UPDATE audit_log SET details = '{}' WHERE true$q$);
SELECT pg_temp.expect_fail('audit log cannot be deleted by the app role',
  $q$DELETE FROM audit_log WHERE true$q$);
RESET app.tenant_id;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Customers, consent, erasure (migration 0002, Part 05 §5.14.1)
-- ---------------------------------------------------------------------------
INSERT INTO customers (tenant_id, id, merchant_id, kind, email, name_ciphertext)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c11',
        '00000000-0000-7000-8000-0000000000a1', 'registered', 'Rina@Example.com', '\x01');
INSERT INTO customer_data_keys (tenant_id, customer_id, kms_key_ref, wrapped_key)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c11', 'kms://test', '\xaa');

SELECT pg_temp.expect_fail('INV-CU-1 email unique per merchant, case-insensitive',
  $q$INSERT INTO customers (tenant_id, merchant_id, kind, email)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'guest', 'rina@example.COM')$q$);

SELECT pg_temp.expect_fail('password hash must be argon2id',
  $q$UPDATE customers SET password_hash = 'md5abc' WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);

SELECT pg_temp.expect_fail('INV-CU-3 an erased customer keeps no personal data',
  $q$UPDATE customers SET status = 'erased', email = NULL, erased_at = now()
     WHERE id = '00000000-0000-7000-8000-000000000c11'$q$);

INSERT INTO consent_entries (tenant_id, customer_id, channel, granted, source) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c11', 'email', true,  'checkout'),
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c11', 'email', false, 'account');
SELECT pg_temp.expect_eq('INV-CU-2 the latest consent entry is in effect',
  (SELECT count(*) FROM current_consent WHERE channel = 'email' AND granted), 0);

-- Erasure saga S8: required acknowledgements from orders and support.
INSERT INTO erasure_requests (tenant_id, id, customer_id, requested_by, required_services, deadline)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000e11',
        '00000000-0000-7000-8000-000000000c11', 'customer', ARRAY['orders', 'support'], now() + interval '30 days');

SELECT pg_temp.expect_fail('one open erasure request per customer',
  $q$INSERT INTO erasure_requests (tenant_id, customer_id, requested_by, required_services, deadline)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000c11', 'customer',
       ARRAY['orders'], now())$q$);

UPDATE customers SET status = 'erased', email = NULL, name_ciphertext = NULL, erased_at = now()
  WHERE id = '00000000-0000-7000-8000-000000000c11';
INSERT INTO erasure_acks (tenant_id, request_id, service, rows_pseudonymised) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000e11', 'orders', 3);

SELECT pg_temp.expect_fail('erasure cannot complete without every acknowledgement',
  $q$UPDATE erasure_requests SET status = 'completed', completed_at = now()
     WHERE id = '00000000-0000-7000-8000-000000000e11'$q$);

INSERT INTO erasure_acks (tenant_id, request_id, service, rows_pseudonymised, legal_hold_note) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000e11', 'support', 2, NULL);

SELECT pg_temp.expect_fail('erasure cannot complete while the data key exists (crypto-shredding)',
  $q$UPDATE erasure_requests SET status = 'completed', completed_at = now()
     WHERE id = '00000000-0000-7000-8000-000000000e11'$q$);

UPDATE customer_data_keys SET wrapped_key = NULL, destroyed_at = now()
  WHERE customer_id = '00000000-0000-7000-8000-000000000c11';
UPDATE erasure_requests SET status = 'completed', completed_at = now()
  WHERE id = '00000000-0000-7000-8000-000000000e11';
SELECT pg_temp.expect_eq('erasure completes once acknowledged and the key is destroyed',
  (SELECT count(*) FROM erasure_requests WHERE status = 'completed'), 1);

-- After erasure the same email can register again.
INSERT INTO customers (tenant_id, merchant_id, kind, email)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'registered', 'rina@example.com');
SELECT pg_temp.expect_eq('an erased email is free to register again',
  (SELECT count(*) FROM customers WHERE email = 'RINA@example.com'), 1);

SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_fail('INV-CU-2 consent history is append-only for the app role',
  $q$UPDATE consent_entries SET granted = true WHERE true$q$);
SELECT pg_temp.expect_eq('consent view respects RLS for the owning tenant', (SELECT count(*) FROM current_consent), 1);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no customers or consent',
  (SELECT count(*) FROM customers) + (SELECT count(*) FROM current_consent), 0);
RESET app.tenant_id;
RESET ROLE;

-- Accounts (migration 0006, WF-20)
SELECT pg_temp.expect_fail('an e-mail is one account even when only the case differs',
  $q$INSERT INTO customers (tenant_id, merchant_id, kind, email)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'registered', 'Rina@Example.com')$q$);
SELECT pg_temp.expect_fail('a shop is on https, except on this machine',
  $q$UPDATE merchants SET shop_url = 'http://shop.example.com' WHERE id = '00000000-0000-7000-8000-0000000000a1'$q$);
SELECT pg_temp.expect_fail('a shop''s address is an origin and nothing more',
  $q$UPDATE merchants SET shop_url = 'https://shop.example.com/?next=' WHERE id = '00000000-0000-7000-8000-0000000000a1'$q$);
UPDATE merchants SET shop_url = 'https://shop.example.com' WHERE id = '00000000-0000-7000-8000-0000000000a1';
UPDATE merchants SET shop_url = 'http://localhost:3001' WHERE id = '00000000-0000-7000-8000-0000000000a1';
SELECT pg_temp.expect_fail('an emailed link lives a day at most',
  $q$INSERT INTO customer_links (tenant_id, merchant_id, email, expires_at)
     VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'rina@example.com', now() + interval '2 days')$q$);
SELECT pg_temp.expect_fail('a session keeps a hash, not a token',
  $q$INSERT INTO customer_sessions (tenant_id, customer_id, token_hash, expires_at)
     SELECT tenant_id, id, 'cst_plain'::bytea, now() + interval '1 day' FROM customers WHERE email = 'rina@example.com'$q$);
INSERT INTO customer_sessions (tenant_id, customer_id, token_hash, expires_at)
  SELECT tenant_id, id, sha256('fixture'), now() + interval '1 day' FROM customers WHERE email = 'rina@example.com';
INSERT INTO customer_links (tenant_id, merchant_id, email, expires_at)
VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000a1', 'rina@example.com', now() + interval '30 minutes');
SET ROLE app_rw;
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_fail('a session cannot be moved to another customer or made longer',
  $q$UPDATE customer_sessions SET expires_at = now() + interval '2 days' WHERE true$q$);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_eq('tenant B sees no sessions, links or attempts',
  (SELECT count(*) FROM customer_sessions) + (SELECT count(*) FROM customer_links) + (SELECT count(*) FROM customer_attempts), 0);
RESET app.tenant_id;
RESET ROLE;

-- API key authentication: the one deliberate cross-tenant read (auth_lookup_api_key, runs as svc_owner).
INSERT INTO api_keys (tenant_id, name, prefix, secret_hash, created_by)
VALUES ('00000000-0000-7000-8000-00000000000b', 'ci', 'cos_live_AbCd1234', sha256('fixture-secret'),
        '00000000-0000-7000-8000-0000000000c1');
SET ROLE app_rw;
RESET app.tenant_id;
SELECT pg_temp.expect_eq('auth lookup finds a key before any tenant is known',
  (SELECT count(*) FROM auth_lookup_api_key('cos_live_AbCd1234')), 1);
SELECT pg_temp.expect_eq('auth lookup returns only the requested prefix',
  (SELECT count(*) FROM auth_lookup_api_key('cos_live_Zzzz9999')), 0);
SET app.tenant_id = '00000000-0000-7000-8000-00000000000a';
SELECT pg_temp.expect_eq('the app role still cannot read another tenant''s keys directly',
  (SELECT count(*) FROM api_keys), 0);
RESET app.tenant_id;
RESET ROLE;

-- Runtime additions (0004): invitations, sign-in lookups, bootstrap state, audit partitions.
INSERT INTO users (tenant_id, id, email, display_name, status) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c2', 'new@example.com', 'New', 'invited');
SELECT pg_temp.expect_eq('an invited user needs no OIDC identity yet',
  (SELECT count(*) FROM users WHERE id = '00000000-0000-7000-8000-0000000000c2' AND oidc_subject IS NULL), 1);
SELECT pg_temp.expect_fail('an active user must have an OIDC identity',
  $q$UPDATE users SET status = 'active' WHERE id = '00000000-0000-7000-8000-0000000000c2'$q$);
SELECT pg_temp.expect_fail('an identity is an issuer and a subject together',
  $q$UPDATE users SET oidc_subject = 'half' WHERE id = '00000000-0000-7000-8000-0000000000c2'$q$);
INSERT INTO user_invitations (tenant_id, user_id, token_hash, expires_at) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c2', sha256('invite-1'), now() + interval '72 hours');
SELECT pg_temp.expect_fail('a user has at most one open invitation',
  $q$INSERT INTO user_invitations (tenant_id, user_id, token_hash, expires_at) VALUES
     ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c2', sha256('invite-2'), now() + interval '72 hours')$q$);
SELECT pg_temp.expect_fail('an invitation is accepted or revoked, not both',
  $q$UPDATE user_invitations SET accepted_at = now(), revoked_at = now() WHERE token_hash = sha256('invite-1')$q$);
INSERT INTO platform_bootstrap (spent_for_tenant) VALUES ('00000000-0000-7000-8000-00000000000a');
SELECT pg_temp.expect_fail('the bootstrap token is spent once per installation',
  $q$INSERT INTO platform_bootstrap (spent_for_tenant) VALUES ('00000000-0000-7000-8000-00000000000b')$q$);

INSERT INTO users (tenant_id, id, email, display_name, status) VALUES
  ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000000c3', 'withdrawn@example.com', 'Withdrawn', 'invited');
UPDATE users SET status = 'disabled' WHERE id = '00000000-0000-7000-8000-0000000000c3';
SELECT pg_temp.expect_eq('an invited user can be disabled without ever having an identity',
  (SELECT count(*) FROM users WHERE id = '00000000-0000-7000-8000-0000000000c3' AND status = 'disabled' AND oidc_subject IS NULL), 1);

SET ROLE app_rw;
RESET app.tenant_id;
SELECT pg_temp.expect_eq('sign-in finds a tenant by slug before any tenant is known',
  (SELECT count(*) FROM auth_lookup_tenant('tenant-b')), 1);
SELECT pg_temp.expect_eq('sign-in finds the tenants of an OIDC identity',
  (SELECT count(*) FROM auth_lookup_user('https://idp', 'u1')), 1);
SELECT pg_temp.expect_eq('sign-in finds nothing for an unknown identity',
  (SELECT count(*) FROM auth_lookup_user('https://idp', 'nobody')), 0);
SELECT pg_temp.expect_eq('an invitation is found only by its exact token hash',
  (SELECT count(*) FROM auth_lookup_invitation(sha256('invite-1'))) * 10
    + (SELECT count(*) FROM auth_lookup_invitation(sha256('invite-x'))), 10);
SELECT pg_temp.expect_eq('without a tenant the app role reads no users or invitations directly',
  (SELECT count(*) FROM users) + (SELECT count(*) FROM user_invitations), 0);
SELECT pg_temp.expect_eq('the audit writer can make sure audit partitions exist',
  (SELECT ensure_audit_partitions() >= 0)::int, 1);
SELECT pg_temp.expect_fail('the app role runs no other DDL',
  $q$CREATE TABLE audit_log_p209901 PARTITION OF audit_log FOR VALUES FROM ('2099-01-01') TO ('2099-02-01')$q$);
RESET ROLE;

-- The chain's shape is enforced by the database (0004), whoever writes.
INSERT INTO audit_chain_heads (tenant_id) VALUES ('00000000-0000-7000-8000-00000000000b')
  ON CONFLICT DO NOTHING;
INSERT INTO tenants (id, slug, name) VALUES ('00000000-0000-7000-8000-00000000000c', 'tenant-c', 'Tenant C');
SELECT pg_temp.expect_fail('a new chain head starts empty',
  $q$INSERT INTO audit_chain_heads (tenant_id, last_seq) VALUES ('00000000-0000-7000-8000-00000000000c', 5)$q$);
SELECT pg_temp.expect_fail('an audit entry must be the head''s next one',
  $q$INSERT INTO audit_log (tenant_id, seq, occurred_at, event_id, actor_type, actor_id, action, subject_type, subject_id,
                            source_service, prev_hash, hash)
     SELECT tenant_id, last_seq + 2, now(), uuidv7(), 'system', 's', 'platform.test.x', 't', 'x', 'platform', last_hash, sha256('a')
       FROM audit_chain_heads WHERE tenant_id = '00000000-0000-7000-8000-00000000000b'$q$);
SELECT pg_temp.expect_fail('an audit entry must link to the head''s hash',
  $q$INSERT INTO audit_log (tenant_id, seq, occurred_at, event_id, actor_type, actor_id, action, subject_type, subject_id,
                            source_service, prev_hash, hash)
     SELECT tenant_id, last_seq + 1, now(), uuidv7(), 'system', 's', 'platform.test.x', 't', 'x', 'platform', sha256('x'), sha256('a')
       FROM audit_chain_heads WHERE tenant_id = '00000000-0000-7000-8000-00000000000b'$q$);
-- An append and its head move are one transaction, as the writer makes them.
BEGIN;
INSERT INTO audit_log (tenant_id, seq, occurred_at, event_id, actor_type, actor_id, action, subject_type, subject_id,
                       source_service, prev_hash, hash)
SELECT tenant_id, last_seq + 1, now(), uuidv7(), 'system', 's', 'platform.test.x', 't', 'x', 'platform', last_hash, sha256('a')
  FROM audit_chain_heads WHERE tenant_id = '00000000-0000-7000-8000-00000000000b';
SELECT pg_temp.expect_fail('the head''s next entry is appended once (no fork before the head moves)',
  $q$INSERT INTO audit_log (tenant_id, seq, occurred_at, event_id, actor_type, actor_id, action, subject_type, subject_id,
                            source_service, prev_hash, hash)
     SELECT tenant_id, last_seq + 1, now(), uuidv7(), 'system', 's', 'platform.test.y', 't', 'x', 'platform', last_hash, sha256('c')
       FROM audit_chain_heads WHERE tenant_id = '00000000-0000-7000-8000-00000000000b'$q$);
SELECT pg_temp.expect_fail('the head cannot skip ahead of the appended entries',
  $q$UPDATE audit_chain_heads SET last_seq = last_seq + 2, last_hash = sha256('a')
      WHERE tenant_id = '00000000-0000-7000-8000-00000000000b'$q$);
SELECT pg_temp.expect_fail('the head cannot move onto a hash that was not appended',
  $q$UPDATE audit_chain_heads SET last_seq = last_seq + 1, last_hash = sha256('b')
      WHERE tenant_id = '00000000-0000-7000-8000-00000000000b'$q$);
UPDATE audit_chain_heads SET last_seq = last_seq + 1, last_hash = sha256('a')
 WHERE tenant_id = '00000000-0000-7000-8000-00000000000b';
COMMIT;
SELECT pg_temp.expect_eq('the head moves onto the entry just appended',
  (SELECT count(*) FROM audit_chain_heads WHERE tenant_id = '00000000-0000-7000-8000-00000000000b' AND last_hash = sha256('a')), 1);
SELECT pg_temp.expect_fail('the head cannot be rewound',
  $q$UPDATE audit_chain_heads SET last_seq = 0 WHERE tenant_id = '00000000-0000-7000-8000-00000000000b'$q$);
