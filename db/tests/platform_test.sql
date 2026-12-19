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
