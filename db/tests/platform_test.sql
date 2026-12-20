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
